'use strict';
// Fleet safety before going from 2 to 5 phones (2026-12-22): the poison-pill
// re-proposal, the follow cooldown, clipboard ports, phone registration and the
// gap floor. The other two (whose account is restricted; the orphaned
// frida-server) are in phone-social.test.js and phone-runtime.test.js.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../service/store');
const {Pacer,loadProfile}=require('../service/pacer');
const {WebActivity}=require('../service/web_activity');
const {start}=require('../service/main');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR;
const OPPO='android:c7dee0b3',REDMI='android:7e9c701e';
const TERRY='5dda98e30000000001002e4d',OTHER='6401ca4e000000002a008b3f';
const caps=[{platform:'xiaohongshu',operation:'post.detail'}];
function fixture(t,{fail=null,plan={}}={}){
 let now=Date.parse('2026-12-22T08:05:00+08:00');
 const store=new Store(':memory:',{now:()=>now});
 store.register({id:OPPO,kind:'android',serial:'c7dee0b3',capabilities:caps});
 store.register({id:REDMI,kind:'android',serial:'7e9c701e',capabilities:caps});
 const profile=loadProfile('human_v1');for(const k of ['usage','sleep','speed','probation'])delete profile.android[k];
 const pacer=new Pacer(store,profile,{now:()=>now,random:()=>.5}),calls=[],state={fail};
 const adapter=id=>({activity:async(route,body)=>{calls.push([id,route,body.user_id]);if(state.fail)throw Object.assign(Error(state.fail.code),state.fail);return {state:'followed'};}});
 const activity=new WebActivity(store,new Map([[OPPO,adapter(OPPO)],[REDMI,adapter(REDMI)]]),{pacer,random:()=>.5,phoneActivity:true,autoApproveFollow:true,
  plan:{devices:Object.fromEntries([OPPO,REDMI].map(id=>[id,{follow:{avg:5,min:5,max:5},dm:{avg:5,min:5,max:5},dm_crawl_cooldown_min:25}])),gap_min:[20,120],dm_after_days:[1,3],...plan}});
 t.after(async()=>{await activity.close();store.close();});
 const settle=()=>Promise.allSettled([...activity.running.values()].map(r=>r.task));
 const crawled=(id,at)=>{const key='r'+id+at;
  store.db.prepare('INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES (?,?,?,?,?,?,?,?,?)').run(key,'p',key,'h','{}','succeeded',at,at,at);
  store.db.prepare('INSERT INTO units(id,request_id,target,state) VALUES (?,?,?,?)').run('u'+key,key,'{}','succeeded');
  store.db.prepare('INSERT INTO attempts(id,unit_id,device_id,state,started,finished) VALUES (?,?,?,?,?,?)').run('a'+key,'u'+key,id,'succeeded',at-5000,at);};
 const events=type=>store.db.prepare('SELECT payload FROM events WHERE type=? ORDER BY seq').all(type).map(e=>JSON.parse(e.payload));
 return {store,pacer,activity,calls,state,settle,crawled,events,now:()=>now,advance:ms=>{now+=ms;}};
}
const device=(f,id)=>f.store.devices().find(d=>d.id===id);
const clearPhone=(f,id)=>{f.store.db.prepare("UPDATE devices SET faults='{}' WHERE id=?").run(id);f.store.db.prepare('UPDATE device_pacing SET brake_until=0 WHERE device_id=?').run(id);};

