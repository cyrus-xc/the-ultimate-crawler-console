'use strict';
// The local model writes a fix for a failure of our own code that keeps coming
// back (runtime/watcher/code-requests.jsonl, written by the watcher). It works
// in a copy of the repository with six tools and no shell, git or network, and
// tests run in a sandbox. Supports both ultimate-crawler (JS + Python adapter
// tests) and xhs-analysis core/unified_collect + core/kol_analysis (Python). What
// it may change is a fixed list: never posts, DMs, follows, pacing, caps, brakes,
// approvals, the adb gateway or the observers. The result is a diff under
// runtime/fix-drafts/ for the weekly review; nothing is applied or restarted.
const config=require('../settings');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
const {GLOSSARY}=require('../watcher/facts');
const {PLATFORM_SIGNALS,isAuthCode}=require('../../service/auth_risk');
const playbook=require('../watcher/playbook');
const deploy=require('./deploy');
const {uiCode}=require('../../service/store');
const {dayKey}=require('../../service/input_log');
const {redactLog}=require('../../service/redact');

const MIN=60000,DAY=24*60*MIN,OFFSET=8*60*MIN;
const TURNS=80,LEFT=[35,10],MAX_MS=60*MIN,PER_DAY=2,FRESH=7*DAY;
const READS=new Set(['search.posts','profile.posts','profile.get','post.detail','post.metrics','post.comments','place.search','place.posts','link.resolve']);
const ACTIVITY_OPS=new Set(['follow','dm','post']);
const ACTIVITY_UI_FIX_CODES=new Set(['FOLLOW_BUTTON_NOT_FOUND','DM_SEND_CONTROL_UNAVAILABLE','PUBLISH_SHEET_UNCONFIRMED','PUBLISH_CONTENT_MISMATCH','PUBLISH_UNCONFIRMED']);
const MAY_CHANGE=/^(?:adapters\/xhs-phone\/(?:navigation|consumer|projection)\.js|adapters\/xhs-phone\/(?:capture_cli|observer_host)\.py|adapters\/xhs-web\/adapter\.js|adapters\/bili\/adapter\.js|adapters\/youtube\/adapter\.js|adapters\/media-web\/(?:adapter\.js|browser_worker\.py)|adapters\/douyin-web\/(?:adapter\.js|worker\.py|transport\.py)|android\/(?:ui_locator|android_adb|android_clipboard)\.js|service\/(?:store|worker|connection_recovery)\.js|test\/[\w.-]+\.(?:test\.js|py))$/;
const XHS_ANALYSIS_DIRS=['core/unified_collect','core/kol_analysis'];
const XHS_ANALYSIS_MAY_CHANGE=/^core\/(?:unified_collect|kol_analysis)\/[\w.-]+\.py$/;
const DEVICE_LABELS={'android:c7dee0b3':'OPPO (GM1910, Chinese XHS App)','android:7e9c701e':'Redmi (English XHS App)','web:xhs:default':'XHS Web','web:douyin:default':'Douyin Web','web:bili:default':'Bilibili Web','web:youtube:default':'YouTube Web','headless:bili':'Bilibili Headless','headless:youtube':'YouTube Headless'};
const IS_JS_TEST=/^test\/.+\.test\.js$/;
const IS_PYTEST=/^core\/(?:unified_collect|kol_analysis)\/test_[\w.-]+\.py$/;   // plain functions: unittest finds none of them
const IS_PY_TEST=f=>/^test\/test_[\w.-]+\.py$/.test(f)||IS_PYTEST.test(f);
const IS_TEST=f=>f.startsWith('test/')||IS_PYTEST.test(f);
const parse=text=>{try{return JSON.parse(text);}catch{return null;}};
const stamp=ms=>new Date(ms+OFFSET).toISOString().slice(0,16).replace('T',' ');

const SYSTEM_UCC=`You maintain a multi-platform crawler (Node.js + Python adapters for Android XHS phones, XHS/Douyin/Bilibili/YouTube web and headless adapters). You get the production record of one failure that keeps coming back (including sanitized error.diagnostics, request_meta flags, and adapter_log_tail) and must fix its cause in the code.
Work like a careful engineer: find the code path with grep and read_file, understand why the failure happens, then make the smallest change that fixes the cause, in the style of the code around it.
The record shows what happened, not why. If the record and the code together do not show the cause, call give_up and say which information is missing; that is a good answer, a guess is not.
Add one test that fails without your change to the matching file in test/ (JS test/*.test.js or Python test/test_*.py). Run that test file, then finish.
Rules: never change or delete an existing test; no catch-all that hides the failure; no new retries of reads and no shorter waits; never get around a login, verification or restriction screen.
Call finish only when the tests you ran pass. You have ${TURNS} steps in all, and a review of your change comes after the first finish: aim to call it by step ${TURNS-LEFT[0]}.`;

