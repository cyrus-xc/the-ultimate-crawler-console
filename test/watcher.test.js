'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../service/store');
const {Watcher}=require('../tools/watcher/watcher');
const {createInputLog}=require('../service/input_log');

function input(extra={}){return {schema_version:'crawler.request.v1',idempotency_key:'w1',platform:'xiaohongshu',operation:'post.detail',effort:'full',targets:[{post_id:'n1'}],...extra};}
function setup(t,{local=true,reply='트리거: 연속 상세 열기'}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'watcher-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const runtime=path.join(dir,'runtime'),analysis=path.join(dir,'analysis');
 fs.mkdirSync(runtime,{recursive:true});fs.mkdirSync(path.join(analysis,'runtime'),{recursive:true});fs.mkdirSync(path.join(analysis,'core','llm'),{recursive:true});
 fs.writeFileSync(path.join(analysis,'runtime','llm-settings.json'),JSON.stringify({pipeline:'x',agent:'x'}));
 fs.writeFileSync(path.join(analysis,'core','llm','sources.json'),JSON.stringify({x:{provider:local?'local':'deepseek',model:'M',base_url:'http://127.0.0.1:18199'}}));
 fs.writeFileSync(path.join(analysis,'.env'),'FEISHU_APP_ID=app\nPIPELINE_AGENT_APP_SECRET=secret\nFEISHU_CHAT_ID=chat\n');
 let now=Date.UTC(2026,10,27,8);
 const store=new Store(path.join(runtime,'queue.db'),{now:()=>now});
 store.register({id:'android:p',kind:'android',serial:'p',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 const calls=[];
 const fetchImpl=async(url,options)=>{const body=JSON.parse(options.body||'{}');calls.push({url,body});
  const json=url.includes('tenant_access_token')?{tenant_access_token:'t'}:url.includes('chat/completions')?{choices:[{message:{content:reply}}]}:{code:0};
  return {ok:true,json:async()=>json};};
 return {runtime,analysis,store,calls,fetchImpl,at:v=>{now=v;},now:()=>now};
}

test('a stopped phone list keeps what the screen showed: spinner, list end, scrollable lists',async t=>{
 const f=setup(t,{reply:'{"screen":"","cause":"unknown","why":"no facts explain it"}'});
 const log=createInputLog(path.join(f.runtime,'input-log'),{now:f.now});
 // Logged after the watcher starts: it reads only what is new since then.
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 log('android:p',{kind:'ui_blocked',overlay:null,panel:false,loading:true,end:null,lists:[{c:'RecyclerView',id:'com.xingin.xhs:id/list',h:1900}],labels:['Top','Latest']});
 await w.cycle();
 const incident=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','incidents.jsonl'),'utf8').trim());
 assert.equal(incident.code,'UI_BLOCKED');assert.equal(incident.panel,false);assert.equal(incident.loading,true);assert.equal(incident.end,null);
 assert.deepEqual(incident.lists,[{c:'RecyclerView',id:'com.xingin.xhs:id/list',h:1900}]);
});

test('a detection is journaled with its preceding sequence and analysed only by a local model',async t=>{
 const f=setup(t,{reply:'{"screen":"","cause":"unknown","why":"1 item and 1 swipe before; nothing in the facts explains it"}'});
 const log=createInputLog(path.join(f.runtime,'input-log'),{now:f.now});
 log('android:p',{kind:'swipe',values:[1,2,3,4,400]});
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 f.store.submit(input());const claim=f.store.claim();
 f.at(f.now()+20000);f.store.fail(claim,{code:'XHS_ACCESS_RESTRICTED',scope:'platform'});
 await w.cycle();
 const incident=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','incidents.jsonl'),'utf8').trim());
 assert.equal(incident.code,'XHS_ACCESS_RESTRICTED');assert.equal(incident.sequence.items.length,1);
 assert.equal(incident.sequence.input_counts.swipe,1);
 assert.equal(incident.analysis.cause,'unknown');assert.equal(incident.analysis.by,'model');assert.match(incident.analysis.why,/1 swipe/);
 assert.equal(incident.facts.platform_signal,true);assert.equal(incident.facts.swipes_30min,1);assert.equal(incident.confidence,'low');
 const llm=f.calls.find(c=>c.url.includes('chat/completions'));
 assert.equal(llm.url,'http://127.0.0.1:18199/v1/chat/completions');assert.equal(llm.body.model,'M');
 assert.match(fs.readFileSync(path.join(f.runtime,'watcher','journal.md'),'utf8'),/XHS_ACCESS_RESTRICTED/);
 await w.cycle();
 assert.equal(fs.readFileSync(path.join(f.runtime,'watcher','incidents.jsonl'),'utf8').trim().split('\n').length,1,'cursor prevents repeats');
});

test('a metered model is never called; evidence is still recorded',async t=>{
 const f=setup(t,{local:false});
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 f.store.submit(input());const claim=f.store.claim();f.store.fail(claim,{code:'VERIFICATION_REQUIRED',scope:'platform'});
 await w.cycle();
 assert.ok(!f.calls.some(c=>c.url.includes('chat/completions')));
 const recorded=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','incidents.jsonl'),'utf8').trim());
 assert.deepEqual([recorded.analysis.by,recorded.analysis.cause],['code','unknown'],'the code\'s own reading stands in');
});

test('a phone needing repair alerts once with @All and the database stays untouched',async t=>{
 const f=setup(t);
 f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id='android:p'").run();
 const before=fs.statSync(path.join(f.runtime,'queue.db')).mtimeMs;
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 await w.cycle();await w.cycle();
 const sent=f.calls.filter(c=>c.url.includes('/im/v1/messages'));
 assert.equal(sent.length,1);assert.match(JSON.parse(sent[0].body.content).text,/<at user_id="all">.*PHONE_NEEDS_REPAIR/s);
 assert.throws(()=>w.db.prepare("UPDATE devices SET health='ready'").run());
 assert.equal(fs.statSync(path.join(f.runtime,'queue.db')).mtimeMs,before);
});

test('daily summary goes out once after 23:30 without @',async t=>{
 const f=setup(t);
 const day=Math.floor((f.now()+8*3600000)/86400000)*86400000-8*3600000;
 f.at(day+23.6*3600000);
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 await w.cycle();await w.cycle();
 const sent=f.calls.filter(c=>c.url.includes('/im/v1/messages'));
 assert.equal(sent.length,1);const text=JSON.parse(sent[0].body.content).text;
 assert.match(text,/daily summary/);assert.ok(!/[\uac00-\ud7a3]/.test(text.split('\n\n')[0]),'English for partners');assert.ok(!text.includes('<at'));
});

test('a first start watches from now and ignores earlier failures',async t=>{
 const f=setup(t);
 f.store.submit(input());const claim=f.store.claim();f.store.fail(claim,{code:'XHS_ACCESS_RESTRICTED',scope:'platform'});
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 await w.cycle();
 assert.equal(fs.existsSync(path.join(f.runtime,'watcher','incidents.jsonl')),false);
});

// ---- whitelisted self-fix ----
let key=0;
function failPhone(f,code){
 f.store.submit(input({idempotency_key:'fix'+(++key),targets:[{post_id:'n'+key}]}));const claim=f.store.claim();
 f.at(f.now()+5000);f.store.fail(claim,{code,scope:'device'});
 return f.store.devices().find(d=>d.id==='android:p').health;
}
function fixWatcher(f,repairHealth='ready'){
 const repairs=[];
 const fetchImpl=async(url,options)=>{
  if(url.includes('repair-connection')){repairs.push({url,auth:options.headers.Authorization,body:JSON.parse(options.body)});
   if(repairHealth==='ready')f.store.db.prepare("UPDATE devices SET health='ready' WHERE id='android:p'").run();
   return {ok:true,json:async()=>({health:repairHealth})};}
  return f.fetchImpl(url,options);
 };
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,now:f.now,fetchImpl,service:{url:'http://127.0.0.1:8790',token:'tok'}});
 return {w,repairs,messages:()=>f.calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content).text)};
}

