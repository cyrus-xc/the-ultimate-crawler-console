'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../service/store');
const {Watcher}=require('../tools/watcher/watcher');
const {Checkup,gather,parseDecision,parseUnits,unitFindings,foodFindings}=require('../tools/watcher/checkup');
const HOUR=3600000,OPPO='android:c7dee0b3';
const GOOD=[{id:'ultimate-crawler.service',enabled:true,active:'active',result:'success',ended:null}];

// answer(findings) gives the model's findings, or null for a model that says nothing usable.
function setup(t,{answer=f=>f.map(x=>({id:x.id,tell:false,why:'1 of many'})),units=()=>GOOD}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'checkup-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const runtime=path.join(dir,'runtime'),analysis=path.join(dir,'analysis');
 for(const d of [runtime,path.join(analysis,'runtime'),path.join(analysis,'core','llm')])fs.mkdirSync(d,{recursive:true});
 fs.writeFileSync(path.join(analysis,'runtime','llm-settings.json'),JSON.stringify({agent:'x'}));
 fs.writeFileSync(path.join(analysis,'core','llm','sources.json'),JSON.stringify({x:{provider:'local',model:'local',base_url:'http://127.0.0.1:18199'}}));
 fs.writeFileSync(path.join(analysis,'.env'),'FEISHU_APP_ID=app\nFEISHU_APP_SECRET=secret\nFEISHU_CHAT_ID=chat\n');
 let now=Date.UTC(2026,11,8,4,5),n=0;                 // 12:05 on hpc
 const store=new Store(path.join(runtime,'queue.db'),{now:()=>now});
 store.register({id:OPPO,kind:'android',serial:'c7dee0b3',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 store.db.exec('CREATE TABLE IF NOT EXISTS activities(id INTEGER PRIMARY KEY,kind TEXT,device_id TEXT,payload TEXT,state TEXT,note TEXT,created INTEGER,auto_at INTEGER,decided INTEGER,decided_by TEXT,done_at INTEGER,result TEXT)');
 const sent=[],asked=[];
 const fetchImpl=async(url,options)=>{
  const body=JSON.parse(options.body||'{}');let json={code:0};
  if(url.includes('tenant_access_token'))json={tenant_access_token:'t'};
  else if(url.includes('chat/completions')){const q=JSON.parse(body.messages[1].content);asked.push(q);const a=answer(q.findings);json={choices:[{message:{content:a?JSON.stringify({findings:a}):'I cannot say'}}]};}
  else if(url.includes('/im/v1/messages'))sent.push(JSON.parse(body.content).text);
  else if(url.endsWith('/v1/models'))json={served_model:'qwen3.8-flash'};
  return {ok:true,json:async()=>json};};
 const w=new Watcher({runtime,analysisRoot:analysis,until:now+1,now:()=>now,fetchImpl});w.state.model={up:true,served:'qwen3.8-flash'};
 w.checkup=new Checkup(w,{units:async()=>units()});
 const read=(code,scope='item')=>{store.submit({schema_version:'crawler.request.v1',idempotency_key:'k'+(++n),platform:'xiaohongshu',operation:'post.detail',effort:'full',targets:[{post_id:'n'+n}]});
  const claim=store.claim();assert.ok(claim,'the phone takes the read');now+=20000;if(code)store.fail(claim,{code,scope});else store.commit(claim,{done:true});};
 const act=a=>store.db.prepare('INSERT INTO activities(kind,device_id,payload,state,created,decided,done_at,result) VALUES (?,?,?,?,?,?,?,?)').run(a.kind,OPPO,JSON.stringify({nickname:a.who}),a.state,now-HOUR,a.decided===false?null:now-HOUR,now,a.code?JSON.stringify({code:a.code}):null);
 const records=()=>{try{return fs.readFileSync(path.join(runtime,'watcher','checkup.jsonl'),'utf8').trim().split('\n').map(JSON.parse);}catch{return [];}};
 return {w,store,sent,asked,read,act,records,analysis,runtime,now:()=>now,later:ms=>{now+=ms;},check:()=>w.checkup.cycle(now)};
}

test('nothing wrong: the check is recorded, no model call, no message, once per three hours',async t=>{
 const f=setup(t);
 await f.check();f.later(5*60000);await f.check();
 assert.equal(f.sent.length,0);assert.equal(f.asked.length,0);assert.equal(f.records().length,1);
 f.later(3*HOUR);await f.check();assert.equal(f.records().length,2);
});

test('the model keeps a small recovered failure for the daily summary and tells a lasting one',async t=>{
 const f=setup(t,{answer:list=>list.map(x=>({id:x.id,tell:x.in_14_days>=4,why:`${x.in_14_days} times in 14 days`,code_change:'the search filter reset step'}))});
 f.read('CAPTURE_TIMEOUT');f.read('CAPTURE_TIMEOUT');
 for(let i=0;i<4;i++)f.read('QUICK_FILTER_RESET_UNAVAILABLE');
 await f.check();
 assert.equal(f.sent.length,1);
 assert.match(f.sent[0],/^Crawler check by Qwen 3\.8, last 3 h\n- OPPO post\.detail failed with QUICK_FILTER_RESET_UNAVAILABLE 4 times/);
 assert.match(f.sent[0],/Qwen 3\.8: 4 times in 14 days/);assert.match(f.sent[0],/Our code to look at: the search filter reset step/);
 assert.ok(!f.sent[0].includes('CAPTURE_TIMEOUT'));
 assert.match(f.w.checkup.notes(0).join(),/CAPTURE_TIMEOUT 2 times/);
 const request=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','code-requests.jsonl'),'utf8').trim());
 assert.deepEqual([request.failure,request.op,request.times],['QUICK_FILTER_RESET_UNAVAILABLE','post.detail',4]);
 // Still failing three hours later: people were told, so nothing is repeated.
 f.later(3*HOUR);f.read('QUICK_FILTER_RESET_UNAVAILABLE');await f.check();assert.equal(f.sent.length,1);
});

test('what must be told is told even when the model says no, and its end is told too',async t=>{
 let down=true;
 const f=setup(t,{units:()=>[{...GOOD[0],active:down?'failed':'active'}]});
 f.act({kind:'post',who:'a title',state:'failed',code:'PUBLISH_UNCONFIRMED'});
 await f.check();
 assert.equal(f.sent.length,1);assert.match(f.sent[0],/the crawler itself is not running/);assert.match(f.sent[0],/a post on OPPO was sent, but the crawler could not see it afterwards: a title\. It may be online/);assert.ok(!/failed with PUBLISH/.test(f.sent[0]));
 f.later(3*HOUR);await f.check();assert.equal(f.sent.length,1,'told once while it lasts');
 down=false;f.later(3*HOUR);await f.check();
 assert.equal(f.sent.length,2);assert.match(f.sent[1],/Over: the crawler itself is not running/);
});

test('a busy model gets half an hour, then everything is told by the fixed rule',async t=>{
 const f=setup(t,{answer:()=>null});
 f.act({kind:'dm',who:'A',state:'failed',code:'DM_SEND_CONTROL_UNAVAILABLE'});
 await f.check();assert.equal(f.sent.length,0);assert.equal(f.records().length,0);
 f.later(31*60000);await f.check();
 assert.equal(f.sent.length,1);assert.match(f.sent[0],/by the fixed rule \(the local model gave no usable answer\)[\s\S]*1 dm\(s\) on OPPO failed/);
 assert.equal(f.records()[0].by,'rule');
});

test('the same follow failure is told once, later ones go into the daily summary; an unapproved one that expired is nobody\'s loss',async t=>{
 const f=setup(t,{answer:list=>list.map(x=>({id:x.id,tell:true,why:'approved work was lost'}))});
 f.act({kind:'follow',who:'A',state:'failed',code:'USER_AMBIGUOUS'});
 f.act({kind:'follow',who:'nobody decided',state:'expired',decided:false});
 await f.check();assert.equal(f.sent.length,1);assert.ok(!f.sent[0].includes('nobody decided'));
 f.later(3*HOUR);f.act({kind:'follow',who:'B',state:'failed',code:'USER_AMBIGUOUS'});await f.check();
 assert.equal(f.sent.length,1);assert.match(f.w.checkup.notes(0).join(),/failed with USER_AMBIGUOUS: B/);
 f.later(3*HOUR);f.act({kind:'follow',who:'C',state:'expired'});await f.check();
 assert.equal(f.sent.length,2);assert.match(f.sent[1],/1 approved follow\(s\) on OPPO were not sent in time and expired: C/);
});

test('a message Feishu refused is sent again, and a stopped watcher leaves no hole',async t=>{
 const f=setup(t,{answer:list=>list.map(x=>({id:x.id,tell:true,why:'lost'}))});
 await f.check();
 f.later(HOUR);f.act({kind:'dm',who:'A',state:'failed',code:'USER_AMBIGUOUS'});
 f.later(9*HOUR);                                             // the watcher was off for ten hours
 const feishu=f.w.feishu;f.w.feishu=async()=>false;await f.check();assert.equal(f.records().length,1);
 f.w.feishu=feishu;f.later(5*60000);await f.check();
 assert.equal(f.sent.length,1);assert.match(f.sent[0],/last 10\.1 h\n- 1 dm\(s\) on OPPO failed with USER_AMBIGUOUS: A/);
});

test('platform signals stay with their own alerts',t=>{
 const f=setup(t);
 for(let i=0;i<3;i++)f.store.db.prepare("UPDATE devices SET health='ready',quarantined=0,faults='{}'").run(),f.read('XHS_NOTE_IDS_ALTERED','item');
 assert.deepEqual(gather(f.w.db,{now:f.now(),from:f.now()-3*HOUR}).findings,[]);
});

test('an answer may not drop a finding, and code changes need a failure that came four times',()=>{
 const findings=[{what:'a',code:'X',count:3},{what:'b',code:'Y',count:4},{what:'c',must:true}];
 const d=parseDecision('```json\n{"findings":[{"id":1,"tell":false,"why":"w","code_change":"step"},{"id":3,"tell":false,"why":"z"}]}\n```',findings);
 assert.deepEqual(d,[{tell:false,why:'w',code_change:null},{tell:true,why:null,code_change:null},{tell:true,why:'z',code_change:null}]);
 assert.equal(parseDecision('{"findings":[{"id":2,"tell":true,"why":"w","code_change":"step"}]}',findings)[1].code_change,'step');
 for(const bad of [null,'','sure','{"findings":[]}','{"findings":[{"id":9,"tell":true}]}','{"findings":"all fine"}'])assert.equal(parseDecision(bad,findings),null);
});

test('systemd output and food results become findings only when something is wrong',()=>{
 const units=parseUnits('Id=ultimate-crawler.service\nActiveState=active\nUnitFileState=enabled\nResult=success\nExecMainExitTimestamp=\n\nId=food-creator-daily-pm.timer\nActiveState=inactive\nUnitFileState=enabled\nResult=success\n\nId=food-catalog-refresh.timer\nActiveState=inactive\nUnitFileState=disabled\nResult=success\n\nId=food-creator-daily@am.service\nActiveState=failed\nUnitFileState=static\nResult=timeout\nExecMainExitTimestamp=@1796703410\n');
 assert.equal(units.length,4);
 const at=1796703410000;
 assert.deepEqual(unitFindings(units,at-HOUR,at+HOUR).map(f=>[f.kind,f.must]),[['schedule_stopped',true],['job_failed',true]],'a schedule somebody disabled is not a problem');
 assert.deepEqual(unitFindings(units,at+HOUR,at+2*HOUR).map(f=>f.kind),['schedule_stopped'],'an old failure is not new again');
 const ok={name:'a',date:'d',session:'am',new_creators:66,profiles_read:50,stopped:null,search_error:null,ingest:'written',kept:31};
 assert.deepEqual(foodFindings([ok,{...ok,new_creators:40,profiles_read:40}]),[]);
 assert.match(foodFindings([{...ok,new_creators:29,profiles_read:17,stopped:'service_stop'}])[0].what,/read 17 of 29 profiles; stopped early \(service_stop\)/);
 assert.equal(foodFindings([{...ok,ingest:null}])[0].must,true,'creators that never reached ROCK-HOUSE are always told');
});
