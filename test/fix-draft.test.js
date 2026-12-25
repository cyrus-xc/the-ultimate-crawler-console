'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
const {Store}=require('../service/store');
const {createInputLog}=require('../service/input_log');
const {Desk,evidence,write,judge,nextRequest,localAsk,FIXER_MAX_TOKENS,copyRepo,sandbox,MAY_CHANGE,PER_DAY}=require('../tools/fixer/draft');
const DAY=86400000;

// A small repository with one bug, and the same test entry point as ours.
const FILES={
 'android/ui_locator.js':"'use strict';\nexports.top=n=>n.y/2;\n",
 'service/pacer.js':"exports.cap=1;\n",
 'adapters/xhs-phone/social.js':"exports.dm=1;\n",
 'test/locator.test.js':"'use strict';\nconst test=require('node:test'),assert=require('node:assert');\nconst {top}=require('../android/ui_locator');\ntest('even',()=>assert.equal(top({y:4}),2));\n",
 'tools/test.cjs':"const r=require('node:child_process').spawnSync(process.execPath,['--test','test/locator.test.js'],{stdio:'inherit'});process.exit(r.status);\n",
};
const direct=tree=>(cmd,timeout=60000)=>{const {NODE_TEST_CONTEXT,...env}=process.env;const r=spawnSync(cmd[0]==='node'?process.execPath:cmd[0],cmd.slice(1),{cwd:tree,env,encoding:'utf8',timeout});return {ok:r.status===0,out:(r.stdout||'')+(r.stderr||'')};};
function setup(t){
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fixdraft-')));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const repo=path.join(dir,'repo'),tree=path.join(dir,'tree'),git=(...a)=>assert.equal(spawnSync('git',a,{cwd:repo}).status,0,a.join(' '));
 for(const [f,s] of Object.entries(FILES)){fs.mkdirSync(path.dirname(path.join(repo,f)),{recursive:true});fs.writeFileSync(path.join(repo,f),s);}
 git('init','-q');git('add','-A');git('-c','user.name=t','-c','user.email=t@localhost','commit','-q','-m','x');
 copyRepo(repo,'HEAD',tree);const run=direct(tree);
 return {dir,repo,tree,run,desk:new Desk(tree,run),put:(f,s)=>fs.writeFileSync(path.join(tree,f),s),get:f=>fs.readFileSync(path.join(tree,f),'utf8')};
}
const FIX={path:'android/ui_locator.js',old:'n.y/2',new:'Math.round(n.y/2)'};
const TEST={path:'test/locator.test.js',old:"test('even',()=>assert.equal(top({y:4}),2));",new:"test('even',()=>assert.equal(top({y:4}),2));\ntest('odd',()=>assert.equal(top({y:5}),3));"};
// Plays a list of steps as the model's tool calls, one per turn.
const script=(steps,seen=[])=>{let i=0;return async messages=>{seen.push(messages.at(-1));const s=steps[i++];return s?{content:'',tool_calls:[{id:'c'+i,function:{name:s[0],arguments:JSON.stringify(s[1]||{})}}]}:{content:'hm'};};};
const go=(f,steps,seen)=>write({ask:script(steps,seen),desk:f.desk,tree:f.tree,run:f.run,facts:{failure:'X'}});

test('a fix with its own test becomes a draft, after the model reviewed it once',async t=>{
 const f=setup(t),seen=[],done=['finish',{cause:'half pixels',change:'rounded'}];
 const r=await go(f,[['replace',FIX],['replace',TEST],done,done],seen);
 assert.equal(r.status,'draft',r.reason);assert.deepEqual([r.cause,r.turns,r.files],['half pixels',4,['android/ui_locator.js','test/locator.test.js']]);
 assert.match(seen.at(-1).content,/review it as a second engineer[\s\S]*The whole test suite: it passes/);
 assert.match(f.get('android/ui_locator.js'),/Math\.round/,'the change is back after the check on the old code');
});