test('a transient App crash rests 2-5 minutes, then the guarded repair returns the phone',async t=>{
 const f=setup(t);const {w,repairs,messages}=fixWatcher(f);
 assert.equal(failPhone(f,'OBSERVER_DETACHED'),'unavailable');
 await w.cycle();assert.equal(repairs.length,0,'rests first');assert.deepEqual(messages(),[]);
 f.at(f.now()+5*60000);await w.cycle();
 assert.equal(repairs.length,1);assert.equal(repairs[0].url,'http://127.0.0.1:8790/v1/devices/repair-connection');
 assert.equal(repairs[0].auth,'Bearer tok');assert.deepEqual(repairs[0].body,{device_id:'android:p'});
 assert.deepEqual(messages().filter(m=>m.includes("person needed")),[],'a successful self-fix needs no person');
 assert.match(fs.readFileSync(path.join(f.runtime,'watcher','journal.md'),'utf8'),/자가 수정 성공/);
 const status=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','status.json'),'utf8'));
 assert.equal(status.agent,'crawler');assert.equal(status.until,null);assert.deepEqual(status.self_fixes_today,{'android:p':1});
});

test('a warning dialog that could not be dismissed is fixed by the watcher',async t=>{
 const f=setup(t);const {w,repairs,messages}=fixWatcher(f);
 failPhone(f,'APP_WARNING_CANCEL_UNAVAILABLE');f.at(f.now()+10*60000);await w.cycle();
 assert.equal(repairs.length,1);assert.deepEqual(messages().filter(m=>m.includes("person needed")),[]);
});