const SYSTEM_XHS_ANALYSIS=`You maintain the Python KOL pipelines in xhs-analysis: collection and audit in core/unified_collect/*.py, analysis in core/kol_analysis/*.py. You get the production systemd failure log and traceback of a job that crashed and must produce a verified patch draft for a person to review.
Work like a careful engineer: trace the traceback with grep and read_file, find the root cause, make the smallest clean fix, and add one pytest function to the matching test_*.py beside the code that fails on the old code and passes with your fix.
If the log and code do not prove the root cause, call give_up and say what is missing.
Rules: never change or delete an existing test; never touch outbound DM/email/approval code or weaken safety guards; never invent schema fields not accepted by ROCK-HOUSE.
Call finish only when the tests you ran pass. You have ${TURNS} steps in all, and a review of your change comes after the first finish: aim to call it by step ${TURNS-LEFT[0]}.`;

const HURRY=left=>`${left} steps are left. If the fix is made and its test passes, call finish now. If the cause is still not shown, call give_up and say what is missing. Open nothing new.`;
const REVIEW=suite=>`Before this change is accepted, review it as a second engineer would. Check each point with the tools, do not answer from memory:
1. The cause against the record. Go through every fact in it: how long the failed read took, error.diagnostics, request_meta, adapter_log_tail, the last inputs and their times, what the same operation did just before and after, how often it works. Each must follow from your cause. If one does not fit, or a slow page, an animation or a stalled connection explains the record as well, the cause is not shown: call give_up and say what would decide it.
2. Follow the failed operation from the recorded failure to its successful end with your change in place. After the check you fixed, which checks come next, and would each of them pass on the same screen or data? Fix every one that would not.
3. The same wrong assumption elsewhere: grep for the other places that use the function, label, role or field you changed or worked around.
4. Missing, empty or unreadable input: the code must then do nothing or fail clearly, never act as if all were well.
5. The whole test suite: ${suite}
Change what is needed, run the tests, and call finish again.`;
const S={type:'string'},I={type:'integer'};
const tool=(name,description,properties,required)=>({type:'function',function:{name,description,parameters:{type:'object',properties,required}}});
const TOOLS=[
 tool('list_files','List files and directories under a path in the repository.',{path:{...S,description:'Relative path, "." for root.'}},['path']),
 tool('grep','Search the repository with a regular expression.',{pattern:S,path:{...S,description:'Optional relative directory or file.'}},['pattern']),
 tool('read_file','Read numbered lines from a file (at most 250 lines).',{path:S,start_line:I,end_line:I},['path']),
 tool('replace','Replace one exact string in a file you are allowed to change.',{path:S,old:S,new:S},['path','old','new']),
 tool('run_tests','Run JavaScript test files in test/ (*.test.js) or Python test files (test/test_*.py, core/unified_collect/test_*.py, core/kol_analysis/test_*.py) in the sandbox. Set old_code to true to check that your new test fails without your code change.',{files:{type:'array',items:S},name:{...S,description:'Optional test name pattern (JS) or -k filter (Python).'},old_code:{type:'boolean'}},['files']),
 tool('finish','Call when the fix is in place and the tests pass.',{cause:{...S,description:'Why the failure happened, naming the code.'},change:{...S,description:'What you changed and what the new test checks.'}},['cause','change']),
 tool('give_up','Call when the record and code do not prove a cause, or the fix belongs in a file you may not change.',{found:S,missing:S},['found','missing']),
];