test('what proves nothing is rejected: no test, a test that passes anyway, a changed test, a broken suite',async t=>{
 const cases=[[f=>f.desk.use('replace',FIX),/added no test/],
  [f=>f.desk.use('replace',TEST),/changed no code/],
  [f=>{f.desk.use('replace',FIX);f.desk.use('replace',{...TEST,new:TEST.old+"\ntest('also even',()=>assert.equal(top({y:6}),3));"});},/also passes without the change/],
  [f=>{f.desk.use('replace',FIX);f.desk.use('replace',{...TEST,new:"test('odd',()=>assert.equal(top({y:5}),3));"});},/changed an existing test/],
  [f=>{f.desk.use('replace',{...FIX,new:'n.y'});f.desk.use('replace',TEST);},/the test suite fails: /],
  [f=>{f.desk.use('replace',FIX);f.desk.use('replace',TEST);f.put('service/pacer.js','exports.cap=9;\n');},/a file it may not change/],
  [f=>{f.desk.use('replace',TEST);const other=path.join(f.dir,'host.js');fs.writeFileSync(other,'host');fs.rmSync(path.join(f.tree,FIX.path));fs.symlinkSync(other,path.join(f.tree,FIX.path));},/not a plain file/],
  [f=>{f.desk.use('replace',TEST);const other=path.join(f.dir,'host');fs.mkdirSync(other);fs.writeFileSync(path.join(f.dir,'host.js'),'host');fs.writeFileSync(path.join(other,'ui_locator.js'),'host');fs.rmSync(path.join(f.tree,'android'),{recursive:true});fs.symlinkSync(other,path.join(f.tree,'android'));},/not a plain file/]];
 for(const [change,reason] of cases){const f=setup(t);change(f);const r=judge(f.tree,f.run);assert.equal(r.status,'rejected');assert.match(r.reason,reason);
  if(/plain/.test(reason))assert.match(f.desk.use('run_tests',{files:['test/locator.test.js'],old_code:true}),/not a plain file/);
  if(/plain/.test(reason))assert.equal(fs.readFileSync(path.join(f.dir,'host.js'),'utf8'),'host','a link out of the copy is never written through');}
});

test('the model cannot reach posts, DMs, follows, pacing, approvals, the gateway, config or anything outside the copy',t=>{
 const f=setup(t);
 for(const p of ['adapters/xhs-phone/social.js','service/pacer.js'])assert.match(f.desk.use('replace',{path:p,old:'1',new:'2'}),/may not be changed/);
 for(const p of ['service/web_activity.js','service/device_gateway.js','service/device_modes.js','service/phone_warmup.js','config/pacing.json','config/activity.json','tools/watcher/guard.js','tools/watcher/watcher.js','tools/fixer/draft.js','tools/posts/draft.py','tools/feishu-bridge/bridge.js','adapters/xhs-phone/observe-note-http.js','adapters/xhs-phone/capture.js','tools/test.cjs','package.json','test/../service/pacer.js',
  ...['screen','follow','dm','publish'].map(part=>`adapters/xhs-phone/social_${part}.js`),...['schema','leases','recovery','accounts'].map(part=>`service/store_${part}.js`)])assert.ok(!MAY_CHANGE.test(p),p);
 for(const p of ['../repo/service/pacer.js','/../../etc/hostname','.git/config','node_modules'])assert.match(f.desk.use('read_file',{path:p}),/^error/,p);
 fs.symlinkSync('/etc',path.join(f.tree,'test','out'));assert.match(f.desk.use('read_file',{path:'test/out/hostname'}),/outside the repository/);
 assert.match(f.desk.use('run_tests',{files:['service/pacer.js']}),/give JavaScript test files/);
 assert.match(f.desk.use('shell',{cmd:'id'}),/unknown tool/);
});

test('giving up is an answer, and a model that goes away is not',async t=>{
 const f=setup(t);
 assert.deepEqual(await go(f,[['give_up',{found:'the list stops',missing:'the screen at that moment'}]]),{status:'gave_up',turns:1,found:'the list stops',missing:'the screen at that moment'});
 assert.equal((await write({ask:async()=>null,desk:f.desk,tree:f.tree,run:f.run,facts:{}})).status,'model_unavailable');
 assert.equal((await go(f,[])).status,'unfinished');
});