test('a command the gateway refused (an adapter bug) is fixed, not left idle for hours',async t=>{
 const f=setup(t);const {w,repairs,messages}=fixWatcher(f);
 failPhone(f,'ADB_COMMAND_UNSUPPORTED');f.at(f.now()+10*60000);await w.cycle();
 assert.equal(repairs.length,1);assert.deepEqual(messages().filter(m=>m.includes("person needed")),[]);
});

test('a failure outside the whitelist is never fixed and alerts a person',async t=>{
 const f=setup(t);const {w,repairs,messages}=fixWatcher(f);
 failPhone(f,'CAPTURE_TIMEOUT');f.at(f.now()+10*60000);await w.cycle();
 assert.equal(repairs.length,0);assert.match(messages()[0],/<at user_id="all">.*PHONE_NEEDS_REPAIR:CAPTURE_TIMEOUT/s);
});

test('keyword (item) failures do not count toward three in a row',async t=>{
 const f=setup(t);const {w,repairs,messages}=fixWatcher(f);
 for(let i=0;i<2;i++){f.store.submit(input({idempotency_key:'item'+i+key,targets:[{post_id:'i'+i}]}));const c=f.store.claim();f.at(f.now()+5000);f.store.fail(c,{code:'QUICK_FILTER_RESET_UNAVAILABLE',scope:'item'});}
 assert.equal(failPhone(f,'APP_MAIN_PROCESS_MISMATCH'),'unavailable');
 f.at(f.now()+10*60000);await w.cycle();
 assert.equal(repairs.length,1,'the phone fault is fixed');assert.deepEqual(messages().filter(m=>m.includes("person needed")),[]);
});

test('three failures in a row alert instead of fixing',async t=>{
 const f=setup(t);const {w,repairs,messages}=fixWatcher(f);
 for(let i=0;i<3;i++){f.store.db.prepare("UPDATE devices SET health='ready' WHERE id='android:p'").run();failPhone(f,'APP_NOT_READY');}
 f.at(f.now()+10*60000);await w.cycle();
 assert.equal(repairs.length,0);assert.match(messages()[0],/FAILED_IN_ROW_3:APP_NOT_READY/);
});

test('a failed repair alerts, and fixes stop at three per phone per day',async t=>{
 const f=setup(t);
 const failing=fixWatcher(f,'unavailable');
 failPhone(f,'UI_BLOCKED_BY_OVERLAY');f.at(f.now()+10*60000);await failing.w.cycle();
 assert.equal(failing.repairs.length,1);assert.match(failing.messages().join('\n'),/SELF_FIX_FAILED:UI_BLOCKED_BY_OVERLAY/);
 const f2=setup(t);const {w,repairs,messages}=fixWatcher(f2);
 for(let i=0;i<4;i++){
  f2.store.submit(input({idempotency_key:'ok'+i+key,targets:[{post_id:'ok'+i}]}));f2.store.finish(f2.store.claim(),'succeeded');
  failPhone(f2,'PHONE_PAGE_RESPONSE_UNOBSERVED');f2.at(f2.now()+10*60000);await w.cycle();
 }
 assert.equal(repairs.length,3);assert.match(messages().at(-1),/SELF_FIX_LIMIT:PHONE_PAGE_RESPONSE_UNOBSERVED/);
 // Readers see who acted: the code rule fixed it, and why it stopped.
 assert.equal(messages().filter(m=>m.includes('auto-fix (code rule: rest + reconnect, no AI)')).length,3);
 assert.ok(messages().at(-1).includes('used 3/3 times today'));
});

