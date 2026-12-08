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
 for(let i=0;i<3;i++){f.store.db.prepare("UPDATE devices SET health='ready' WHERE id='android:p'").run();failPhone(f,'PHONE_FIRST_PAGE_UNOBSERVED');}
 f.at(f.now()+10*60000);await w.cycle();
 assert.equal(repairs.length,0);assert.match(messages()[0],/FAILED_IN_ROW_3:PHONE_FIRST_PAGE_UNOBSERVED/);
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
 // Readers see who decided (this model's reply is unusable), and why it stopped.
 assert.equal(messages().filter(m=>m.includes('auto-fix by the fixed rule (the local model gave no usable answer)')).length,3);
 assert.ok(messages().at(-1).includes('used 3/3 times today'));
});

// ---- the local model runs the recovery (12-08) ----
function operated(t,reply){
 const f=setup(t,{reply}),modes=[],x=fixWatcher(f),inner=x.w.fetchImpl;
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

function campaignCheck(t){
 const f=setup(t);
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,now:f.now,fetchImpl:f.fetchImpl});
 const texts=()=>f.calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content||'{}').text||'');
 const dir=path.join(f.analysis,'runtime','campaign-posts');fs.mkdirSync(dir,{recursive:true});
 const write=(campaign={},extra={})=>fs.writeFileSync(path.join(dir,'invariant.json'),JSON.stringify({schema:'campaign_posts_v1',checked_at:new Date(f.now()).toISOString(),
  last_ok_at:new Date(f.now()).toISOString(),error:null,grace_hours:2,campaigns:[{campaign_id:'c1',name:'Miyaki',posts:[],missing:[],discovery:{problem:null},...campaign}],...extra}));
 return {f,w,texts,write,run:()=>w.campaignPosts(f.now())};
}
const creatorPost=(id,creator,extra={})=>({post_id:id,note_id:'note-'+id,creator,title:'会反复去吃的日料',url:'https://www.xiaohongshu.com/discovery/item/'+id,published_at:'2026-12-06T02:00:00.000Z',...extra});

test('a new campaign post is announced once, without a question; posts known at the first check are not',async t=>{
 const {f,w,texts,write,run}=campaignCheck(t);
 await run();assert.equal(texts().length,0,'no check yet: nothing to say');
 write({posts:[creatorPost('p0','old')]});await run();assert.equal(texts().length,0,'already on the screen');
 write({posts:[creatorPost('p0','old'),creatorPost('p1','ChiChi')]});await run();await run();
 assert.deepEqual(texts(),['New campaign post: ChiChi, who joined the Miyaki campaign, posted "会反复去吃的日料" (12-06 10:00).\nhttps://www.xiaohongshu.com/discovery/item/p1']);
 assert.ok(!/\?|approve|confirm|<at/i.test(texts()[0]));
 // A restarted watcher reads the saved state.
 w.save();const again=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,now:f.now,fetchImpl:f.fetchImpl});
 await again.campaignPosts(f.now());assert.equal(texts().length,1);
 write({posts:[creatorPost('p0','old'),creatorPost('p1','ChiChi'),creatorPost('p2','Flora'),creatorPost('p3','悠然乐语')]});await again.campaignPosts(f.now());
 assert.equal(texts().length,2);assert.match(texts()[1],/^New campaign posts: creators who joined the Miyaki campaign posted 2 notes\.\n- Flora: .*\n- 悠然乐语: /);
});

test('a short link opened later, or the note registered again, is not a second post',async t=>{
 const {texts,write,run}=campaignCheck(t);
 write();await run();
 write({posts:[creatorPost('p1','ChiChi',{note_id:null})]});await run();assert.equal(texts().length,1);
 write({posts:[creatorPost('p1','ChiChi')]});await run();
 write({posts:[creatorPost('p9','ChiChi',{note_id:'note-p1'})]});await run();assert.equal(texts().length,1);
});

test('a post Feishu did not take is announced by the next cycle',async t=>{
 const {w,texts,write,run}=campaignCheck(t);
 write();await run();write({posts:[creatorPost('p1','ChiChi')]});
 const send=w.feishu;w.feishu=async()=>false;await run();w.feishu=send;
 assert.equal(texts().length,0);await run();assert.equal(texts().length,1);
});