// ---- copy and sandbox ----
function git(cwd,...args){
 const r=spawnSync('git',args,{cwd,encoding:'utf8',maxBuffer:64<<20});
 if(r.status!==0)throw Error(`git ${args[0]}: ${(r.stderr||r.stdout).trim()}`);
 return r.stdout;
}
function copyRepo(repo,commit,to){
 fs.mkdirSync(to,{recursive:true,mode:0o700});
 const tar=spawnSync('git',['archive',commit],{cwd:repo,maxBuffer:256<<20});
 if(tar.status!==0)throw Error('git archive: '+tar.stderr);
 const ex=spawnSync('tar',['-x','-C',to],{input:tar.stdout});
 if(ex.status!==0)throw Error('tar: '+ex.stderr);
 git(to,'init','-q');git(to,'add','-A');git(to,'-c','user.name=fix-draft','-c','user.email=fix-draft@localhost','commit','-q','-m','base');
}
function sandbox(repo,tree){
 const real=p=>{try{return fs.realpathSync(p);}catch{return null;}};
 const mods=real(path.join(repo,'node_modules')),venv=real(path.join(repo,'.venv')),python=venv&&real(path.join(venv,'bin','python'));
 // The venv names its Python through links (uv keeps a version-less one), so
 // the installation is mounted under each name on the way.
 const home=python&&!python.startsWith('/usr/')?path.dirname(path.dirname(python)):null,named=new Set(home?[home]:[]);
 for(let link=home&&path.join(venv,'bin','python');link;){let next;try{next=path.resolve(path.dirname(link),fs.readlinkSync(link));}catch{break;}if(!next.startsWith(venv+path.sep))named.add(path.dirname(path.dirname(next)));link=next;}
 const ro=[mods&&[mods,path.join(tree,'node_modules')],venv&&[venv,venv],...[...named].map(n=>[home,n])].filter(Boolean);
 const pyBin=venv?path.join(venv,'bin','python'):'/usr/bin/python3';
 const box=['--ro-bind','/usr','/usr','--ro-bind','/etc','/etc','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib','/lib64','--symlink','usr/bin','/sbin','--dev','/dev','--proc','/proc','--tmpfs','/tmp',
  '--bind',tree,tree,'--ro-bind',path.join(tree,'.git'),path.join(tree,'.git'),...ro.flatMap(([a,b])=>['--ro-bind',a,b]),'--unshare-all','--die-with-parent','--new-session','--chdir',tree,'--clearenv',
  // The last three as in tools/test.cjs, for test files that are run by themselves.
  '--setenv','PATH','/usr/bin','--setenv','HOME','/tmp','--setenv','TZ','Asia/Shanghai','--setenv','XHS_RAW_EVIDENCE_ROOT','/tmp/raw','--setenv','ENABLE_TIKHUB_NETWORK','0','--setenv','ENABLE_LLM_NETWORK','0','--setenv','CRAWLER_FIX_SANDBOX','1','--setenv','PYTHON',pyBin];
 const runner=(cmd,timeout=240000)=>{
  const actual=cmd[0]==='python3'&&venv?[pyBin,...cmd.slice(1)]:cmd;
  const r=spawnSync('bwrap',[...box,...actual],{encoding:'utf8',timeout,maxBuffer:64<<20,killSignal:'SIGKILL'});
  return {ok:r.status===0,out:(r.stdout||'')+(r.stderr||'')};
 };
 runner.pythonBin=pyBin;
 return runner;
}
// A test runs inside the copy and could leave a link there, for the file or for
// a folder above it: nothing outside the sandbox may write through one.
const plain=(tree,file)=>{const p=path.join(fs.realpathSync(tree),file);try{return fs.realpathSync(p)===p&&fs.lstatSync(p).isFile();}catch{return false;}};
// Runs something on the code as it was, with the new tests in place.
function onOldCode(tree,fn){
 if(git(tree,'diff','--name-only').split('\n').some(f=>f&&!plain(tree,f)))throw Error('a changed file is not a plain file');
 const kept=git(tree,'diff','--name-only').split('\n').filter(f=>f&&!IS_TEST(f)).map(f=>[path.join(tree,f),fs.readFileSync(path.join(tree,f))]);
 try{for(const [p] of kept)fs.writeFileSync(p,spawnSync('git',['show','HEAD:'+path.relative(tree,p)],{cwd:tree,maxBuffer:64<<20}).stdout);return fn();}
 finally{for(const [p,t] of kept)fs.writeFileSync(p,t);}
}
const suite=run=>{const r=run(['node','tools/test.cjs'],600000);return {ok:r.ok,failed:[...new Set([...r.out.matchAll(/^✖ (.+?) \(/gm)].map(m=>m[1]))],out:r.out};};
const PYTEST=['python3','-m','pytest','-q','-p','no:cacheprovider'];
const pythonSuite=run=>{
 const r=run([...PYTEST,...XHS_ANALYSIS_DIRS],300000);
 const failed=[...new Set([...r.out.matchAll(/^(?:FAILED|ERROR) (\S+)/gm)].map(m=>m[1]))];
 return {ok:r.ok,failed,out:r.out};
};
function runTestFiles(run,files,name=null){
 const js=files.filter(f=>IS_JS_TEST.test(f)),unit=files.filter(f=>IS_PY_TEST(f)&&!IS_PYTEST.test(f)),py=files.filter(f=>IS_PYTEST.test(f));
 const named=flag=>name?[flag,String(name)]:[],runs=[
  js.length&&['node','--test',...named('--test-name-pattern'),...js],
  unit.length&&['python3','-m','unittest',...named('-k'),...unit],
  py.length&&[...PYTEST,...named('-k'),...py],
 ].filter(Boolean).map(cmd=>run(cmd));
 return {ok:runs.every(r=>r.ok),out:runs.map(r=>r.out).join('\n')};
}

class Desk {
 constructor(tree,run,{mayChange=MAY_CHANGE}={}){this.tree=fs.realpathSync(tree);this.run=run;this.mayChange=mayChange;}
 path(rel,write=false){
  const p=path.resolve(this.tree,String(rel||'.').replace(/^\/+/,'')),inside=q=>q===this.tree||q.startsWith(this.tree+path.sep);
  if(!inside(p)||!inside(fs.realpathSync(p))||/(?:^|\/)(?:\.git|node_modules|\.venv)(?:\/|$)/.test(path.relative(this.tree,p)))throw Error('outside the repository');
  if(write&&!this.mayChange.test(path.relative(this.tree,p)))throw Error('this file may not be changed; if the fix belongs there, call give_up and say so');
  return p;
 }
 rel(p){return path.relative(this.tree,p)||'.';}
 use(name,a){
  try{
   if(name==='list_files')return fs.readdirSync(this.path(a.path),{withFileTypes:true}).filter(e=>!['.git','node_modules','.venv'].includes(e.name)).map(e=>e.name+(e.isDirectory()?'/':'')).sort().join('\n').slice(0,4000);
   if(name==='grep'){
    const r=spawnSync('rg',['-n','--no-heading','--max-columns','260','--max-columns-preview','-g','!node_modules','-g','!.venv','-e',String(a.pattern),'--',this.rel(this.path(a.path))],{cwd:this.tree,encoding:'utf8',timeout:30000,maxBuffer:16<<20});
    const lines=(r.stdout||r.stderr||'').split('\n').filter(Boolean);
    return lines.slice(0,60).join('\n')+(lines.length>60?`\n... ${lines.length-60} more`:'')||'no match';
   }
   if(name==='read_file'){
    const lines=fs.readFileSync(this.path(a.path),'utf8').split('\n'),s=Math.max(1,+(a.start??a.start_line)||1),e=Math.min(lines.length,+(a.end??a.end_line)||s+249,s+249);
    return `lines ${s}-${e} of ${lines.length}\n`+lines.slice(s-1,e).map((l,i)=>`${s+i}\t${l}`).join('\n');
   }
   if(name==='replace'){
    const p=this.path(a.path,true),t=fs.readFileSync(p,'utf8'),n=a.old?t.split(a.old).length-1:0;
    if(n!==1)return `not changed: old occurs ${n} times, it must occur exactly once`;
    fs.writeFileSync(p,t.replace(a.old,()=>String(a.new??'')));return 'changed';
   }
   if(name==='run_tests'){
    const files=(a.files||[]).map(f=>this.rel(this.path(f)));
    if(!files.length||files.some(f=>!IS_JS_TEST.test(f)&&!IS_PY_TEST(f)))return 'give JavaScript test files in test/ or Python test files (test/test_*.py, core/unified_collect/test_*.py, core/kol_analysis/test_*.py)';
    const go=()=>runTestFiles(this.run,files,a.name||null),r=a.old_code===true?onOldCode(this.tree,go):go();
    return `${r.ok?'passed':'FAILED'}${a.old_code===true?' on the old code':''}\n`+r.out.slice(-5000);
   }
  }catch(error){return 'error: '+(error.code||error.message);}
  return 'unknown tool';
 }
}

// ---- what the model gets to see of the failure ----
// Sanitized request payload metadata (booleans/enums only — NEVER raw tokens or cookies).
function sanitizeRequestMeta(payload){
 if(!payload||typeof payload!=='object')return null;
 const targets=Array.isArray(payload.targets)?payload.targets:[];
 const t0=targets[0]&&typeof targets[0]==='object'?targets[0]:null;
 const hasToken=Boolean(
  payload.xsec_token||payload.access_token||
  targets.some(t=>t&&(t.xsec_token||t.access_token||(typeof t.url==='string'&&/xsec_token=/i.test(t.url))||(typeof t.observed_url==='string'&&/xsec_token=/i.test(t.observed_url))))
 );
 const hasObservedUrl=Boolean(payload.observed_url||targets.some(t=>t&&typeof t.observed_url==='string'&&t.observed_url.trim()));
 const hasUrl=Boolean(payload.url||targets.some(t=>t&&typeof t.url==='string'&&t.url.trim()));
 const targetKind=t0?(t0.post_id||t0.note_id?'post':t0.user_id||t0.sec_uid||t0.mid?'profile':t0.query||t0.keyword?'query':t0.url?'url':'other'):null;
 const meta={
  operation:payload.operation||null,
  platform:payload.platform||null,
  effort:payload.effort||null,
  route:payload.device_id||payload.route||payload.device_kind||null,
  target_count:targets.length,
  target_kind:targetKind,
  has_xsec_token:hasToken,
  has_observed_url:hasObservedUrl,
  has_url:hasUrl,
 };
 if(typeof payload.max_pages==='number')meta.max_pages=payload.max_pages;
 if(typeof payload.source==='string')meta.source=payload.source.slice(0,80);
 if(payload.options&&typeof payload.options==='object'){
  meta.option_keys=Object.keys(payload.options).filter(k=>!/token|cookie|secret|auth/i.test(k)).slice(0,12);
 }
 return meta;
}

function readServiceLogTail(fromMs,toMs,unit='ultimate-crawler.service',lines=80){
 if(!fromMs||!toMs)return null;
 const since='@'+Math.floor(Math.max(0,fromMs-5000)/1000);
 const until='@'+Math.ceil((toMs+5000)/1000);
 const r=spawnSync('journalctl',['--user','-u',unit,'--since',since,'--until',until,'-n',String(lines),'--no-pager'],{encoding:'utf8',timeout:8000,maxBuffer:2<<20});
 if(r.status!==0||!r.stdout)return null;
 const cleaned=redactLog(r.stdout).trim();
 return cleaned?cleaned.slice(-6000):null;
}

const INPUTS=new Set(['tap','swipe','keyevent','open_link','launch_app']);
function lastInputs(dir,device,from,to){
 if(!dir)return null;
 let text='';for(const key of new Set([dayKey(from),dayKey(to)]))try{text+=fs.readFileSync(path.join(dir,key+'.jsonl'),'utf8');}catch{}
 const rows=text.split('\n').filter(l=>l.includes(device)).map(parse).filter(e=>e&&e.device_id===device&&INPUTS.has(e.kind)&&e.at>=from&&e.at<=to);
 return rows.length?rows.slice(-15).map(e=>`${((e.at-from)/1000).toFixed(2)} s ${e.kind} ${e.values?e.values.join(' '):e.target||e.package||''}`.trim()):null;
}
function evidence(db,{device,failure,op,now,inputs=null,serviceLog=null}){
 const rows=db.prepare(`SELECT a.rowid seq,a.device_id device,a.state,a.error,a.started,a.finished,u.checkpoint IS NOT NULL pages,r.payload req_payload,json_extract(r.payload,'$.operation') op FROM attempts a
  JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.finished IS NOT NULL AND a.finished>? AND a.finished<=? ORDER BY a.rowid`).all(now-14*DAY,now)
  .map(r=>{const e=parse(r.error);return {...r,e,code:e?uiCode(e):null};});
 const own=rows.filter(r=>r.device===device),hits=own.filter(r=>r.op===op&&r.state==='failed'&&r.code===failure);
 const brief=r=>r&&{operation:r.op,result:r.state==='succeeded'?'ok':r.code,seconds:Math.round((r.finished-r.started)/1000)};
 const seen=db.prepare("SELECT payload FROM events WHERE type='device.incident' AND created BETWEEN ? AND ? ORDER BY seq");
 const incidents=r=>seen.all(r.started,r.finished+5000).map(x=>parse(x.payload)).filter(x=>x?.device_id===device);
 const latestHits=hits.slice(-5);
 const lastHit=latestHits.at(-1)||null;
 let adapterLogTail=null;
 if(lastHit&&typeof serviceLog==='function'){
  try{const raw=serviceLog(lastHit.started,lastHit.finished);adapterLogTail=raw?redactLog(raw).slice(-6000):null;}catch{adapterLogTail=null;}
 }
 // The phone's own log from the moment the App or our observer went away (adapters/xhs-phone/consumer.js): of the last
 // failure, or of the newest one before it that has it, because a phone that is gone leaves none.
 for(const r of latestHits.toReversed()){
  const crash=incidents(r).findLast(x=>x.kind==='crash_tail')?.logcat_tail;
  if(!crash)continue;
  adapterLogTail=[adapterLogTail,`--- phone logcat, failure of ${stamp(r.finished)} ---\n${redactLog(crash).slice(-4000)}`].filter(Boolean).join('\n');break;
 }
 return {
  failure,meaning:GLOSSARY[failure]||null,operation:op,device:DEVICE_LABELS[device]||(/^web:xhs:(.+)$/.test(device||'')?`XHS Web (${device.slice(8)})`:device),
  in_14_days:{this_failure:hits.length,same_operation_ok:own.filter(r=>r.op===op&&r.state==='succeeded').length,other_devices_same_failure:rows.filter(r=>r.device!==device&&r.op===op&&r.code===failure).length},
  ...(adapterLogTail?{adapter_log_tail:adapterLogTail}:{}),
  latest:latestHits.map(r=>{const i=own.indexOf(r);return {at:stamp(r.finished),seconds:Math.round((r.finished-r.started)/1000),error:{...r.e,code:r.e?.code},
   request_meta:sanitizeRequestMeta(parse(r.req_payload)),
   pages_already_read:!!r.pages,
   last_inputs_since_start:lastInputs(inputs,device,r.started,r.finished),
   before:own.slice(Math.max(0,i-2),i).map(x=>({...brief(x),minutes_before:Math.round((r.started-x.finished)/MIN)})),next:brief(own[i+1])||null,
   recorded_on_screen:incidents(r).filter(x=>x.kind!=='crash_tail').slice(-1).map(x=>JSON.stringify(x).slice(0,5000))[0]||null};}),
 };
}

function sourcingEvidence({unit,failure,op,now,logTail=''}){
 let tail=redactLog(logTail||'').trim();
 if(!tail&&unit){
  const r=spawnSync('journalctl',['--user','-u',String(unit),'-n','80','--no-pager'],{encoding:'utf8',timeout:8000,maxBuffer:2<<20});
  if(r.status===0&&r.stdout)tail=redactLog(r.stdout).trim();
 }
 return {
  repo:'xhs-analysis',
  unit:unit||null,
  failure,
  operation:op,
  at:stamp(now),
  in_14_days:{this_failure:1},
  journal_tail:tail.slice(-6000)||null,
 };
}

// ---- one fix ----
async function write({ask,desk,tree,run,facts,request,log=()=>{},now=Date.now,repoKind='ultimate-crawler',runSuite=suite,mayChange=MAY_CHANGE}){
 const started=now();let reviewed=false,done=null,gaveUp=null,turn=0;
 const pb=playbook.loadContext();
 const baseSys=repoKind==='xhs-analysis'?SYSTEM_XHS_ANALYSIS:SYSTEM_UCC;
 const sys=pb?baseSys+'\n\n'+pb:baseSys;
 const messages=[{role:'system',content:sys},{role:'user',content:'Production record of the failure (times are local):\n'+JSON.stringify(facts,null,1)+(request?`\nThe watcher's reading, which may be wrong: ${request}`:'')}];
 for(;turn<TURNS&&!done&&!gaveUp&&now()-started<MAX_MS;turn++){
  if(LEFT.includes(TURNS-turn)&&!(reviewed&&TURNS-turn===LEFT[0]))messages.push({role:'user',content:HURRY(TURNS-turn)});
  // The last steps only take an answer.
  const m=await ask(messages,turn<TURNS-2?TOOLS:TOOLS.filter(t=>/^(?:finish|give_up)$/.test(t.function.name)));if(!m)return {status:'model_unavailable',turns:turn};
  const calls=m.tool_calls||[];
  messages.push({role:'assistant',content:m.content||'',...(calls.length?{tool_calls:calls}:{})});
  if(!calls.length){messages.push({role:'user',content:'Go on with the tools, or call finish when the fix is made and tested, or give_up.'});continue;}
  for(const c of calls){
   const name=c.function?.name,a=parse(c.function?.arguments||'{}')||{};let result;
   if(name==='give_up'){gaveUp=a;result='ok';}
   else if(name==='finish'&&!reviewed&&turn<TURNS-2){const s=runSuite(run);reviewed=true;result=REVIEW(s.ok?'it passes.':'it fails now: '+(s.failed.slice(0,8).join('; ')||s.out.slice(-600)));}
   else if(name==='finish'){done=a;result='ok';}
   else result=desk.use(name,a);
   log(`${turn+1} ${name} ${JSON.stringify(a).slice(0,200)} -> ${result.slice(0,120).replace(/\n/g,' | ')}`);
   messages.push({role:'tool',tool_call_id:c.id,content:result});
  }
 }
 if(gaveUp)return {status:'gave_up',turns:turn,found:String(gaveUp.found||'').slice(0,600),missing:String(gaveUp.missing||'').slice(0,600)};
 if(!done)return {status:'unfinished',turns:turn};
 return {...judge(tree,run,{mayChange,runSuite}),turns:turn,reviewed,cause:String(done.cause||'').slice(0,900),change:String(done.change||'').slice(0,900)};
}
// Code decides whether this is a draft worth a reviewer's time.
function judge(tree,run,{mayChange=MAY_CHANGE,runSuite=suite}={}){
 const stat=git(tree,'diff','--numstat').split('\n').filter(Boolean).map(l=>{const [added,removed,file]=l.split('\t');return {file,added:+added,removed:+removed};});
 const files=stat.map(s=>s.file),code=files.filter(f=>!IS_TEST(f)),tests=files.filter(f=>IS_JS_TEST.test(f)||IS_PY_TEST(f)),no=reason=>({status:'rejected',reason,files});
 if(files.some(f=>!mayChange.test(f)))return no('changed a file it may not change');
 if(files.some(f=>!plain(tree,f)))return no('a changed file is not a plain file');
 if(!code.length)return no('changed no code');
 if(!tests.length)return no('added no test');
 if(stat.some(s=>IS_TEST(s.file)&&s.removed))return no('changed an existing test');
 const all=runSuite(run);if(!all.ok)return no('the test suite fails: '+(all.failed.slice(0,4).join('; ')||'no details'));
 // Its own test must fail on the old code, or it proves nothing.
 if(onOldCode(tree,()=>runTestFiles(run,tests)).ok)return no('its test also passes without the change');
 return {status:'draft',files};
}

const FIXER_MAX_TOKENS=4096;
// 'low': the local proxy turns 'medium' into 'high', and then the thinking alone used up the budget (4 of 6 drafts gave up).
function localAsk(source,effort='low',{maxTokens=FIXER_MAX_TOKENS,fetchImpl=fetch}={}){
 const budget=Math.min(FIXER_MAX_TOKENS,Math.max(1,Math.floor(Number(maxTokens)||FIXER_MAX_TOKENS)));
 return async(messages,tools)=>{
  for(let attempt=0;attempt<2;attempt++)try{
   const res=await fetchImpl(source.base_url.replace(/\/$/,'')+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json','X-LLM-Lane':'batch'},signal:AbortSignal.timeout(10*MIN),
    body:JSON.stringify({model:source.model,temperature:.2,max_tokens:budget,reasoning_effort:effort,tools,messages})});
   if(res.ok){const m=(await res.json()).choices?.[0]?.message;if(m)return m;}
  }catch{}
  return null;
 };
}