test('the shared local model is asked at most six times an hour',async t=>{
 const f=setup(t);const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,now:f.now,fetchImpl:f.fetchImpl});
 for(let i=0;i<8;i++)await w.ask('s','u');
 assert.equal(f.calls.filter(c=>c.url.includes('chat/completions')).length,6);
 f.at(f.now()+61*60000);await w.ask('s','u');
 assert.equal(f.calls.filter(c=>c.url.includes('chat/completions')).length,7);
});

test('the watcher asks without reasoning unless sources.json sets it (a thinking model empties short budgets)',async t=>{
 const f=setup(t);const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,now:f.now,fetchImpl:f.fetchImpl});
 await w.ask('s','u');
 fs.writeFileSync(path.join(f.analysis,'core','llm','sources.json'),JSON.stringify({x:{provider:'local',model:'M',base_url:'http://127.0.0.1:18199',reasoning_effort:'low'}}));
 await w.ask('s','u');
 assert.deepEqual(f.calls.filter(c=>c.url.includes('chat/completions')).map(c=>c.body.reasoning_effort),['none','low']);
});

test('an unreachable local model is reported once after 10 minutes, and once when it is back',async t=>{
 const f=setup(t);let up=false;
 const fetchImpl=async(url,options={})=>{if(url.endsWith('/v1/models')){if(!up)throw new Error('ECONNREFUSED');return {ok:true,json:async()=>({})};}return f.fetchImpl(url,options);};
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,now:f.now,fetchImpl});
 const texts=()=>f.calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content||'{}').text||'');
 await w.modelHealth(f.now());f.at(f.now()+5*60000);await w.modelHealth(f.now());
 assert.equal(texts().length,0,'not before 10 minutes');
 f.at(f.now()+6*60000);await w.modelHealth(f.now());await w.modelHealth(f.now());
 assert.equal(texts().filter(x=>/offline/.test(x)).length,1);
 up=true;await w.modelHealth(f.now());await w.modelHealth(f.now());
 assert.equal(texts().filter(x=>/back online/.test(x)).length,1);
});

test('a phone adb cannot see for 30 minutes asks a person once; a short drop does not',async t=>{
 const f=setup(t);
 f.store.db.prepare("UPDATE devices SET health='disconnected' WHERE id='android:p'").run();
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,until:f.now()+3600e3,now:f.now,fetchImpl:f.fetchImpl});
 const sent=()=>f.calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content).text);
 await w.cycle();f.at(f.now()+10*60e3);await w.cycle();
 assert.deepEqual(sent().filter(m=>/PHONE_DISCONNECTED/.test(m)),[],'a 10-minute drop is not alerted');
 f.at(f.now()+25*60e3);await w.cycle();f.at(f.now()+5*60e3);await w.cycle();
 const alerts=sent().filter(m=>/PHONE_DISCONNECTED/.test(m));
 assert.equal(alerts.length,1);assert.match(alerts[0],/<at user_id="all">.*File transfer/s);
});

test('the watcher self-fixes exactly the phone failures the service can repair',()=>{
 const {SELF_FIX}=require('../tools/watcher/watcher.js'),{REPAIRABLE_UI_CODES}=require('../service/store.js');
 assert.deepEqual([...SELF_FIX].sort(),[...REPAIRABLE_UI_CODES].sort());
});

// 12-05: the model got raw JSON and had to name a trigger and a value every
// time. Now a reply outside the code's candidates is dropped for the code's pick.
test('a model answer outside the code-checked candidates is replaced by the code pick',async t=>{
 const f=setup(t,{reply:'{"screen":"x","cause":"rapid_swipes","why":"made up"}'});
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 f.store.submit(input());const claim=f.store.claim();f.store.fail(claim,{code:'VERIFICATION_REQUIRED',scope:'platform'});
 await w.cycle();
 const recorded=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','incidents.jsonl'),'utf8').trim());
 assert.deepEqual([recorded.analysis.by,recorded.analysis.cause],['code','unknown']);
 const sent=f.calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content).text).join('\n');
 assert.match(sent,/Meaning: XHS showed a verification/);assert.match(sent,/Facts \(code\):/);
 assert.match(sent,/Value to review: none/);assert.ok(!/rapid_swipes/.test(sent));
});

