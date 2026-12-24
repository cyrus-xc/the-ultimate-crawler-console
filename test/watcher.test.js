'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../service/store');
const {Watcher}=require('../tools/watcher/watcher');
const {createInputLog}=require('../service/input_log');

function input(extra={}){return {schema_version:'crawler.request.v1',idempotency_key:'w1',platform:'xiaohongshu',operation:'post.detail',effort:'full',targets:[{post_id:'n1'}],...extra};}
function setup(t,{local=true,reply='트리거: 연속 상세 열기',envExtra={}}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'watcher-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const runtime=path.join(dir,'runtime'),env={FEISHU_APP_ID:'app',PIPELINE_AGENT_APP_SECRET:'secret',FEISHU_CHAT_ID:'chat',LOCAL_LLM_URL:local?'http://127.0.0.1:18199':'https://api.deepseek.com',...envExtra};
 fs.mkdirSync(runtime,{recursive:true});
 let now=Date.UTC(2026,10,27,8);
 const store=new Store(path.join(runtime,'queue.db'),{now:()=>now});
 store.register({id:'android:p',kind:'android',serial:'p',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 const calls=[];
 const fetchImpl=async(url,options)=>{const body=JSON.parse(options.body||'{}');calls.push({url,body,lane:options.headers?.['X-LLM-Lane']});
  const json=url.includes('tenant_access_token')?{tenant_access_token:'t'}:url.includes('chat/completions')?{choices:[{message:{content:reply}}]}:{code:0};
  return {ok:true,json:async()=>json};};
 return {runtime,env,store,calls,fetchImpl,at:v=>{now=v;},now:()=>now};
}

test('a stopped phone list keeps what the screen showed: spinner, list end, scrollable lists',async t=>{
 const f=setup(t,{reply:'{"screen":"","cause":"unknown","why":"no facts explain it"}'});
 const log=createInputLog(path.join(f.runtime,'input-log'),{now:f.now});
 // Logged after the watcher starts: it reads only what is new since then.
 const w=new Watcher({runtime:f.runtime,env:f.env,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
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
 const w=new Watcher({runtime:f.runtime,env:f.env,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 f.store.submit(input());const claim=f.store.claim();
 f.at(f.now()+20000);f.store.fail(claim,{code:'XHS_ACCESS_RESTRICTED',scope:'platform'});
 await w.cycle();
 const incident=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','incidents.jsonl'),'utf8').trim());
 assert.equal(incident.code,'XHS_ACCESS_RESTRICTED');assert.equal(incident.sequence.items.length,1);
 assert.equal(incident.sequence.input_counts.swipe,1);
 assert.equal(incident.analysis.cause,'unknown');assert.equal(incident.analysis.by,'model');assert.match(incident.analysis.why,/1 swipe/);
 assert.equal(incident.facts.platform_signal,true);assert.equal(incident.facts.swipes_30min,1);assert.equal(incident.confidence,'low');
 const llm=f.calls.find(c=>c.url.includes('chat/completions'));
 assert.equal(llm.url,'http://127.0.0.1:18199/v1/chat/completions');assert.equal(llm.body.model,'local');
 assert.match(fs.readFileSync(path.join(f.runtime,'watcher','journal.md'),'utf8'),/XHS_ACCESS_RESTRICTED/);
 await w.cycle();
 assert.equal(fs.readFileSync(path.join(f.runtime,'watcher','incidents.jsonl'),'utf8').trim().split('\n').length,1,'cursor prevents repeats');
});

test('a metered model is never called; evidence is still recorded',async t=>{
 const f=setup(t,{local:false});
 const w=new Watcher({runtime:f.runtime,env:f.env,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 f.store.submit(input());const claim=f.store.claim();f.store.fail(claim,{code:'VERIFICATION_REQUIRED',scope:'platform'});
 await w.cycle();
 assert.ok(!f.calls.some(c=>c.url.includes('chat/completions')));
 const recorded=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','incidents.jsonl'),'utf8').trim());
 assert.deepEqual([recorded.analysis.by,recorded.analysis.cause],['code','unknown'],'the code\'s own reading stands in');
});

test('a phone needing repair alerts once without @All by default and the database stays untouched',async t=>{
 const f=setup(t);
 f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id='android:p'").run();
 const before=fs.statSync(path.join(f.runtime,'queue.db')).mtimeMs;
 const w=new Watcher({runtime:f.runtime,env:f.env,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 await w.cycle();await w.cycle();
 const sent=f.calls.filter(c=>c.url.includes('/im/v1/messages'));
 assert.equal(sent.length,1);const text=JSON.parse(sent[0].body.content).text;
 assert.ok(!text.includes('<at user_id="all">'),'@All disabled by default');
 assert.match(text,/PHONE_NEEDS_REPAIR/);
 assert.throws(()=>w.db.prepare("UPDATE devices SET health='ready'").run());
 assert.equal(fs.statSync(path.join(f.runtime,'queue.db')).mtimeMs,before);
});

test('daily summary writes daily-summary-latest.json without standalone Feishu push by default; WATCHER_DAILY_FEISHU=1 opts in',async t=>{
 const f=setup(t);
 const day=Math.floor((f.now()+8*3600000)/86400000)*86400000-8*3600000;
 f.at(day+23.6*3600000);
 const w=new Watcher({runtime:f.runtime,env:f.env,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 await w.cycle();await w.cycle();
 assert.equal(f.calls.filter(c=>c.url.includes('/im/v1/messages')).length,0,'standalone daily summary disabled by default');
 const snap=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','daily-summary-latest.json'),'utf8'));
 assert.equal(snap.schema,'crawler_daily_summary_v1');
 assert.match(fs.readFileSync(path.join(f.runtime,'watcher','journal.md'),'utf8'),/daily summary/);
 // Opt-in standalone send (with quiet hours off) sends once without @All
 const f2=setup(t,{envExtra:{WATCHER_DAILY_FEISHU:'1',FEISHU_QUIET_HOURS:'off'}});
 f2.at(day+23.6*3600000);
 const w2=new Watcher({runtime:f2.runtime,env:f2.env,until:f2.now()+1,now:f2.now,fetchImpl:f2.fetchImpl});
 await w2.cycle();await w2.cycle();
 const sent=f2.calls.filter(c=>c.url.includes('/im/v1/messages'));
 assert.equal(sent.length,1);const text=JSON.parse(sent[0].body.content).text;
 assert.match(text,/daily summary/);assert.ok(!/[\uac00-\ud7a3]/.test(text.split('\n\n')[0]),'English for partners');assert.ok(!text.includes('<at'));
});

test('a first start watches from now and ignores earlier failures',async t=>{
 const f=setup(t);
 f.store.submit(input());const claim=f.store.claim();f.store.fail(claim,{code:'XHS_ACCESS_RESTRICTED',scope:'platform'});
 const w=new Watcher({runtime:f.runtime,env:f.env,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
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
 const w=new Watcher({runtime:f.runtime,env:f.env,now:f.now,fetchImpl,service:{url:'http://127.0.0.1:8790',token:'tok'}});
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
 assert.match(fs.readFileSync(path.join(f.runtime,'watcher','journal.md'),'utf8'),/Auto-fix succeeded/);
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

test('watcher self-fixes CAPTURE_FAILED attachment diagnostics mapped by uiCode while leaving capture-stage failures for a person',async t=>{
 for(const exceptionType of ['NotSupportedError','ObserverStartTimeout']){
  const f=setup(t);const {w,repairs,messages}=fixWatcher(f);
  f.store.submit(input({idempotency_key:'att'+(++key),targets:[{post_id:'n'+key}]}));const claim=f.store.claim();
  f.at(f.now()+5000);f.store.fail(claim,{code:'CAPTURE_FAILED',scope:'device',diagnostics:{stage:'attachment',exception_type:exceptionType}});
  f.at(f.now()+10*60000);await w.cycle();
  assert.equal(repairs.length,1,exceptionType);
  assert.deepEqual(messages().filter(m=>m.includes('person needed')),[],exceptionType);
 }
 const f2=setup(t);const {w:w2,repairs:repairs2,messages:messages2}=fixWatcher(f2);
 f2.store.submit(input({idempotency_key:'cap'+(++key),targets:[{post_id:'n'+key}]}));const claim2=f2.store.claim();
 f2.at(f2.now()+5000);f2.store.fail(claim2,{code:'CAPTURE_FAILED',scope:'device',diagnostics:{stage:'capture',exception_type:'NotSupportedError'}});
 f2.at(f2.now()+10*60000);await w2.cycle();
 assert.equal(repairs2.length,0);
 assert.match(messages2().join('\n'),/PHONE_NEEDS_REPAIR:CAPTURE_FAILED/);
});

test('a failure outside the whitelist is never fixed and alerts a person',async t=>{
 const f=setup(t);const {w,repairs,messages}=fixWatcher(f);
 failPhone(f,'CAPTURE_TIMEOUT');f.at(f.now()+10*60000);await w.cycle();
 assert.equal(repairs.length,0);assert.ok(!messages()[0].includes('<at user_id="all">'));assert.match(messages()[0],/PHONE_NEEDS_REPAIR:CAPTURE_TIMEOUT/);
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
 for(let i=0;i<3;i++){f.store.db.prepare("UPDATE devices SET health='ready' WHERE id='android:p'").run();failPhone(f,'PHONE_FIRST_PAGE_UNOBSERVED');}
 f.at(f.now()+10*60000);await w.cycle();
 assert.equal(repairs.length,0);assert.match(messages()[0],/FAILED_IN_ROW_3:PHONE_FIRST_PAGE_UNOBSERVED/);
});

test('a failed repair alerts, and fixes stop at three per phone per day',async t=>{
 const f=setup(t);
 const failing=fixWatcher(f,'unavailable');
 failPhone(f,'UI_BLOCKED_BY_OVERLAY');f.at(f.now()+10*60000);await failing.w.cycle();
 assert.equal(failing.repairs.length,1);assert.match(failing.messages().join('\n'),/SELF_FIX_FAILED:UI_BLOCKED_BY_OVERLAY/);
 const f2=setup(t,{envExtra:{FEISHU_INFRA_CHAT_ID:'infra'}});const {w,repairs,messages}=fixWatcher(f2);
 // Different failures: the same one twice opens its circuit breaker first (brain-episodes.test.js).
 for(const [i,code] of ['SEARCH_CONTROL_UNAVAILABLE','QUICK_FILTER_RESET_UNAVAILABLE','UI_CONTROL_NOT_FOUND','PHONE_PAGE_RESPONSE_UNOBSERVED'].entries()){
  f2.store.submit(input({idempotency_key:'ok'+i+key,targets:[{post_id:'ok'+i}]}));f2.store.finish(f2.store.claim(),'succeeded');
  failPhone(f2,code);f2.at(f2.now()+10*60000);await w.cycle();
 }
 assert.equal(repairs.length,3);assert.match(messages().at(-1),/SELF_FIX_LIMIT:PHONE_PAGE_RESPONSE_UNOBSERVED/);
 // Readers see who decided (this model's reply is unusable), and why it stopped.
 assert.equal(messages().filter(m=>m.includes('auto-fix by the fixed rule (the local model gave no usable answer)')).length,3);
 assert.ok(messages().at(-1).includes('used 3/3 times today'));
});

// ---- the local model runs the recovery (12-08) ----
function operated(t,reply,envExtra={FEISHU_INFRA_CHAT_ID:'infra',FEISHU_QUIET_HOURS:'off'}){
 const f=setup(t,{reply,envExtra}),modes=[],x=fixWatcher(f),inner=x.w.fetchImpl;
 x.w.fetchImpl=async(url,options)=>{if(url.includes('/v1/devices/mode')){modes.push(JSON.parse(options.body));return {ok:true,json:async()=>({})};}return inner(url,options);};
 x.w.guard=new (require('../tools/watcher/guard').Guard)(x.w);x.w.state.model={up:true,checked:f.now()+DAY_MS,served:'qwen3.8-flash-next'};
 return {f,modes,...x,asked:()=>f.calls.filter(c=>c.url.includes('chat/completions')&&c.body.messages[0].content.startsWith('You operate the phones'))};
}
const DAY_MS=86400000;
const lines=(f,name)=>{try{return fs.readFileSync(path.join(f.runtime,'watcher',name),'utf8').trim().split('\n').map(l=>JSON.parse(l));}catch{return [];}};

test('the local model decides that a stopped phone returns, and Feishu names it',async t=>{
 const {f,w,repairs,messages,modes,asked}=operated(t,'{"action":"reconnect","why":"First stop today, so a one-off.","code_change":"Invented after one failure."}');
 failPhone(f,'APP_MAIN_PROCESS_MISMATCH');
 await w.alerts(f.now());assert.equal(asked().length,0,'the 2-5 minute rest comes first');
 f.at(f.now()+5*60000);await w.alerts(f.now());
 assert.equal(asked().length,1);assert.equal(repairs.length,1);assert.deepEqual(modes,[]);
 const facts=JSON.parse(asked()[0].body.messages[1].content);
 assert.equal(facts.failure,'APP_MAIN_PROCESS_MISMATCH');assert.equal(facts.app_ended_today,1);assert.equal(facts.previous_stop,null);assert.equal(facts.returns_limit,3);
 const m=messages().at(-1);assert.match(m,/auto-fix by Qwen 3\.8: .* -> back to work \(1\/3 today\)\nWhy: First stop today/);
 assert.ok(!m.includes('Invented'),'no code request after a first failure');assert.deepEqual(lines(f,'code-requests.jsonl'),[]);
 assert.equal(lines(f,'operator.jsonl')[0].decision.action,'reconnect');
});

test('the local model can rest a phone that stopped again: off first, then returned, and the old mode comes back',async t=>{
 const {f,w,repairs,messages,modes}=operated(t,'{"action":"rest","why":"Stopped again after 0 good reads.","code_change":null}');
 failPhone(f,'OBSERVER_DETACHED');f.at(f.now()+5*60000);await w.alerts(f.now());
 assert.equal(modes.length,1);assert.equal(modes[0].mode,'off');assert.ok(modes[0].hours>=.5&&modes[0].hours<=1);
 assert.equal(repairs.length,1);assert.match(messages().at(-1),/rests \d\d min, then back to work/);
 const pause=w.guard.state.pauses['android:p'];assert.equal(pause.before.mode,'mixed');assert.deepEqual(pause.codes,['OPERATOR_REST']);
 f.at(pause.until+1000);await w.guard.resume(f.now());assert.equal(w.guard.state.pauses['android:p'],undefined);
});

test('an answer outside the allowed actions changes nothing but the old rule: the phone returns',async t=>{
 const {f,w,repairs,messages,modes}=operated(t,'{"action":"raise_daily_cap","why":"more reads"}');
 failPhone(f,'OBSERVER_DETACHED');f.at(f.now()+5*60000);await w.alerts(f.now());
 assert.equal(repairs.length,1);assert.deepEqual(modes,[]);assert.match(messages().at(-1),/by the fixed rule/);
 assert.equal(lines(f,'operator.jsonl')[0].by,'rule');
});

test('a failure that keeps coming back becomes one code request a week',async t=>{
 const {f,w,messages}=operated(t,'{"action":"reconnect","why":"It came back.","code_change":"The search step does not find the filter reset."}');
 for(let i=0;i<4;i++){
  f.store.submit(input({idempotency_key:'cr'+i+key,targets:[{post_id:'cr'+i}]}));f.store.finish(f.store.claim(),'succeeded');
  failPhone(f,'PHONE_PAGE_RESPONSE_UNOBSERVED');f.at(f.now()+5*60000);await w.alerts(f.now());f.at(f.now()+9*3600000);
 }
 const asked=lines(f,'code-requests.jsonl');assert.equal(asked.length,1);assert.equal(asked[0].times,3);assert.equal(asked[0].op,'post.detail');
 assert.equal(messages().filter(m=>m.includes('Our code to look at')).length,1);
});

test('a platform signal never reaches the operator',async t=>{
 const {f,w,repairs,asked}=operated(t,'{"action":"reconnect","why":"go on"}');
 failPhone(f,'VERIFICATION_REQUIRED');f.at(f.now()+10*60000);await w.alerts(f.now());
 assert.equal(asked().length,0);assert.equal(repairs.length,0);
});

test('an alert for a person carries the local model\'s reading of our own failure, once',async t=>{
 const {f,w,repairs,messages,asked}=operated(t,'{"action":"person","why":"3 stops in a row with no good read.","code_change":null}');
 for(let i=0;i<3;i++){f.store.db.prepare("UPDATE devices SET health='ready' WHERE id='android:p'").run();failPhone(f,'PHONE_FIRST_PAGE_UNOBSERVED');}
 f.at(f.now()+10*60000);await w.alerts(f.now());await w.alerts(f.now());
 assert.equal(repairs.length,0);assert.equal(asked().length,1);assert.equal(messages().length,1);
 assert.match(messages()[0],/person needed.*FAILED_IN_ROW_3.*\nQwen 3\.8: 3 stops in a row/s);
});

test('an App that ended three times in a day rests the phone until 05:00: no return, no model, one message',async t=>{
 const {f,w,repairs,messages,asked}=operated(t,'{"action":"reconnect","why":"go on"}');
 for(let i=0;i<3;i++){
  f.store.submit(input({idempotency_key:'ae'+i+key,targets:[{post_id:'ae'+i}]}));f.store.finish(f.store.claim(),'succeeded');
  failPhone(f,i%2?'OBSERVER_DETACHED':'APP_MAIN_PROCESS_MISMATCH');f.at(f.now()+10*60000);await w.alerts(f.now());await w.alerts(f.now());
 }
 assert.equal(repairs.length,2,'the third end is not repaired');assert.equal(asked().length,2);
 assert.equal(messages().filter(m=>m.includes('rests until 05:00')).length,1);
 assert.ok(!messages().some(m=>m.includes('person needed')));
 f.at(f.now()+DAY_MS);await w.alerts(f.now());assert.equal(repairs.length,3,'the next day it returns');
});

test('the shared local model is asked at most forty times an hour, and first in line unless the work can wait',async t=>{
 const f=setup(t);const w=new Watcher({runtime:f.runtime,env:f.env,now:f.now,fetchImpl:f.fetchImpl});
 for(let i=0;i<43;i++)await w.ask('s','u');
 const asked=()=>f.calls.filter(c=>c.url.includes('chat/completions'));
 assert.equal(asked().length,40);
 f.at(f.now()+61*60000);await w.ask('s','u',{lane:'batch'});
 assert.equal(asked().length,41);
 assert.deepEqual([asked()[0],asked().at(-1)].map(c=>c.lane),['interactive','batch']);
});

test('the watcher asks without reasoning unless LOCAL_LLM_REASONING sets it (a thinking model empties short budgets)',async t=>{
 const f=setup(t);const w=new Watcher({runtime:f.runtime,env:f.env,now:f.now,fetchImpl:f.fetchImpl});
 await w.ask('s','u');
 w.settings.LOCAL_LLM_REASONING='low';
 await w.ask('s','u');
 assert.deepEqual(f.calls.filter(c=>c.url.includes('chat/completions')).map(c=>c.body.reasoning_effort),['none','low']);
});

test('an unreachable local model is reported once after 10 minutes, and once when it is back (back-online routes to infra)',async t=>{
 const f=setup(t,{envExtra:{FEISHU_INFRA_CHAT_ID:'infra'}});let up=false;
 const fetchImpl=async(url,options={})=>{if(url.endsWith('/v1/models')){if(!up)throw new Error('ECONNREFUSED');return {ok:true,json:async()=>({})};}return f.fetchImpl(url,options);};
 const w=new Watcher({runtime:f.runtime,env:f.env,now:f.now,fetchImpl});
 const texts=()=>f.calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content||'{}').text||'');
 await w.modelHealth(f.now());f.at(f.now()+5*60000);await w.modelHealth(f.now());
 assert.equal(texts().length,0,'not before 10 minutes');
 f.at(f.now()+6*60000);await w.modelHealth(f.now());await w.modelHealth(f.now());
 assert.equal(texts().filter(x=>/offline/.test(x)).length,1);
 up=true;await w.modelHealth(f.now());await w.modelHealth(f.now());
 assert.equal(texts().filter(x=>/back online/.test(x)).length,1);
});

test('the alert about a lost local model that Feishu did not take is sent in a later cycle, and is in the journal once',async t=>{
 const f=setup(t);let chat=false;const sent=[];
 const fetchImpl=async(url,options={})=>{
  if(url.endsWith('/v1/models'))throw new Error('ECONNREFUSED');
  if(url.includes('/im/v1/messages')){if(!chat)throw new Error('ETIMEDOUT');sent.push(JSON.parse(JSON.parse(options.body).content).text);}
  return f.fetchImpl(url,options);};
 const w=new Watcher({runtime:f.runtime,env:f.env,now:f.now,fetchImpl});
 for(let i=0;i<4;i++){await w.modelHealth(f.now());f.at(f.now()+11*60000);}
 assert.deepEqual(sent,[]);
 chat=true;
 for(let i=0;i<3;i++){await w.modelHealth(f.now());f.at(f.now()+11*60000);}
 assert.equal(sent.filter(x=>/offline/.test(x)).length,1);
 assert.equal(fs.readFileSync(path.join(f.runtime,'watcher','journal.md'),'utf8').match(/Model offline/g).length,1);
});

test('a phone adb cannot see for 30 minutes asks a person once; a short drop does not',async t=>{
 const f=setup(t);
 f.store.db.prepare("UPDATE devices SET health='disconnected' WHERE id='android:p'").run();
 const w=new Watcher({runtime:f.runtime,env:f.env,until:f.now()+3600e3,now:f.now,fetchImpl:f.fetchImpl});
 const sent=()=>f.calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content).text);
 await w.cycle();f.at(f.now()+10*60e3);await w.cycle();
 assert.deepEqual(sent().filter(m=>/PHONE_DISCONNECTED/.test(m)),[],'a 10-minute drop is not alerted');
 f.at(f.now()+25*60e3);await w.cycle();f.at(f.now()+5*60e3);await w.cycle();
 const alerts=sent().filter(m=>/PHONE_DISCONNECTED/.test(m));
 assert.equal(alerts.length,1);assert.ok(!alerts[0].includes('<at user_id="all">'));assert.match(alerts[0],/File transfer/);
});

test('phones that vanish together are one message that names the hub; one that goes later has its own',async t=>{
 const f=setup(t);
 for(const id of ['android:q','android:r'])f.store.register({id,kind:'android',serial:id.slice(8)});
 const gone=id=>f.store.db.prepare("UPDATE devices SET health='disconnected' WHERE id=?").run(id);
 const w=new Watcher({runtime:f.runtime,env:f.env,until:f.now()+9*3600e3,now:f.now,fetchImpl:f.fetchImpl});
 const sent=()=>f.calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content).text).filter(m=>/PHONE_DISCONNECTED/.test(m));
 gone('android:p');gone('android:q');await w.cycle();
 f.at(f.now()+5*60e3);gone('android:r');await w.cycle();
 f.at(f.now()+31*60e3);await w.cycle();f.at(f.now()+5*60e3);await w.cycle();
 assert.equal(sent().length,2);
 const both=sent().find(m=>/USB hub/.test(m)),alone=sent().find(m=>!/USB hub/.test(m));
 assert.match(both,/android:p, android:q\n/);assert.match(alone,/android:r\n/);
 assert.deepEqual(Object.keys(w.state.alerts).filter(id=>w.state.alerts[id]==='PHONE_DISCONNECTED').sort(),['android:p','android:q','android:r']);
});

test('the watcher self-fixes exactly the phone failures the service can repair',()=>{
 const {SELF_FIX}=require('../tools/watcher/watcher.js'),{REPAIRABLE_UI_CODES}=require('../service/store.js');
 assert.deepEqual([...SELF_FIX].sort(),[...REPAIRABLE_UI_CODES].sort());
});

// 12-05: the model got raw JSON and had to name a trigger and a value every
// time. Now a reply outside the code's candidates is dropped for the code's pick.
test('a model answer outside the code-checked candidates is replaced by the code pick',async t=>{
 const f=setup(t,{reply:'{"screen":"x","cause":"rapid_swipes","why":"made up"}'});
 const w=new Watcher({runtime:f.runtime,env:f.env,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 f.store.submit(input());const claim=f.store.claim();f.store.fail(claim,{code:'VERIFICATION_REQUIRED',scope:'platform'});
 await w.cycle();
 const recorded=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','incidents.jsonl'),'utf8').trim());
 assert.deepEqual([recorded.analysis.by,recorded.analysis.cause],['code','unknown']);
 const sent=f.calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content).text).join('\n');
 assert.match(sent,/Meaning: XHS showed a verification/);assert.match(sent,/Facts \(code\):/);
 assert.match(sent,/Value to review: none/);assert.ok(!/rapid_swipes/.test(sent));
});

test('a fix draft that passed its checks is told once to infra and marked not live; others are only journaled',async t=>{
 const f=setup(t,{envExtra:{FEISHU_INFRA_CHAT_ID:'infra'}}),root=path.join(f.runtime,'fix-drafts');
 const put=(id,r)=>{fs.mkdirSync(path.join(root,id),{recursive:true});fs.writeFileSync(path.join(root,id,'report.json'),JSON.stringify({schema:'fix_draft_v1',model:'qwen3.8-flash',request:{failure:'FILTER_RESET_UNAVAILABLE',op:'search.posts',device:'android:c7dee0b3'},times:9,turns:30,seconds:400,...r}));};
 put('a',{status:'draft',cause:'the panel was read too early',change:'it is waited for',files:['adapters/xhs-phone/navigation.js','test/navigation.test.js']});
 put('b',{status:'gave_up',missing:'the screen'});fs.mkdirSync(path.join(root,'running'));
 const w=new Watcher({runtime:f.runtime,env:f.env,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 await w.cycle();await w.cycle();
 const sentMsgs=f.calls.filter(c=>c.url.includes('/im/v1/messages'));
 assert.equal(sentMsgs.length,1);assert.equal(sentMsgs[0].body.receive_id,'infra','fix draft routes to infra channel');
 const sent=sentMsgs.map(c=>JSON.parse(c.body.content).text);
 assert.match(sent[0],/^Fix draft by Qwen 3\.8, not live: FILTER_RESET_UNAVAILABLE during search\.posts on OPPO .*9 times[\s\S]*must review it before it is used/);
 assert.match(fs.readFileSync(path.join(f.runtime,'watcher','journal.md'),'utf8'),/Fix draft gave_up/);
});

// ---- why a repair did not bring the phone back (12-23: "HTTP_200") ----
function answering(f,...answers){
 const x=fixWatcher(f),asked=[];
 x.w.repairRetryMs=0;
 x.w.fetchImpl=async(url,options)=>{
  if(!url.includes('repair-connection'))return f.fetchImpl(url,options);
  asked.push(JSON.parse(options.body).device_id);
  const [status,body]=answers[Math.min(asked.length,answers.length)-1];
  if(body.health==='ready')f.store.db.prepare("UPDATE devices SET health='ready' WHERE id='android:p'").run();
  return {ok:status===200,status,json:async()=>body};
 };
 return {...x,asked,round:async(min=5)=>{f.at(f.now()+min*60000);await x.w.cycle();},person:()=>x.messages().filter(m=>m.includes('person needed'))};
}
test('a phone that is not free is asked again next round, without spending a fix or a person',async t=>{
 const f=setup(t),busy=[200,{health:'unavailable',code:'PHONE_INPUT_ACTIVE'}];
 const x=answering(f,busy,[409,{error:{code:'DEVICE_BUSY',scope:'request'}}],[200,{health:'ready'}]);
 failPhone(f,'OBSERVER_DETACHED');
 await x.round(6);await x.round();
 assert.deepEqual([x.asked.length,x.w.state.fixes['android:p'].n,x.person()],[2,0,[]]);
 await x.round();
 assert.equal(f.store.devices()[0].health,'ready');assert.deepEqual([x.w.state.fixes['android:p'].n,x.person()],[1,[]]);
});
test('after three such rounds it counts as a failed fix, told once with the service\'s own reason',async t=>{
 const f=setup(t),x=answering(f,[200,{health:'unavailable',code:'PHONE_INPUT_ACTIVE'}]);
 failPhone(f,'OBSERVER_DETACHED');
 await x.round(6);for(let i=0;i<5;i++)await x.round();
 assert.equal(x.asked.length,4);assert.equal(x.person().length,1,'the same failure is one message');
 assert.match(x.person()[0],/did not bring it back \(OBSERVER_DETACHED; the repair answered PHONE_INPUT_ACTIVE\)/);
 assert.match(x.person()[0],/\[SELF_FIX_FAILED:OBSERVER_DETACHED:PHONE_INPUT_ACTIVE\]/);
});
test('an error answer is read by its code, never printed as an object',async t=>{
 const f=setup(t),x=answering(f,[409,{error:{code:'ADB_AUTHORIZATION_REQUIRED',scope:'device'}}]);
 failPhone(f,'OBSERVER_DETACHED');await x.round(6);await x.round();
 assert.equal(x.asked.length,1);assert.equal(x.person().length,1);assert.match(x.person()[0],/ADB_AUTHORIZATION_REQUIRED/);
});
test('our own observer left on the phone is recycled by the fixed rule, then the repair is asked once more',async t=>{
 const f=setup(t),x=answering(f,[200,{health:'unavailable',code:'PHONE_OBSERVER_ACTIVE'}],[200,{health:'ready'}]),ran=[];
 x.w.playbook=async(tool,args,meta)=>{ran.push([tool,args.serial,meta.why,meta.by]);return {ok:true};};
 failPhone(f,'PHONE_FIRST_PAGE_UNOBSERVED');await x.round(6);
 assert.deepEqual(ran.filter(r=>r[0]==='phone.frida_recycle'),[['phone.frida_recycle','p','PHONE_OBSERVER_ACTIVE','rule']]);
 assert.equal(x.asked.length,2);assert.equal(f.store.devices()[0].health,'ready');
});
test('a locked phone is told at once, asked every round without the model or a fix, and is back after the unlock',async t=>{
 const f=setup(t,{envExtra:{FEISHU_INFRA_CHAT_ID:'infra'}}),locked=[200,{health:'unavailable',code:'PHONE_LOCKED'}],x=answering(f,locked,locked,locked,locked,[200,{health:'ready'}]);
 failPhone(f,'PHONE_LOCKED');
 await x.round(1);
 assert.equal(x.person().length,1);
 assert.match(x.person()[0],/its screen is locked, and only a person can open it\. Please unlock it on the phone itself.*\[PHONE_LOCKED\]/);
 for(let i=0;i<3;i++)await x.round();
 assert.deepEqual([x.asked.length,x.person().length,x.w.state.fixes['android:p']],[4,1,undefined]);
 assert.ok(!f.calls.some(c=>c.url.includes('chat/completions')));
 await x.round();
 assert.equal(f.store.devices()[0].health,'ready');assert.match(x.messages().at(-1),/is unlocked and back to work/);
 await x.round();
 assert.equal(x.asked.length,5);
});
test('a phone that the repair of another failure finds locked waits for the unlock in the same way',async t=>{
 const f=setup(t),locked=[200,{health:'unavailable',code:'PHONE_LOCKED'}],x=answering(f,locked,locked,[200,{health:'ready'}]);
 failPhone(f,'OBSERVER_LINK_LOST');
 await x.round(6);await x.round();
 assert.deepEqual([x.person().length,x.w.state.fixes['android:p'].n],[1,0]);assert.match(x.person()[0],/\[PHONE_LOCKED\]/);
 await x.round();
 assert.equal(f.store.devices()[0].health,'ready');
});