test('the model is told when its steps run out, and the last ones only take an answer',async t=>{
 const f=setup(t),offered=[],told=[],look=['grep',{pattern:'top'}];let i=0;
 const ask=async(messages,tools)=>{i++;offered.push(tools.length);if(messages.at(-1).role==='user'&&/steps are left/.test(messages.at(-1).content))told.push(i);
  const s=i===1?['replace',FIX]:i===2?['replace',TEST]:tools.length===2?['finish',{cause:'c',change:'d'}]:look;return {content:'',tool_calls:[{id:'c'+i,function:{name:s[0],arguments:JSON.stringify(s[1])}}]};};
 const r=await write({ask,desk:f.desk,tree:f.tree,run:f.run,facts:{}});
 assert.deepEqual([r.status,r.turns,r.reviewed],['draft',79,false]);assert.deepEqual(told,[46,71]);assert.deepEqual(offered.slice(-2),[7,2]);
});

test('the new test can be run on the old code, and the change is back afterwards',t=>{
 const f=setup(t),files=['test/locator.test.js'];f.desk.use('replace',FIX);f.desk.use('replace',TEST);
 assert.match(f.desk.use('run_tests',{files}),/^passed\n/);assert.match(f.desk.use('run_tests',{files,old_code:true}),/^FAILED on the old code/);assert.match(f.get(FIX.path),/Math\.round/);
 assert.match(f.desk.use('read_file',{path:FIX.path,start_line:2,end_line:2}),/^lines 2-2 /);
});

test('only fresh failures of reads are taken, never a platform signal, at most two a day',()=>{
 const now=Date.UTC(2026,11,8,6),r=(failure,op='search.posts',at=now-1000)=>JSON.stringify({at,failure,op,device:'d'}),pick=(lines,done={})=>nextRequest(lines,{done},now)?.failure||null;
 assert.equal(pick([r('A')]),'A');
 assert.equal(pick(['broken',r('A','follow'),r('A','dm'),r('A','post'),r('VERIFICATION_REQUIRED'),r('XHS_NOTE_IDS_ALTERED'),r('LOGIN_EXPIRED'),r('OLD','search.posts',now-8*DAY)]),null);
 assert.equal(pick([r('A'),r('B')],{[`${now-1000}:A`]:{at:now-DAY}}),'B');
 assert.equal(pick([r('A')],Object.fromEntries(Array.from({length:PER_DAY},(_,i)=>['x'+i,{at:now-1000}]))),null);
});