test('a post without a cover past the grace period is reported once per set, and once when all are covered',async t=>{
 const f=setup(t);
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,now:f.now,fetchImpl:f.fetchImpl});
 const texts=()=>f.calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content||'{}').text||'');
 const dir=path.join(f.analysis,'runtime','post-covers');fs.mkdirSync(dir,{recursive:true});
 const write=(missing,extra={})=>fs.writeFileSync(path.join(dir,'invariant.json'),JSON.stringify({schema:'post_cover_invariant_v1',checked_at:new Date(f.now()).toISOString(),
  last_ok_at:new Date(f.now()).toISOString(),error:null,grace_hours:6,missing,...extra}));
 const row=(id,overdue,reason='POST_URL_NOT_A_NOTE')=>({post_id:id,campaign_id:'c',campaign_title:'Amalfi',account_name:'岚之翼魂',reason,overdue});
 await w.postCovers(f.now());
 assert.equal(texts().length,0,'no invariant yet: nothing to say');
 write([row('p1',false)]);await w.postCovers(f.now());
 assert.equal(texts().length,0,'inside the grace period');
 write([row('p1',true)]);await w.postCovers(f.now());await w.postCovers(f.now());
 assert.equal(texts().length,1);
 assert.match(texts()[0],/ROCK-HOUSE post cover missing \(person needed\): 1 post/);
 assert.match(texts()[0],/Amalfi: 岚之翼魂 - the registered link is not a note .*\[POST_URL_NOT_A_NOTE\]/);
 write([row('p1',true,'CRAWL_BUDGET_SPENT')]);await w.postCovers(f.now());
 assert.equal(texts().length,1,'a new reason for the same post is not a new alert');
 write([row('p1',true),row('p2',true,'CRAWL_TIMEOUT')]);await w.postCovers(f.now());
 assert.equal(texts().length,2);assert.match(texts()[1],/2 post\(s\).*\n.*\n- Amalfi: 岚之翼魂 - the crawler read of the note failed \[CRAWL_TIMEOUT\]/);
 write([]);await w.postCovers(f.now());await w.postCovers(f.now());
 assert.equal(texts().length,3);assert.match(texts()[2],/every listed post shows its cover again/);
});

test('a post-cover sweep that stops completing is reported once, and once when it completes again',async t=>{
 const f=setup(t);
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,now:f.now,fetchImpl:f.fetchImpl});
 const texts=()=>f.calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content||'{}').text||'');
 const dir=path.join(f.analysis,'runtime','post-covers');fs.mkdirSync(dir,{recursive:true});
 const ok=new Date(f.now()).toISOString();
 fs.writeFileSync(path.join(dir,'invariant.json'),JSON.stringify({schema:'post_cover_invariant_v1',last_ok_at:ok,checked_at:ok,error:'ROCKHOUSE_UNREACHABLE',
  missing:[{post_id:'p1',overdue:true,reason:'COVER_NOT_OBSERVED'}]}));
 f.at(f.now()+2*3600e3);await w.postCovers(f.now());
 assert.equal(texts().filter(x=>/has not completed/.test(x)).length,0,'2 hours is not yet stale');
 assert.equal(texts().filter(x=>/cover missing/.test(x)).length,1);
 f.at(f.now()+3600e3);await w.postCovers(f.now());await w.postCovers(f.now());
 assert.equal(texts().filter(x=>/has not completed since .*ROCKHOUSE_UNREACHABLE/.test(x)).length,1);
 fs.writeFileSync(path.join(dir,'invariant.json'),JSON.stringify({schema:'post_cover_invariant_v1',last_ok_at:new Date(f.now()).toISOString(),checked_at:new Date(f.now()).toISOString(),error:null,missing:[]}));
 await w.postCovers(f.now());
 assert.equal(texts().filter(x=>/completing again/.test(x)).length,1);
 assert.equal(texts().filter(x=>/shows its cover again/.test(x)).length,1);
});