// The next request this may work on, or null. Follows, DMs and posts are left
// to a person, and so is anything that could be a platform signal.
function nextRequest(lines,state,now){
 const day=Math.floor((now+OFFSET)/DAY);
 if(Object.values(state.done||{}).filter(d=>Math.floor((d.at+OFFSET)/DAY)===day).length>=PER_DAY)return null;
 return lines.map(parse).find(r=>{
  if(!r?.failure||!(r.at>now-FRESH)||state.done?.[r.at+':'+r.failure])return false;
  if(PLATFORM_SIGNALS.has(r.failure)||isAuthCode(r.failure))return false;
  if(r.repo==='xhs-analysis')return /^sourcing\./.test(String(r.op||''))&&/^SOURCING_/.test(String(r.failure||''));
  return READS.has(r.op)||(ACTIVITY_OPS.has(r.op)&&ACTIVITY_UI_FIX_CODES.has(r.failure));
 })||null;
}
// base/now/out replay a past failure on the code of that day.
async function draft({repo,xhsAnalysisRepo=null,db,inputs=null,request,out,ask,base='HEAD',now=Date.now(),served=null,serviceLog=readServiceLogTail,box=sandbox}){
 fs.mkdirSync(out,{recursive:true,mode:0o700});
 const repoKind=request?.repo==='xhs-analysis'?'xhs-analysis':'ultimate-crawler';
 const targetRepo=repoKind==='xhs-analysis'?(xhsAnalysisRepo||process.env.XHS_ANALYSIS_REPO||path.resolve(repo,'..','xhs-analysis')):repo;
 const mayChange=repoKind==='xhs-analysis'?XHS_ANALYSIS_MAY_CHANGE:MAY_CHANGE;
 const runSuite=repoKind==='xhs-analysis'?pythonSuite:suite;
 const tree=fs.mkdtempSync(path.join(os.tmpdir(),'crawler-fix-')),commit=git(targetRepo,'rev-parse',base).trim(),log=l=>fs.appendFileSync(path.join(out,'log.txt'),l+'\n',{mode:0o600});
 try{
  copyRepo(targetRepo,commit,tree);
  const run=box(targetRepo,tree),before=runSuite(run);
  const facts=repoKind==='xhs-analysis'
   ?sourcingEvidence({unit:request.unit,failure:request.failure,op:request.op,now,logTail:request.log_tail||''})
   :evidence(db,{...request,now,inputs,serviceLog});
  fs.writeFileSync(path.join(out,'evidence.json'),JSON.stringify(facts,null,1),{mode:0o600});
  const started=Date.now();
  const result=!before.ok?{status:'base_failing',reason:before.failed.slice(0,4).join('; ')||before.out.slice(-300)}:await write({ask,desk:new Desk(tree,run,{mayChange}),tree,run,facts,request:request.request,log,repoKind,runSuite,mayChange});
  const diffText=git(tree,'diff');
  fs.writeFileSync(path.join(out,'change.diff'),diffText,{mode:0o600});
  const tierInfo=deploy.classifyTier({files:result.files||[],diffText,reviewed:!!result.reviewed,status:result.status,repoKind});
  const report={schema:'fix_draft_v1',repo_kind:repoKind,at:Date.now(),model:served,base:commit,request,times:facts.in_14_days?.this_failure||1,seconds:Math.round((Date.now()-started)/1000),...result,tier:tierInfo.tier,tier_reasons:tierInfo.reasons};
  fs.writeFileSync(path.join(out,'report.json.tmp'),JSON.stringify(report,null,1),{mode:0o600});fs.renameSync(path.join(out,'report.json.tmp'),path.join(out,'report.json'));
  return report;
 }finally{fs.rmSync(tree,{recursive:true,force:true});}
}