test('the record shows each failure with its screen and what came before and after',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fixdraft-db-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 let now=Date.UTC(2026,11,8,4),n=0;const store=new Store(path.join(dir,'queue.db'),{now:()=>now}),phone='android:c7dee0b3';
 store.register({id:phone,kind:'android',serial:'c7dee0b3',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 const inputs=path.join(dir,'input-log'),log=createInputLog(inputs,{now:()=>now});
 const read=code=>{store.submit({schema_version:'crawler.request.v1',idempotency_key:'k'+(++n),platform:'xiaohongshu',operation:'post.detail',effort:'full',targets:[{post_id:'n'+n}]});
  const c=store.claim();now+=8650;log(phone,{kind:'tap',values:[120,n]});log('android:7e9c701e',{kind:'tap',values:[9,9]});log(phone,{kind:'control_miss',nodes:[]});now+=350;if(code){store.event(null,'device.incident',{device_id:phone,kind:'control_miss',nodes:[{t:'全部'}]});store.fail(c,{code,scope:'item'});}else store.commit(c,{done:true});now+=60000;};
 read();read('FILTER_RESET_UNAVAILABLE');read();
 const e=evidence(store.db,{device:phone,failure:'FILTER_RESET_UNAVAILABLE',op:'post.detail',now,inputs});
 assert.deepEqual(e.latest[0].last_inputs_since_start,['8.65 s tap 120 2'],'only this phone, only this read, with the time');
 assert.deepEqual(e.in_14_days,{this_failure:1,same_operation_ok:2,other_devices_same_failure:0});
 assert.equal(e.latest.length,1);assert.deepEqual(e.latest[0].before,[{operation:'post.detail',result:'ok',seconds:9,minutes_before:1}]);
 assert.equal(e.latest[0].next.result,'ok');assert.match(e.latest[0].recorded_on_screen,/control_miss.*全部/);assert.match(e.device,/OPPO/);
});

// Not inside that sandbox: the suite also runs there, before and after a change.
const usable=!process.env.CRAWLER_FIX_SANDBOX&&spawnSync('bwrap',['--ro-bind','/','/','--unshare-all','true']).status===0;
test('tests run without network, home, host sockets or a writable .git',{skip:!usable&&'bwrap is not usable here, or this is the sandbox'},t=>{
 const f=setup(t),box=sandbox(f.repo,f.tree);
 f.put('test/probe.js',`const fs=require('fs'),net=require('net'),out={home:fs.existsSync(${JSON.stringify(os.homedir())}),run:fs.existsSync('/run'),env:Object.keys(process.env).sort().join()};
try{fs.appendFileSync('.git/config','x');out.git=true;}catch{out.git=false;}
net.connect(18199,'127.0.0.1').on('error',e=>{out.net=e.code;console.log(JSON.stringify(out));}).on('connect',()=>{out.net='open';console.log(JSON.stringify(out));process.exit();});`);
 const r=box(['node','test/probe.js']);assert.ok(r.ok,r.out);const o=JSON.parse(r.out);
 assert.deepEqual([o.home,o.run,o.git],[false,false,false]);assert.notEqual(o.net,'open');assert.ok(!/TOKEN|SECRET|KEY/.test(o.env),o.env);
});

test('localAsk sends X-LLM-Lane: batch and caps max_tokens <= 4096 so fixer never starves interactive slots',async()=>{
 const calls=[];
 const fakeFetch=async(url,init)=>{
  calls.push({url,headers:init.headers,body:JSON.parse(init.body)});
  return {ok:true,json:async()=>({choices:[{message:{role:'assistant',content:'ok'}}]})};
 };
 const source={base_url:'http://127.0.0.1:18199/',model:'local'};
 assert.equal(FIXER_MAX_TOKENS,4096);

 const askDefault=localAsk(source,undefined,{fetchImpl:fakeFetch});
 const msg=await askDefault([{role:'user',content:'hi'}],[]);
 assert.equal(msg.content,'ok');
 assert.equal(calls[0].url,'http://127.0.0.1:18199/v1/chat/completions');
 assert.equal(calls[0].headers['X-LLM-Lane'],'batch');
 assert.equal(calls[0].body.max_tokens,4096);
 assert.ok(calls[0].body.max_tokens<=4096);
 assert.equal(calls[0].body.reasoning_effort,'low','more thinking leaves no room for the answer');

 // Oversized caller budget is strictly clamped to 4096; smaller budget is respected.
 const askOversized=localAsk(source,'medium',{maxTokens:12000,fetchImpl:fakeFetch});
 await askOversized([{role:'user',content:'hi'}],[]);
 assert.equal(calls[1].headers['X-LLM-Lane'],'batch');
 assert.equal(calls[1].body.max_tokens,4096);

 const askSmall=localAsk(source,'medium',{maxTokens:2048,fetchImpl:fakeFetch});
 await askSmall([{role:'user',content:'hi'}],[]);
 assert.equal(calls[2].body.max_tokens,2048);
});

// ---- only a proposal ----
const {once,pythonSuite,XHS_ANALYSIS_MAY_CHANGE}=require('../tools/fixer/draft');
const deploy=require('../tools/fixer/deploy');
test('whatever FIX_AUTO_DEPLOY_TIER1 says, a run leaves a diff to review and touches neither git nor a service',async t=>{
 for(const flag of [undefined,'0','1']){
  const f=setup(t),runtime=path.join(f.dir,'runtime'),bin=path.join(f.dir,'bin'),called=path.join(f.dir,'called');
  const now=Date.UTC(2026,11,20,4),adapter='adapters/bili/adapter.js',git=(...a)=>{const r=spawnSync('git',a,{cwd:f.repo,encoding:'utf8'});assert.equal(r.status,0,a.join(' ')+r.stderr);return r.stdout;};
  // A tier 1 case: one small change in a read adapter.
  fs.mkdirSync(path.join(f.repo,'adapters/bili'),{recursive:true});fs.writeFileSync(path.join(f.repo,adapter),"'use strict';\nexports.views=d=>d.stat.view;\n");
  fs.writeFileSync(path.join(f.repo,'test/bili.test.js'),"const test=require('node:test'),assert=require('node:assert');\nconst {views}=require('../adapters/bili/adapter');\ntest('views',()=>assert.equal(views({stat:{view:3}}),3));\n");
  fs.writeFileSync(path.join(f.repo,'tools/test.cjs'),"const r=require('node:child_process').spawnSync(process.execPath,['--test'],{stdio:'inherit'});process.exit(r.status);\n");
  git('add','-A');git('-c','user.name=t','-c','user.email=t@localhost','commit','-q','-m','bili');
  fs.mkdirSync(path.join(runtime,'watcher'),{recursive:true});new Store(path.join(runtime,'queue.db'),{now:()=>now}).close();
  fs.writeFileSync(path.join(runtime,'watcher','code-requests.jsonl'),JSON.stringify({at:now-1000,failure:'PARSE_ERROR',op:'post.detail',device:'headless:bili',request:'no stat'})+'\n');
  // Anything that could restart a service would be found first in this folder.
  fs.mkdirSync(bin);for(const c of ['systemctl','bash','sh','restart-when-idle.sh'])fs.writeFileSync(path.join(bin,c),`#!/bin/dash\necho ${c} "$@" >> ${called}\n`,{mode:0o755});
  const state=()=>[git('rev-parse','HEAD'),git('status','--porcelain'),git('for-each-ref'),git('reflog'),git('stash','list'),fs.readFileSync(path.join(f.repo,adapter),'utf8')],before=state();
  const old={PATH:process.env.PATH,FIX_AUTO_DEPLOY_TIER1:process.env.FIX_AUTO_DEPLOY_TIER1},set=o=>{for(const [k,v] of Object.entries(o))if(v===undefined)delete process.env[k];else process.env[k]=v;};
  const done=['finish',{cause:'no stat',change:'null instead'}];let r;
  try{set({PATH:bin+path.delimiter+old.PATH,FIX_AUTO_DEPLOY_TIER1:flag});
   r=await once({repo:f.repo,runtime,now,box:(_repo,tree)=>direct(tree),ask:script([
    ['replace',{path:adapter,old:'d.stat.view',new:'d.stat?.view??null'}],
    ['replace',{path:'test/bili.test.js',old:"test('views',",new:"test('no stat',()=>assert.equal(views({}),null));\ntest('views',"}],done,done])});
  }finally{set(old);}
  assert.deepEqual([r.report.status,r.report.tier,r.report.deploy_status],['draft',1,undefined],r.report.reason||String(r.report.tier_reasons));
  assert.deepEqual(state(),before,'flag '+flag);assert.equal(fs.existsSync(called),false,'no service command');
  const out=path.join(runtime,'fix-drafts',r.id);assert.deepEqual(fs.readdirSync(out).sort(),['change.diff','evidence.json','log.txt','report.json']);
  git('apply','--check',path.join(out,'change.diff'));
  assert.match(fs.readFileSync(path.join(out,'change.diff'),'utf8'),/^\+exports\.views=d=>d\.stat\?\.view\?\?null;$/m);
  assert.equal(await once({repo:f.repo,runtime,now,ask:async()=>assert.fail('the request is done')}),null);
 }
});

test('the fixer has no code left that applies, commits, reverts or restarts',()=>{
 assert.deepEqual(Object.keys(deploy).sort(),['TIER1_ALLOWED_CODE','TIER1_MAX_CODE_FILES','TIER1_MAX_DIFF_LINES','classifyTier','parseDiffStats']);
 const read=n=>fs.readFileSync(path.join(__dirname,'..','tools','fixer',n+'.js'),'utf8');
 assert.doesNotMatch(read('deploy'),/require\(|process\.env/);
 assert.doesNotMatch(read('draft'),/process\.env\.FIX_|systemctl|restart-when-idle|'(?:apply|revert|reset|checkout|merge|push|stash)'/);
});

// pytest itself is not a dependency here: this runs the plain test functions of the files it is given.
const PYTEST=`import sys,glob,importlib,os,traceback
sys.path.insert(0,'.');bad=0;n=0
for a in sys.argv[1:]:
 for f in ([a] if a.endswith('.py') else sorted(glob.glob(a+'/test_*.py'))):
  m=importlib.import_module(f[:-3].replace('/','.'))
  for k in dir(m):
   if k.startswith('test_'):
    n+=1
    try: getattr(m,k)()
    except Exception as e: bad+=1;print('FAILED %s::%s - %r'%(f,k,e))
sys.exit(bad>0 or (5 if n==0 else 0))`;
test('xhs-analysis drafts cover the pipelines in use, run their pytest functions, and are always tier 2',t=>{
 for(const p of ['core/unified_collect/auditor.py','core/unified_collect/test_unified_collect.py','core/kol_analysis/worker.py'])assert.ok(XHS_ANALYSIS_MAY_CHANGE.test(p),p);
 for(const p of ['core/kol_sourcing/bili_ingest.py','tools/rockhouse_kol_ingest.py','core/llm/local_proxy.py','core/unified_collect/../llm/x.py','core/unified_collect/config.json','run.py'])assert.ok(!XHS_ANALYSIS_MAY_CHANGE.test(p),p);
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fixdraft-py-')));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const repo=path.join(dir,'repo'),tree=path.join(dir,'tree'),git=(...a)=>assert.equal(spawnSync('git',a,{cwd:repo}).status,0,a.join(' '));
 const file='core/unified_collect/sample.py',own='core/unified_collect/test_sample.py';
 for(const [f,s] of Object.entries({[file]:'def fans(d):\n    return d["fans"]\n',[own]:'from core.unified_collect.sample import fans\ndef test_ok():\n    assert fans({"fans": 10}) == 10\n','core/kol_analysis/test_other.py':'def test_other():\n    pass\n','.gitignore':'__pycache__\n'})){fs.mkdirSync(path.dirname(path.join(repo,f)),{recursive:true});fs.writeFileSync(path.join(repo,f),s);}
 git('init','-q');git('add','-A');git('-c','user.name=t','-c','user.email=t@localhost','commit','-q','-m','x');copyRepo(repo,'HEAD',tree);
 const seen=[],run=cmd=>{seen.push(cmd);assert.deepEqual(cmd.slice(0,3),['python3','-m','pytest']);const r=spawnSync('python3',['-B','-c',PYTEST,...cmd.filter(a=>a.startsWith('core/'))],{cwd:tree,encoding:'utf8'});return {ok:r.status===0,out:r.stdout+r.stderr};};
 const desk=new Desk(tree,run,{mayChange:XHS_ANALYSIS_MAY_CHANGE});
 assert.equal(desk.use('replace',{path:file,old:'d["fans"]',new:'d.get("fans", 0)'}),'changed');
 assert.equal(desk.use('replace',{path:own,old:'def test_ok():',new:'def test_missing():\n    assert fans({}) == 0\ndef test_ok():'}),'changed');
 assert.match(desk.use('run_tests',{files:[own]}),/^passed\n/);
 assert.match(desk.use('run_tests',{files:[own],old_code:true}),/^FAILED on the old code\nFAILED core\/unified_collect\/test_sample\.py::test_missing/);
 const judged=judge(tree,run,{mayChange:XHS_ANALYSIS_MAY_CHANGE,runSuite:pythonSuite});
 assert.equal(judged.status,'draft',judged.reason);assert.ok(seen.some(c=>c.slice(-2).join()==='core/unified_collect,core/kol_analysis'),'the whole suite is both folders');
 const tier=deploy.classifyTier({files:judged.files,diffText:'+return d.get("fans", 0)',reviewed:true,status:'draft',repoKind:'xhs-analysis'});
 assert.deepEqual([tier.tier,tier.reasons.includes('repo_requires_tier2:xhs-analysis')],[2,true]);
 fs.writeFileSync(path.join(tree,file),'def fans(d):\n    return None\n');
 assert.deepEqual(pythonSuite(run).failed,[own+'::test_missing',own+'::test_ok']);
});
