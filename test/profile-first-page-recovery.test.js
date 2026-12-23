'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Store}=require('../service/store');
const {ConnectionRecovery}=require('../service/connection_recovery');
const {createServer}=require('../service/server');
const {phoneStopped}=require('../service/phone_idle');

const phone='android:one';
const web='web:xhs:default';
const miss={code:'PHONE_FIRST_PAGE_UNOBSERVED',scope:'device'};

function setup(t,{withWeb=true,targets=['one'],operation='profile.posts',filename=':memory:'}={}){
 const store=new Store(filename);
 t.after(()=>{if(store.db.open)store.close();});
 const capabilities=[{platform:'xiaohongshu',operation}];
 store.register({id:phone,kind:'android',serial:'one',capabilities});
 if(withWeb)store.register({id:web,kind:'web',capabilities});
 const targetKey=operation==='profile.posts'?'user_id':'post_id';
 const request=store.submit({schema_version:'crawler.request.v1',idempotency_key:'profiles',platform:'xiaohongshu',
  operation,effort:'full',targets:targets.map(id=>({[targetKey]:id}))});
 const claim=store.claim();
 assert.equal(claim.device_id,phone);
 return {store,request,claim,device:()=>store.devices().find(d=>d.id===phone)};
}

test('a missed first page fails over for that profile while the phone serves other profiles',t=>{
 const {store,request,claim,device}=setup(t,{targets:['one','two']});
 const held=store.externalLease(web,'other-work');
 store.fail(claim,miss);
 assert.equal(device().health,'ready');
 const other=store.claim();
 assert.equal(other.device_id,phone);
 assert.equal(other.target.user_id,'two');
 store.commit(other,{done:true});
 assert.equal(store.claim(),null);
 store.releaseExternal(held);
 const fallback=store.claim();
 assert.equal(fallback.device_id,web);
 assert.equal(fallback.unit_id,claim.unit_id);
 store.commit(fallback,{done:true});
 assert.equal(store.request(request.id).state,'succeeded');
 assert.equal(store.events(request.id).filter(e=>e.type==='unit.failed')[0].payload.code,miss.code);
});