// One run of the timer: at most one draft, written to runtime/fix-drafts/<id>/.
async function once({repo,runtime,ask=null,now=Date.now(),box=sandbox}){
 const dir=path.join(runtime,'fix-drafts'),file=path.join(dir,'state.json');
 const read=p=>{try{return fs.readFileSync(p,'utf8');}catch{return '';}},state=parse(read(file))||{done:{}};
 const request=nextRequest(read(path.join(runtime,'watcher','code-requests.jsonl')).split('\n').filter(Boolean),state,now);
 if(!request)return null;
 const source=ask?null:config.localModel(config.settings());if(!ask&&!source)return null;
 const served=parse(read(path.join(runtime,'watcher','status.json')))?.model||{};if(served.up===false)return null;
 const id=`${stamp(now).slice(0,16).replace(/[-:]/g,'').replace(' ','-')}-${request.failure}`;
 const db=new (require('better-sqlite3'))(path.join(runtime,'queue.db'),{readonly:true,fileMustExist:true});
 let report;
 try{report=await draft({repo,db,inputs:path.join(runtime,'input-log'),request,out:path.join(dir,id),ask:ask||localAsk(source),served:served.name||null,now,box});}
 finally{db.close();}
 // Our own suite fails in the sandbox: no draft can be judged. The request stays
 // open and the failed job shows in the three-hourly check.
 if(report.status==='base_failing'){fs.rmSync(path.join(dir,id),{recursive:true,force:true});throw Error('the test suite fails in the sandbox before any change: '+report.reason);}
 // A model that went away did not answer: the request stays open.
 if(report.status!=='model_unavailable'){state.done={...state.done,[request.at+':'+request.failure]:{at:now,id,status:report.status,repo_kind:report.repo_kind,tier:report.tier}};fs.writeFileSync(file+'.tmp',JSON.stringify(state),{mode:0o600});fs.renameSync(file+'.tmp',file);}
 return {id,report};
}
async function main(){
 const repo=path.resolve(__dirname,'..','..'),r=await once({repo,runtime:path.resolve(process.env.CRAWLER_RUNTIME_DIR||path.join(repo,'runtime'))});
 if(r)process.stdout.write(`${r.id}: ${r.report.status} (${r.report.repo_kind}, tier ${r.report.tier}, for review)${r.report.reason?' ('+r.report.reason+')':''}\n`);
}
if(require.main===module)main().catch(error=>{process.stderr.write(String(error.stack||error)+'\n');process.exit(1);});
module.exports={Desk,evidence,sourcingEvidence,sanitizeRequestMeta,redactLog,readServiceLogTail,write,judge,draft,once,nextRequest,localAsk,FIXER_MAX_TOKENS,copyRepo,sandbox,suite,pythonSuite,MAY_CHANGE,XHS_ANALYSIS_MAY_CHANGE,PER_DAY,ACTIVITY_UI_FIX_CODES};