// ---- OPPO 12-22: #185 failed 08:05, #188 was approved 09:34 for the same creator -----
test('#185 -> #188: a muted creator costs the phone nothing and is not proposed to it again for 7 days',async t=>{
 const f=fixture(t,{fail:{code:'TARGET_ACCOUNT_RESTRICTED',scope:'item',detail:'该账号因违反相关社区规则，已被禁言'}});
 const a=f.activity.propose('follow',OPPO,{user_id:TERRY,nickname:'爱吃炸鸡的Terry波仔'});
 f.activity.tick();await f.settle();
 assert.equal(f.activity.get(a.id).result.code,'TARGET_ACCOUNT_RESTRICTED');
 assert.deepEqual(device(f,OPPO).faults,{});assert.notEqual(f.pacer.state(OPPO).state,'brake');
 assert.deepEqual([f.events('device.login_required').length,f.events('device.pacing_brake').length],[0,0]);
 f.advance(89*MIN);
 assert.throws(()=>f.activity.propose('follow',OPPO,{user_id:TERRY}),{code:'ACTIVITY_TARGET_QUARANTINED',status:409});
 assert.throws(()=>f.activity.propose('dm',OPPO,{user_id:TERRY,message:'你好'}),{code:'ACTIVITY_TARGET_QUARANTINED'});
 assert.equal(f.activity.propose('follow',OPPO,{user_id:OTHER}).state,'approved','other creators are unaffected');
 assert.equal(f.activity.propose('follow',REDMI,{user_id:TERRY}).state,'approved','only the (creator, device) pair waits');
 f.advance(7*DAY);
 f.store.db.prepare("UPDATE activities SET state='expired' WHERE device_id=?").run(REDMI);
 assert.equal(f.activity.propose('follow',OPPO,{user_id:TERRY}).state,'approved','over after 7 days');
});
test('a real restriction of our account: the phone takes no proposals, then still leaves that creator alone',async t=>{
 const f=fixture(t,{fail:{code:'XHS_ACCESS_RESTRICTED',scope:'platform'}});
 f.activity.propose('follow',OPPO,{user_id:TERRY});f.activity.tick();await f.settle();
 assert.equal(device(f,OPPO).faults.xiaohongshu,'XHS_ACCESS_RESTRICTED');assert.equal(f.pacer.state(OPPO).state,'brake');
 assert.throws(()=>f.activity.propose('follow',OPPO,{user_id:TERRY}),{code:'ACTIVITY_TARGET_QUARANTINED'});
 assert.throws(()=>f.activity.propose('follow',OPPO,{user_id:OTHER}),{code:'ACTIVITY_DEVICE_FAULTED',status:409});
 f.store.db.prepare("UPDATE devices SET faults='{}' WHERE id=?").run(OPPO);
 assert.throws(()=>f.activity.propose('follow',OPPO,{user_id:OTHER}),{code:'ACTIVITY_DEVICE_BRAKED'});
 f.store.db.prepare('UPDATE device_pacing SET brake_until=0 WHERE device_id=?').run(OPPO);
 f.store.db.prepare('UPDATE devices SET quarantined=1 WHERE id=?').run(OPPO);
 assert.throws(()=>f.activity.propose('follow',OPPO,{user_id:OTHER}),{code:'ACTIVITY_DEVICE_QUARANTINED'});
 f.store.db.prepare('UPDATE devices SET quarantined=0 WHERE id=?').run(OPPO);
 assert.equal(f.activity.propose('follow',OPPO,{user_id:OTHER}).state,'approved');
 assert.throws(()=>f.activity.propose('follow',OPPO,{user_id:TERRY}),{code:'ACTIVITY_TARGET_QUARANTINED'});
});
test('one creator never takes two accounts out, and never gets the opening message from two',async t=>{
 const f=fixture(t,{fail:{code:'XHS_ACCESS_RESTRICTED',scope:'platform'}});
 f.activity.propose('follow',OPPO,{user_id:TERRY});f.activity.tick();await f.settle();
 assert.throws(()=>f.activity.propose('follow',REDMI,{user_id:TERRY}),{code:'ACTIVITY_TARGET_QUARANTINED'});
 assert.equal(f.activity.propose('follow',REDMI,{user_id:OTHER}).state,'approved');
 clearPhone(f,OPPO);
 const dm=id=>f.activity.propose('dm',id,{user_id:OTHER,message:'你好'});
 const failed=code=>f.store.db.prepare("UPDATE activities SET state='failed',done_at=?,result=? WHERE kind='dm' AND state='proposed'").run(f.now(),JSON.stringify({code}));
 dm(OPPO);failed('USER_AMBIGUOUS');
 assert.equal(dm(REDMI).device_id,REDMI,'it was never sent: another account may');
 failed('DM_SEND_UNCONFIRMED');
 assert.throws(()=>dm(OPPO),{code:'DM_MAYBE_SENT',status:409});
 const again=dm(REDMI);assert.equal(again.state,'proposed','the phone that may have sent it looks in the chat first');
 assert.equal(dm(OPPO).id,again.id,'and while that waits there is one message, as before');
});
test('a row approved before this fix (#188) is never picked once the phone is back; the next creator is',async t=>{
 const f=fixture(t,{fail:{code:'XHS_ACCESS_RESTRICTED',scope:'platform'}});
 f.activity.propose('follow',OPPO,{user_id:TERRY});f.activity.tick();await f.settle();
 const insert=(id,kind,uid)=>f.store.db.prepare("INSERT INTO activities(id,kind,device_id,payload,state,created,decided,decided_by) VALUES (?,?,?,?,'approved',?,?,'auto')").run(id,kind,OPPO,JSON.stringify({user_id:uid,message:'你好'}),f.now(),f.now());
 insert(188,'follow',TERRY);insert(189,'follow',OTHER);
 clearPhone(f,OPPO);f.state.fail=null;f.advance(3*HOUR);
 const job=f.activity.due(OPPO,f.now(),{phone:true});assert.equal(job.kind,'follow');assert.equal(job.activity.id,189);
 f.store.db.prepare("DELETE FROM activities WHERE id=189").run();
 assert.equal(f.activity.due(OPPO,f.now(),{phone:true}),null);
 // Followed long ago, the opening DM due: held back by the same quarantine.
 insert(190,'dm',TERRY);
 f.store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created,done_at) VALUES ('follow',?,?,'done',?,?)").run(OPPO,JSON.stringify({user_id:TERRY}),f.now()-9*DAY,f.now()-9*DAY);
 assert.equal(f.activity.due(OPPO,f.now(),{phone:true}),null);
});
test('a person\'s reply still queues for a phone that is out and goes to a quarantined creator',t=>{
 const f=fixture(t);f.activity.saveThread(OPPO,{user_id:TERRY,nickname:'k',messages:[{dir:'in',text:'hi'}]});
 f.store.db.prepare("UPDATE devices SET faults='{\"xiaohongshu\":\"XHS_ACCESS_RESTRICTED\"}' WHERE id=?").run(OPPO);
 assert.equal(f.activity.reply(OPPO,TERRY,'好的').state,'approved');
 assert.equal(f.activity.eligible(device(f,OPPO)),false,'nothing is sent while it is out');
});
test('a fault of another platform on the same phone does not hold its XHS proposals',t=>{
 const f=fixture(t);f.store.db.prepare("UPDATE devices SET faults='{\"douyin\":\"LOGIN_REQUIRED\"}' WHERE id=?").run(OPPO);
 assert.equal(f.activity.propose('follow',OPPO,{user_id:OTHER}).state,'approved');
});
test('a follow waits dm_crawl_cooldown_min after a crawl (#185 ran 3m25s after 20 reads)',t=>{
 const f=fixture(t),a=f.activity.propose('follow',OPPO,{user_id:TERRY});
 for(let i=20;i>0;i--)f.crawled(OPPO,f.now()-i*30000);
 const last=f.now()-30000;f.advance(205000-30000);
 assert.equal(f.now()-last,205000);assert.equal(f.activity.due(OPPO,f.now(),{phone:true}),null);
 f.advance(25*MIN-205000-1);assert.equal(f.activity.due(OPPO,f.now(),{phone:true}),null);
 f.advance(1);assert.equal(f.activity.due(OPPO,f.now(),{phone:true}).activity.id,a.id);
});
test('approved work older than 72 h is reported once; dm and post expire only where a TTL is set',t=>{
 const f=fixture(t);f.store.setPresence(REDMI,false);   // unplugged: nothing runs, the check still does
 const add=(kind,payload,age)=>Number(f.store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created,decided,decided_by) VALUES (?,?,?,'approved',?,?,'x')").run(kind,REDMI,JSON.stringify(payload),f.now()-age,f.now()-age).lastInsertRowid);
 const dm=add('dm',{user_id:OTHER,message:'a'},73*HOUR),fresh=add('dm',{user_id:TERRY,message:'a'},71*HOUR);
 const planned=add('post',{title:'t',not_before:new Date(f.now()-HOUR).toISOString()},100*HOUR),post=add('post',{title:'t'},100*HOUR);
 f.activity.tick();
 assert.deepEqual(f.events('activity.stale_approved').map(e=>e.activity_id),[dm,post],'a post counts from its planned time');
 f.activity.staleCheckedAt=undefined;f.activity.tick();
 assert.equal(f.events('activity.stale_approved').length,2,'once each');
 assert.ok([dm,fresh,planned,post].every(id=>f.activity.get(id).state==='approved'),'no TTL by default');
 f.activity.plan.approved_ttl_hours={dm:72};f.activity.sweepStale();
 assert.equal(f.activity.get(dm).state,'expired');assert.equal(f.activity.get(dm).result.code,'APPROVAL_EXPIRED');
 assert.ok([fresh,planned,post].every(id=>f.activity.get(id).state==='approved'));
});