test('exhausting the allowed phones preserves the error and explicit retry can use them again',t=>{
 const {store,claim,request}=setup(t,{withWeb:false});
 store.register({id:'android:two',kind:'android',serial:'two',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.fail(claim,miss);
 const next=store.claim();
 assert.equal(next.device_id,'android:two');
 store.fail(next,miss);
 assert.equal(store.claim(),null);
 assert.equal(store.request(request.id).state,'failed');
 assert.equal(store.request(request.id).units[0].error.code,miss.code);
 store.transition(request.id,'retry');
 assert.equal(store.claim().device_id,phone);
});

test('other device errors and other operations retain their device health policy',t=>{
 for(const [operation,error] of [['profile.posts',{code:'ADB_COMMAND_TIMEOUT',scope:'device'}],['post.detail',miss]]){
  const {store,claim,device}=setup(t,{operation});
  store.fail(claim,error);
  assert.equal(device().health,'unavailable');
 }
 const {store,claim,device}=setup(t);
 store.quarantine(phone,'RUNTIME_CLEANUP_FAILED');
 store.fail(claim,miss);
 assert.equal(device().health,'unavailable');
 assert.equal(device().quarantined,1);
});

test('reopening the queue preserves the failed unit and device pair',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'profile-recovery-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const filename=path.join(dir,'queue.db'),f=setup(t,{filename});
 f.store.fail(f.claim,miss);
 f.store.close();
 const reopened=new Store(filename);
 try{
  assert.equal(reopened.devices().find(d=>d.id===phone).health,'ready');
  assert.equal(reopened.claim().device_id,web);
 }finally{reopened.close();}
});

function savedFailure({store,claim}){
 // Persist the exact device-scoped failure recorded by the previously running service.
 store.tx(()=>{
  store.finish(claim,'failed',miss);
  store.db.prepare("UPDATE units SET state='queued',error=? WHERE id=?").run(JSON.stringify(miss),claim.unit_id);
  store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(phone);
  store.event(claim.request_id,'unit.failed',{device_id:phone,unit_id:claim.unit_id,code:miss.code});
  store.settle(claim.request_id);
 });
}
function repairService(t,f,verifyStopped){
 const gateway={beforeCommand(){},drain:async()=>{},recoveryFaults:new Set()};
 const inventory={refresh:async()=>[{serial:'one',state:'device'}]};
 // verifyIdle throws on missing proof; the fixtures express proof as a boolean.
 const verifyIdle=async serial=>{if(await verifyStopped(serial)!==true)throw Object.assign(Error('PHONE_INPUT_ACTIVE'),{code:'PHONE_INPUT_ACTIVE'});};
 const service=new ConnectionRecovery(f.store,gateway,inventory,{verifyIdle});
 t.after(()=>service.close());
 return service;
}

test('manual repair restores a saved first-page failure after verifying the selected idle phone',async t=>{
 const f=setup(t);savedFailure(f);
 f.store.register({id:'android:other',kind:'android',serial:'other'});
 f.store.quarantine('android:other','ADB_COMMAND_TIMEOUT');
 let checked=0;
 const repair=repairService(t,f,async serial=>{
  checked++;assert.equal(serial,'one');assert.equal(f.device().owner,'local:connection-repair');return true;
 });
 assert.equal((await repair.repair(phone,{manual:false})).health,'unavailable');
 assert.equal(checked,0);
 const token='fixture-profile-recovery-credential';
 const server=createServer({store:f.store,connectionRecovery:repair,token});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const post=async(route,body)=>{
  const res=await fetch('http://127.0.0.1:'+server.address().port+route,{method:'POST',
   headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
  assert.ok(res.ok,route+' '+res.status);return res.json();
 };
 assert.deepEqual(await post('/v1/devices/repair-connection',{device_id:phone}),{connection_state:'device',health:'ready',capabilities:1});
 const {lease}=await post('/v1/device-leases',{device_id:phone,owner:'console:fixture'});
 await post('/v1/device-leases/release',{lease});
 assert.equal(checked,1);assert.equal(f.device().owner,null);
 assert.equal(f.store.claim().device_id,web);
 assert.equal(f.store.events(null).filter(e=>e.type==='device.recovered').length,1);
 assert.equal(f.store.devices().find(d=>d.serial==='other').quarantined,1);
});

test('manual repair preserves missing proof, platform faults, and newer incidents',async t=>{
 for(const condition of ['active input','probe error','platform fault','new quarantine','uncertain gateway','new recovery','new failure']){
  const f=setup(t);savedFailure(f);
  if(condition==='platform fault')f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run('{"xiaohongshu":"LOGIN_REQUIRED"}',phone);
  const repair=repairService(t,f,async()=>{
   if(condition==='probe error')throw Error('probe unavailable');
   if(condition==='active input')return false;
   if(condition==='new quarantine')f.store.quarantine(phone,'RUNTIME_CLEANUP_FAILED');
   if(condition==='uncertain gateway')repair.gateway.recoveryFaults.add(phone);
   if(condition==='new recovery')f.store.event(null,'device.recovered',{device_id:phone});
   if(condition==='new failure')f.store.event(f.request.id,'unit.failed',{device_id:phone,unit_id:f.claim.unit_id,code:'ADB_COMMAND_TIMEOUT'});
   return true;
  });
  // A quarantine raised during repair supersedes it (live recovery contract).
  if(condition==='new quarantine')await assert.rejects(repair.repair(phone),{code:'RECOVERY_SUPERSEDED'});
  else{
   // The caller hears why it stays out; a platform fault speaks for itself.
   const answer=await repair.repair(phone),code={'active input':'PHONE_INPUT_ACTIVE','probe error':'PHONE_IDLE_CHECK_FAILED','uncertain gateway':'DEVICE_BUSY','new recovery':'RECOVERY_SUPERSEDED','new failure':'RECOVERY_SUPERSEDED'}[condition];
   assert.deepEqual([answer.health,answer.code],['unavailable',code],condition);
   assert.equal(f.store.events(null).findLast(e=>e.type==='device.connection_verified').payload.code,code,condition);
  }
  assert.equal(f.device().owner,null);
  if(condition==='platform fault')assert.equal(f.device().faults.xiaohongshu,'LOGIN_REQUIRED');
  if(condition==='new quarantine')assert.equal(f.device().quarantined,1);
 }
});

// 12-05 18:06: an App that ended at attachment left OPPO unavailable until an
// operator repaired it; it sat out the evening. Such a phone is now repaired on
// its own, with the same incident check and idle proof, at 10, 20, 40 and 80
// minutes; after four tries it waits for an operator.
test('a phone a UI miss left unavailable is repaired on its own on a backoff, then waits for an operator',async t=>{
 const f=setup(t);savedFailure(f);
 const failedAt=f.store.events(f.request.id).find(e=>e.type==='unit.failed').created;
 let now=failedAt,idle=false,checks=0;f.store.now=()=>now;
 const repair=repairService(t,f,async()=>{checks++;return idle;});
 repair.inventory.snapshot=new Map([['one',{serial:'one',state:'device'}]]);
 const tick=async at=>{now=at;repair.uiChecked.clear();repair.tick();await repair.pending.get(phone);};
 const M=60000;
 await tick(failedAt+9*M);assert.equal(checks,0,'not before 10 minutes');
 await tick(failedAt+10*M);assert.equal(checks,1);assert.equal(f.device().health,'unavailable','no idle proof, still out');
 assert.equal(f.device().owner,null);
 await tick(failedAt+29*M);assert.equal(checks,1,'next after 20 more minutes');
 await tick(failedAt+30*M);assert.equal(checks,2);
 await tick(failedAt+70*M);assert.equal(checks,3);
 await tick(failedAt+150*M);assert.equal(checks,4);
 await tick(failedAt+600*M);assert.equal(checks,4,'four tries, then an operator');
 const started=f.store.events(null).filter(e=>e.type==='device.repair_started');
 assert.equal(started.length,4);assert.ok(started.every(e=>e.payload.auto==='ui_miss'&&e.payload.manual===false));
});

test('an automatic UI-miss repair restores a proven idle phone; other faults are left alone',async t=>{
 const f=setup(t);savedFailure(f);
 const failedAt=f.store.events(f.request.id).find(e=>e.type==='unit.failed').created;
 let now=failedAt+10*60000;f.store.now=()=>now;
 const repair=repairService(t,f,async()=>true);
 repair.inventory.snapshot=new Map([['one',{serial:'one',state:'device'}]]);
 repair.tick();await repair.pending.get(phone);
 assert.equal(f.device().health,'ready');
 assert.equal(f.store.events(null).filter(e=>e.type==='device.recovered').length,1);
 const g=setup(t);savedFailure(g);
 g.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run('{"xiaohongshu":"LOGIN_REQUIRED"}',phone);
 const gFailed=g.store.events(g.request.id).find(e=>e.type==='unit.failed').created;
 g.store.now=()=>gFailed+60*60000;
 let probed=0;const other=repairService(t,g,async()=>{probed++;return true;});
 other.inventory.snapshot=new Map([['one',{serial:'one',state:'device'}]]);
 other.tick();await other.pending.get(phone);
 assert.equal(probed,0,'a login fault is never repaired automatically');
 assert.equal(g.device().health,'unavailable');
});

test('automatic UI-miss restores stop at six a day',async t=>{
 const f=setup(t);savedFailure(f);
 const failedAt=f.store.events(f.request.id).find(e=>e.type==='unit.failed').created;
 let now=failedAt+10*60000;f.store.now=()=>now;
 for(let i=0;i<6;i++)f.store.event(null,'device.connection_verified',{device_id:phone,manual:false,healthy:true,auto:'ui_miss'});
 let probed=0;const repair=repairService(t,f,async()=>{probed++;return true;});
 repair.inventory.snapshot=new Map([['one',{serial:'one',state:'device'}]]);
 repair.tick();await repair.pending.get(phone);
 assert.equal(probed,0);assert.equal(f.device().health,'unavailable','an operator after six');
 now+=25*3600000;repair.uiChecked.clear();repair.tick();await repair.pending.get(phone);
 assert.equal(f.device().health,'ready','a new day');
});

test('a disappearing transport invalidates the idle probe before recovery',async t=>{
 const f=setup(t);savedFailure(f);
 const repair=repairService(t,f,async()=>{
  repair.inventory.refresh=async()=>[];return true;
 });
 await assert.rejects(repair.repair(phone),{code:'PHONE_RECONNECT_FAILED'});
 assert.equal(f.device().health,'unavailable');
 assert.equal(f.device().owner,null);
});

test('idle proof requires a live process listing and no input or forwarding for this serial',async()=>{
 for(const [processes,forwards,expected] of [
  ['NAME ARGS\ninit /system/bin/init','other tcp:10001 tcp:10001',true],
  ['NAME ARGS\n','',false],
  ['NAME ARGS\napp_process com.android.commands.input','',false],
  ['NAME ARGS\ninit /system/bin/init','one tcp:10001 tcp:10001',false],
 ]){
  const result=await phoneStopped('one',{run:async(_exe,args)=>{
   assert.deepEqual(args.slice(0,2),['-s','one']);
   return {stdout:args[2]==='get-state'?'device':args[2]==='shell'?processes:forwards};
  }});
  assert.equal(result,expected);
 }
});

test('manual repair also returns a phone whose App or observer ended, never one with other codes',async t=>{
 for(const [code,expected] of [['APP_MAIN_PROCESS_MISMATCH','ready'],['QUICK_FILTER_RESET_UNAVAILABLE','ready'],['FILTER_RESET_UNAVAILABLE','ready'],['SORT_OPTION_UNAVAILABLE','ready'],['UI_CONTROL_AMBIGUOUS','ready'],['SEARCH_CONTROL_UNAVAILABLE','ready'],['APP_NOT_READY','ready'],['OBSERVER_DETACHED','ready'],['CAPTURE_TIMEOUT','unavailable'],['APP_VERSION_MISMATCH','unavailable']]){
  const f=setup(t),error={code,scope:'device'};
  f.store.tx(()=>{
   f.store.finish(f.claim,'failed',error);
   f.store.db.prepare("UPDATE units SET state='queued',error=? WHERE id=?").run(JSON.stringify(error),f.claim.unit_id);
   f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(phone);
   f.store.event(f.claim.request_id,'unit.failed',{device_id:phone,unit_id:f.claim.unit_id,code});
   f.store.settle(f.claim.request_id);
  });
  const repair=repairService(t,f,async()=>true);
  assert.equal((await repair.repair(phone)).health,expected,code);
 }
});

// 12-06 17:46: the Redmi's food search committed three pages, then the fourth ran past the
// capture window (CAPTURE_TIMEOUT); the phone sat out because no repair took that code.
test('a capture timeout after committed pages is repaired; one before any page is not',async t=>{
 for(const [checkpoint,expected] of [[{seen_ids:['a']},'ready'],[null,'unavailable']]){
  const f=setup(t),error={code:'CAPTURE_TIMEOUT',scope:'device'};
  f.store.tx(()=>{
   f.store.finish(f.claim,'failed',error);
   f.store.db.prepare("UPDATE units SET state='queued',error=?,checkpoint=? WHERE id=?").run(JSON.stringify(error),checkpoint&&JSON.stringify(checkpoint),f.claim.unit_id);
   f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(phone);
   f.store.event(f.claim.request_id,'unit.failed',{device_id:phone,unit_id:f.claim.unit_id,code:error.code});
   f.store.settle(f.claim.request_id);
  });
  const repair=repairService(t,f,async()=>true);
  assert.equal((await repair.repair(phone)).health,expected,String(!!checkpoint));
 }
});

// 12-06 11:19: Redmi's Frida script had ended under it and the failure came back as
// CAPTURE_FAILED/InvalidOperationError, which no repair returned; it sat out.
test('a capture whose Frida script ended is repaired like a detached observer; other capture failures are not',async t=>{
 for(const [type,expected] of [['InvalidOperationError','ready'],['ProcessNotFoundError','unavailable'],[undefined,'unavailable']]){
  const f=setup(t),error={code:'CAPTURE_FAILED',scope:'device',diagnostics:{stage:'capture',exception_type:type}};
  f.store.tx(()=>{
   f.store.finish(f.claim,'failed',error);
   f.store.db.prepare("UPDATE units SET state='queued',error=? WHERE id=?").run(JSON.stringify(error),f.claim.unit_id);
   f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(phone);
   f.store.event(f.claim.request_id,'unit.failed',{device_id:phone,unit_id:f.claim.unit_id,code:'CAPTURE_FAILED'});
   f.store.settle(f.claim.request_id);
  });
  const repair=repairService(t,f,async()=>true);
  assert.equal((await repair.repair(phone)).health,expected,String(type));
  // The ended observer says nothing about the profile: the phone may read it again.
  if(expected==='ready')assert.equal(f.store.db.prepare('SELECT count(*) n FROM unit_device_exclusions WHERE device_id=?').get(phone).n,0);
 }
});

test('an attachment NotSupportedError is mapped to OBSERVER_ATTACH_FAILED and repaired; capture-stage NotSupportedError is not',async t=>{
 const {uiCode}=require('../service/store');
 for(const [stage,expectedCode,expectedHealth] of [['attachment','OBSERVER_ATTACH_FAILED','ready'],['capture','CAPTURE_FAILED','unavailable']]){
  const f=setup(t),error={code:'CAPTURE_FAILED',scope:'device',diagnostics:{stage,exception_type:'NotSupportedError'}};
  assert.equal(uiCode(error),expectedCode,stage);
  f.store.tx(()=>{
   f.store.finish(f.claim,'failed',error);
   f.store.db.prepare("UPDATE units SET state='queued',error=? WHERE id=?").run(JSON.stringify(error),f.claim.unit_id);
   f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(phone);
   f.store.event(f.claim.request_id,'unit.failed',{device_id:phone,unit_id:f.claim.unit_id,code:'CAPTURE_FAILED'});
   f.store.settle(f.claim.request_id);
  });
  const repair=repairService(t,f,async()=>true);
  assert.equal((await repair.repair(phone)).health,expectedHealth,stage);
 }
});

// 12-05 14:00: Redmi lost a search to APP_MAIN_PROCESS_MISMATCH, was repaired at
// 14:07 and stayed barred from it; the search failed unrun at 14:57.
test('a phone repaired after its App ended may retry that item once; a second loss bars it',async t=>{
 const f=setup(t,{withWeb:false}),ended={code:'APP_MAIN_PROCESS_MISMATCH',scope:'device'};
 f.store.fail(f.claim,ended);
 assert.equal(f.device().health,'unavailable');
 assert.equal((await repairService(t,f,async()=>true).repair(phone)).health,'ready');
 const again=f.store.claim();
 assert.equal(again?.unit_id,f.claim.unit_id);
 f.store.fail(again,ended);
 assert.equal((await repairService(t,f,async()=>true).repair(phone)).health,'ready');
 assert.equal(f.store.claim(),null);
 assert.equal(f.store.request(f.request.id).state,'failed');
});

test('the execution clock does not run while a requeued unit waits for a free device',t=>{
 let now=0;const store=new Store(':memory:',{now:()=>now,leaseMs:60*60*1000});t.after(()=>{if(store.db.open)store.close();});
 const capabilities=[{platform:'xiaohongshu',operation:'profile.posts'}];
 for(const serial of ['a','b'])store.register({id:`android:${serial}`,kind:'android',serial,capabilities});
 const request=store.submit({schema_version:'crawler.request.v1',idempotency_key:'clock',platform:'xiaohongshu',operation:'profile.posts',effort:'full',limits:{queue_timeout_seconds:10800},targets:[{user_id:'one'}]});
 const busy=store.externalLease('android:b','pacer-rest');
 const first=store.claim();assert.equal(first.device_id,'android:a');
 now=5000;store.fail(first,{code:'APP_MAIN_PROCESS_MISMATCH',scope:'device'});
 now=57*60*1000;store.releaseExternal(busy);
 const second=store.claim();
 assert.equal(second?.device_id,'android:b');
 assert.equal(now-store.db.prepare('SELECT started FROM units WHERE id=?').get(second.unit_id).started,5000);
 // Time on devices still adds up: 5 s + 600 s is past the 600 s limit.
 now+=600*1000;store.fail(second,{code:'APP_MAIN_PROCESS_MISMATCH',scope:'device'});
 store.db.prepare("UPDATE devices SET health='ready'").run();
 now+=60*1000;
 assert.equal(store.claim(),null);
 assert.equal(JSON.parse(store.db.prepare('SELECT error FROM units WHERE id=?').get(second.unit_id).error).code,'EXECUTION_DEADLINE');
 assert.equal(store.request(request.id).state,'failed');
});

// 12-07 11:11 and 11:21: the XHS App ended twice on the Redmi within ten minutes.
test('a phone whose App ended three times in a day rests until 05:00 the next morning',async t=>{
 const at=s=>Date.parse(s+'+08:00');
 for(const [ends,rests] of [[['2026-12-08T10:00','2026-12-08T11:00','2026-12-08T12:00'],true],[['2026-12-08T11:00','2026-12-08T12:00'],false],
  [['2026-12-08T03:00','2026-12-08T04:00','2026-12-08T12:00'],false]]){
  const f=setup(t),error={code:'OBSERVER_DETACHED',scope:'device'},last=at(ends.at(-1));
  f.store.tx(()=>{
   f.store.finish(f.claim,'failed',error);
   f.store.db.prepare("UPDATE units SET state='queued',error=? WHERE id=?").run(JSON.stringify(error),f.claim.unit_id);
   f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(phone);
   f.store.event(f.claim.request_id,'unit.failed',{device_id:phone,unit_id:f.claim.unit_id,code:error.code});
   f.store.settle(f.claim.request_id);
  });
  f.store.db.prepare('UPDATE events SET created=?').run(last);
  f.store.db.prepare('UPDATE attempts SET finished=?').run(last);
  let now=last+11*60000;f.store.now=()=>now;
  const repair=repairService(t,f,async()=>true),device=()=>f.store.devices().find(d=>d.id===phone);
  const real=f.store.appEnds.bind(f.store);assert.equal(real(phone,0),1);
  f.store.appEnds=(id,since)=>ends.filter(e=>at(e)>=since).length;
  assert.equal(!repair.uiMissDue(device()),rests,ends.join());
  if(!rests)continue;
  now+=60000;assert.equal(repair.uiMissDue(device()),null);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM events WHERE type='device.day_rest'").get().n,1,'announced once');
  now=at('2026-12-09T04:59');assert.equal(repair.uiMissDue(device()),null);
  now=at('2026-12-09T05:01');assert.ok(repair.uiMissDue(device()),'back the next morning');
 }
});

// The code a failure is handled under. Only the stage says whether the page had been touched.
test('attach failures, a lost link and an ended App each get their own handling',()=>{
 const {uiCode,REPAIRABLE_UI_CODES,APP_ENDED_CODES}=require('../service/failure_codes');
 for(const [error,expected,appEnded] of [
  [{code:'CAPTURE_FAILED',diagnostics:{stage:'attachment',exception_type:'ObserverStartTimeout'}},'OBSERVER_START_TIMEOUT',false],
  [{code:'CAPTURE_OBSERVER_TIMEOUT',diagnostics:{stage:'attachment'}},'OBSERVER_START_TIMEOUT',false],
  [{code:'CAPTURE_FAILED',diagnostics:{stage:'attachment',exception_type:'TransportError'}},'OBSERVER_ATTACH_FAILED',false],
  [{code:'CAPTURE_FAILED',diagnostics:{stage:'attachment',exception_type:'ServerNotRunningError'}},'OBSERVER_ATTACH_FAILED',false],
  [{code:'CAPTURE_FAILED',diagnostics:{stage:'capture',exception_type:'ObserverExited'}},'OBSERVER_LINK_LOST',false],
  [{code:'OBSERVER_DETACHED',diagnostics:{stage:'host',exception_type:'SessionDetached',reason:'process-terminated'}},'OBSERVER_DETACHED',true],
  [{code:'OBSERVER_DETACHED',diagnostics:{stage:'host',exception_type:'SessionDetached',reason:'connection-terminated'}},'OBSERVER_LINK_LOST',false],
  [{code:'OBSERVER_DETACHED',diagnostics:{stage:'host',exception_type:'SessionDetached',reason:'device-lost'}},'OBSERVER_LINK_LOST',false],
 ]){
  assert.equal(uiCode(error),expected,JSON.stringify(error));
  assert.deepEqual([REPAIRABLE_UI_CODES.has(expected),APP_ENDED_CODES.has(expected)],[true,appEnded],expected);
 }
 for(const error of [{code:'CAPTURE_FAILED',diagnostics:{stage:'capture',exception_type:'TransportError'}},{code:'CAPTURE_FAILED'},{code:'CAPTURE_OBSERVER_TIMEOUT',diagnostics:{stage:'capture'}},{code:'LOGIN_REQUIRED'}])
  assert.equal(uiCode(error),error.code);
});

// Both phones share a hub that blinks: 11-20 08:16, 11-26 16:31 and 12-15 18:38 KST, in the same second.
test('three lost links do not rest a phone for the day; three ended Apps still do',()=>{
 const {appEnds}=require('../service/failure_codes');
 const db=errors=>({prepare:()=>({all:()=>errors.map(e=>({error:e&&JSON.stringify(e)}))})});
 const detached=reason=>({code:'OBSERVER_DETACHED',diagnostics:{reason}});
 assert.equal(appEnds(db([detached('connection-terminated'),detached('device-lost'),detached('connection-terminated'),null]),phone,0),0);
 assert.equal(appEnds(db(Array(3).fill(detached('process-terminated'))),phone,0),3);
});

test('an attach that failed bars nothing: the repaired phone reads the item, and a second failure bars it',async t=>{
 const f=setup(t,{withWeb:false}),hung={code:'CAPTURE_FAILED',scope:'device',diagnostics:{stage:'attachment',exception_type:'ObserverStartTimeout'}};
 f.store.fail(f.claim,hung);
 assert.equal((await repairService(t,f,async()=>true).repair(phone)).health,'ready');
 const again=f.store.claim();assert.equal(again?.unit_id,f.claim.unit_id);
 f.store.fail(again,hung);
 assert.equal((await repairService(t,f,async()=>true).repair(phone)).health,'ready');
 assert.equal(f.store.claim(),null);
});
test('a phone behind its lock screen stays out of work until a person has unlocked it',async t=>{
 const f=setup(t);savedFailure(f);
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'locked-')),locked=path.join(dir,'locked'),adbPath=path.join(dir,'adb');
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.writeFileSync(locked,'');
 fs.writeFileSync(adbPath,`#!${process.execPath}
const a=process.argv.slice(4).join(' '),locked=require('node:fs').existsSync(${JSON.stringify(locked)});
console.log(a==='get-state'?'device':a==='shell dumpsys activity activities'?'  KeyguardController:\\n    mKeyguardShowing='+locked:a.includes('ps -A')?'NAME ARGS\\ninit /system/bin/init':'');`,{mode:0o755});
 const gateway={adbPath,beforeCommand(){},drain:async()=>{},recoveryFaults:new Set()};
 const repair=new ConnectionRecovery(f.store,gateway,{refresh:async()=>[{serial:'one',state:'device'}]});
 t.after(()=>repair.close());
 assert.deepEqual(await repair.repair(phone),{connection_state:'device',health:'unavailable',capabilities:1,code:'PHONE_LOCKED'});
 fs.rmSync(locked);
 assert.equal((await repair.repair(phone)).health,'ready');
});