test('a found post missing from ROCK-HOUSE is reported once after the grace period, and once when none is left',async t=>{
 const {texts,write,run}=campaignCheck(t);
 const row=(id,overdue,reason='REGISTRATION_PENDING')=>({note_id:id,creator:'ChiChi',title:'日料',reason,overdue});
 write({missing:[row('n1',false)]});await run();assert.equal(texts().length,0);
 write({missing:[row('n1',true)]});await run();await run();
 assert.equal(texts().length,1);assert.match(texts()[0],/1 found post\(s\) still not registered after 2 h\n- Miyaki: ChiChi "日料" - accepted, but not written to ROCK-HOUSE yet \[REGISTRATION_PENDING\]/);
 write({missing:[row('n1',true),row('n2',true,'POI_CONFLICT')]});await run();
 assert.equal(texts().length,2);assert.match(texts()[1],/: 1 found post.*\n.*another store/);assert.ok(!/REGISTRATION_PENDING/.test(texts()[1]),'only the new one');
 write({missing:[row('n2',true,'POI_CONFLICT')]});await run();assert.equal(texts().length,2);
 write();await run();await run();assert.equal(texts().length,3);assert.match(texts()[2],/no found post is waiting/);
});

test('a campaign whose post search keeps failing is reported once, also while ROCK-HOUSE is down, and once when it works again',async t=>{
 const {f,texts,write,run}=campaignCheck(t);
 const discovery={problem:'DISCOVERY_FAILING',failures:2,code:'REFERENCE_IMAGES_REQUIRED',last_ok_at:'2026-11-23T21:16:00.000Z'};
 write({discovery},{last_ok_at:new Date(f.now()-30*60e3).toISOString(),error:'ROCKHOUSE_UNREACHABLE'});await run();await run();
 assert.equal(texts().length,1);assert.match(texts()[0],/Campaign post search stopped \(person needed\): Miyaki\. .*failed 2 times in a row \(REFERENCE_IMAGES_REQUIRED\); last success .*11-24 05:16/);
 write({discovery:{...discovery,failures:3}});await run();assert.equal(texts().length,1);
 write();await run();await run();assert.equal(texts().length,2);assert.match(texts()[1],/works again: Miyaki/);
});

test('a campaign post check that stops is reported once, and once when it completes again',async t=>{
 const {f,texts,write,run}=campaignCheck(t);
 write();await run();f.at(f.now()+59*60e3);await run();assert.equal(texts().length,0);
 f.at(f.now()+60e3);await run();await run();
 assert.equal(texts().length,1);assert.match(texts()[0],/Campaign post check has not completed since/);
 write({posts:[creatorPost('p1','ChiChi')]});await run();
 assert.equal(texts().length,3);assert.match(texts()[1],/completing again/);assert.match(texts()[2],/ChiChi/);
});

test('a fix draft that passed its checks is told once and marked not live; others are only journaled',async t=>{
 const f=setup(t),root=path.join(f.runtime,'fix-drafts');
 const put=(id,r)=>{fs.mkdirSync(path.join(root,id),{recursive:true});fs.writeFileSync(path.join(root,id,'report.json'),JSON.stringify({schema:'fix_draft_v1',model:'qwen3.8-flash',request:{failure:'FILTER_RESET_UNAVAILABLE',op:'search.posts',device:'android:c7dee0b3'},times:9,turns:30,seconds:400,...r}));};
 put('a',{status:'draft',cause:'the panel was read too early',change:'it is waited for',files:['adapters/xhs-phone/navigation.js','test/navigation.test.js']});
 put('b',{status:'gave_up',missing:'the screen'});fs.mkdirSync(path.join(root,'running'));
 const w=new Watcher({runtime:f.runtime,analysisRoot:f.analysis,until:f.now()+1,now:f.now,fetchImpl:f.fetchImpl});
 await w.cycle();await w.cycle();
 const sent=f.calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content).text);
 assert.equal(sent.length,1);assert.match(sent[0],/^Fix draft by Qwen 3\.8, not live: FILTER_RESET_UNAVAILABLE during search\.posts on OPPO .*9 times[\s\S]*must review it before it is used/);
 assert.match(fs.readFileSync(path.join(f.runtime,'watcher','journal.md'),'utf8'),/수정 초안 gave_up/);
});