// ---- clipboard ports and registration ------------------------------------------------
test('new phones get clipboard ports 38620-38639; 38617/38618 stay, 38619 is never given out',t=>{
 const store=new Store();t.after(()=>store.close());
 const add=n=>{store.register({id:'android:P'+n,kind:'android',serial:'P'+n});return store.devices().find(d=>d.id==='android:P'+n).clipboard_port;};
 store.register({id:REDMI,kind:'android',serial:'7e9c701e'});store.register({id:OPPO,kind:'android',serial:'c7dee0b3'});
 store.db.prepare('UPDATE devices SET clipboard_port=38617 WHERE id=?').run(REDMI);store.db.prepare('UPDATE devices SET clipboard_port=38618 WHERE id=?').run(OPPO);
 assert.deepEqual([add(3),add(4),add(5)],[38620,38621,38622],'the third phone does not take 38619');
 store.register({id:REDMI,kind:'android',serial:'7e9c701e',capabilities:caps});store.register({id:OPPO,kind:'android',serial:'c7dee0b3',capabilities:caps});
 assert.deepEqual([REDMI,OPPO].map(id=>store.devices().find(d=>d.id===id).clipboard_port),[38617,38618]);
 for(let n=6;n<=22;n++)add(n);
 assert.throws(()=>add(23),{code:'CLIPBOARD_PORT_CAPACITY'});
});
test('device.registered is written only for a net change of capabilities',t=>{
 const store=new Store();t.after(()=>store.close());
 const count=()=>store.db.prepare("SELECT count(*) n FROM events WHERE type='device.registered'").get().n;
 const more=[...caps,{platform:'douyin',operation:'place.posts'}],reg=c=>store.register({id:OPPO,kind:'android',serial:'c7dee0b3',capabilities:c});
 reg(caps);assert.equal(count(),1);reg(caps);assert.equal(count(),1);reg(more);assert.equal(count(),2);
 store.coalesceRegistrations(()=>{reg(caps);reg(more);});assert.equal(count(),2,'two steps, same result');
 assert.deepEqual(store.devices()[0].capabilities,more);
 store.coalesceRegistrations(()=>{reg([]);reg(caps);});assert.equal(count(),3,'one event for one change');
 assert.throws(()=>store.coalesceRegistrations(()=>{reg(more);throw Error('x');}),/x/);
 assert.equal(count(),4);assert.equal(store.registrations,null);
});
test('restarting the service registers a multiplexed phone once, and hands the pacer to its consumer',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'fleet-safety-')),p=name=>path.join(root,name);
 fs.writeFileSync(p('token'),'synthetic-fleet-credential-not-real-1234567890');fs.writeFileSync(p('frida'),'x');
 fs.writeFileSync(p('adb'),`#!${process.execPath}\nif(process.argv[2]!=='devices')process.exit(2);process.stdout.write('List of devices attached\\nc7dee0b3 device model:test\\n');\n`,{mode:0o700});
 fs.writeFileSync(p('phones.json'),JSON.stringify({python:'python3',binary:p('frida'),sha256:'a'.repeat(64),devices:[{serial:'c7dee0b3',operations:['profile.get','post.detail'],ui_capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]}]}));
 const env={PATH:process.env.PATH,CRAWLER_RUNTIME_DIR:root,CRAWLER_SERVICE_TOKEN_FILE:p('token'),ADB_PATH:p('adb'),CRAWLER_DEVICE_GATEWAY_ENABLED:'true',CRAWLER_LEGACY_ANDROID_LOCK_DIR:p('locks'),
  CRAWLER_PHONE_ENABLED:'1',CRAWLER_PHONE_CONFIG_FILE:p('phones.json'),CRAWLER_PACING_PROFILE:'human_v1',CRAWLER_PHONE_WARMUP:'0',CRAWLER_WEB_ACTIVITY:'0',
  XHS_RAW_EVIDENCE_ROOT:p('evidence'),XHS_RAW_EVIDENCE_MOUNT:'',ENABLE_LLM_NETWORK:'0',ENABLE_TIKHUB_NETWORK:'0'};
 let service;t.after(async()=>{await service?.close().catch(()=>{});fs.rmSync(root,{recursive:true,force:true});});
 const seen=[];
 for(let boot=0;boot<3;boot++){
  service=await start({listen:false,env});
  const d=service.store.devices().find(x=>x.id===OPPO);
  assert.equal(d.capabilities.length,3,'two XHS operations and the UI one');assert.equal(d.clipboard_port,38620);
  assert.equal(service.scheduler.worker.adapters.get(OPPO).phoneMultiplex,true);
  assert.equal(service.store.pacer.deviceExcludes(OPPO,'search.posts'),true);
  seen.push(service.store.db.prepare("SELECT count(*) n FROM events WHERE type='device.registered' AND json_extract(payload,'$.device_id')=?").get(OPPO).n);
  await service.close();
 }
 assert.deepEqual(seen,[2,2,2],'found, then given its operations; nothing on a restart');
});

// ---- gap floor -------------------------------------------------------------------------
test('no phone item follows another in under 8 s, whatever the draw, rhythm plan, speed or priority',t=>{
 const f=fixture(t),profile=loadProfile('human_v1');delete profile.android.usage;delete profile.android.sleep;delete profile.android.probation;
 // The shortest everything: 5 s minimum gap, 0.85 rhythm multiplier.
 for(const r of [0,.25,.999]){
  const pacer=new Pacer(f.store,profile,{now:f.now,random:()=>r});pacer.effectiveGapMultiplier=()=>.85;
  for(const op of ['post.detail','post.comments',null]){
   pacer.started(REDMI,op);pacer.finished(REDMI,null,f.now(),op);
   const row=f.store.db.prepare('SELECT next_at FROM device_pacing WHERE device_id=?').get(REDMI);
   assert.ok(row.next_at-f.now()>=8000,`${op} at ${r}: ${row.next_at-f.now()} ms`);
   assert.equal(pacer.ready(REDMI,f.now()+7999),false);f.advance(HOUR);
  }
 }
});
