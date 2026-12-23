'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Store}=require('../service/store');
const {Pacer,loadProfile}=require('../service/pacer');
const {DeviceModes}=require('../service/device_modes');
const {WebActivity}=require('../service/web_activity');

const MIN=60000,HOUR=60*MIN;
const web='web:xhs:default',uid='5a8abefce8ac2b469601edea';
function fixture(t,{fail=null,detail=null,scope='platform'}={}){
 let now=Date.parse('2026-11-20T06:00:00Z');
 const store=new Store(':memory:',{now:()=>now});
 store.register({id:web,kind:'web',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.modes=new DeviceModes(store);
 const pacer=new Pacer(store,loadProfile('human_v1'),{now:()=>now,random:()=>.5});
 const calls=[];
 const adapter={activity:async(route,body)=>{calls.push([route,body]);if(fail)throw Object.assign(Error(fail),{code:fail,scope,...(detail?{detail}:{})});
  now+=5000;return route==='/follow'?{state:'followed'}:{scrolls:3,opened:1};}};
 const activity=new WebActivity(store,new Map([[web,adapter]]),{pacer,random:()=>.5,plan:{devices:{}}});
 t.after(async()=>{await activity.close();store.close();});
 const breakNow=()=>store.db.prepare('INSERT OR REPLACE INTO device_pacing(device_id,day,count,burst_left,next_at,break_until) VALUES (?,?,?,?,?,?)')
  .run(web,0,0,20,0,now+5*MIN);
 return {store,pacer,activity,calls,breakNow,advance:ms=>{now+=ms;},now:()=>now};
}
const settle=async a=>{await Promise.allSettled([...a.running.values()].map(r=>r.task));};

test('web browsing runs only inside a pacing break and stops at the daily budget',async t=>{
 const f=fixture(t);
 f.activity.tick();
 assert.equal(f.calls.length,0,'no break, no browsing');
 f.breakNow();f.activity.tick();await settle(f.activity);
 assert.equal(f.calls[0][0],'/browse');
 assert.ok(f.calls[0][1].seconds>=30&&f.calls[0][1].seconds<=240);
 assert.equal(f.store.devices()[0].owner,null,'lease released');
 f.store.db.prepare('UPDATE web_browse SET ms=?').run(90*MIN);
 f.breakNow();f.activity.tick();await settle(f.activity);
 assert.equal(f.calls.length,1,'budget used up');
});

test('follows auto-approve immediately by default (kill-switch restores notice window), are capped and never repeated; posts need approval',async t=>{
 const f=fixture(t);
 const a=f.activity.propose('follow',web,{user_id:uid,nickname:'x'});
 assert.equal(a.state,'approved');assert.equal(a.decided_by,'auto');assert.equal(a.auto_at,null);
 assert.equal(f.activity.propose('follow',web,{user_id:uid}).id,a.id,'no duplicate proposal');
 f.breakNow();f.activity.tick();await settle(f.activity);
 assert.equal(f.calls.at(-1)[0],'/follow','auto-approved follow runs immediately in break');
 assert.equal(f.activity.get(a.id).state,'done');
 const p=f.activity.propose('publish',web,{title:'t',content:'c',images:['/x/a.jpg']});
 assert.equal(p.state,'proposed','posts must stay proposed');
 f.advance(HOUR);f.breakNow();f.activity.tick();await settle(f.activity);
 assert.notEqual(f.calls.at(-1)[0],'/publish');
 f.activity.decide(p.id,true);
 assert.throws(()=>f.activity.decide(p.id,false),{code:'ACTIVITY_ALREADY_DECIDED'});
 f.breakNow();f.activity.tick();await settle(f.activity);
 assert.equal(f.calls.at(-1)[0],'/publish');
 // Kill-switch (autoApproveFollow: false) restores notice-window wait & manual rejection.
 f.activity.autoApproveFollow=false;
 const r=f.activity.propose('follow',web,{user_id:'5a8abefce8ac2b469601edeb'});
 assert.equal(r.state,'proposed');assert.ok(r.auto_at>f.now());
 f.activity.decide(r.id,false);f.advance(3*HOUR);f.breakNow();f.activity.tick();await settle(f.activity);
 assert.equal(f.activity.get(r.id).state,'rejected');
 assert.throws(()=>f.activity.propose('follow',web,{user_id:'bad'}),{code:'ACTIVITY_PAYLOAD_INVALID'});
});

test('an access signal brakes the web device and an account signal holds it',async t=>{
 const f=fixture(t,{fail:'CRAWLER_VERIFICATION_REQUIRED'});
 f.breakNow();f.activity.tick();await settle(f.activity);
 assert.equal(f.pacer.state(web).state,'brake');
 assert.equal(f.store.devices()[0].faults.xiaohongshu,'CRAWLER_VERIFICATION_REQUIRED');
 assert.equal(f.store.devices()[0].owner,null);
});

test('an off or crawl-only web device does no activity',async t=>{
 const f=fixture(t);
 f.store.modes.set(web,{mode:'crawl'});
 f.breakNow();f.activity.tick();await settle(f.activity);
 assert.equal(f.calls.length,0);
});

test('with no collection work the account still browses and follows now and then, but not in its sleep window',async t=>{
 const f=fixture(t);
 f.pacer.profile.web.sleep={...f.pacer.profile.web.sleep,[web]:['02:00','07:00']};
 f.activity.tick();await settle(f.activity);
 assert.equal(f.calls.length,0,'just became free: the queue may still have work');
 f.advance(3*MIN);f.activity.tick();await settle(f.activity);
 assert.equal(f.calls.length,1,'idle for minutes: one activity');
 f.advance(10*MIN);f.activity.tick();await settle(f.activity);
 assert.equal(f.calls.length,1,'not again within 30 minutes');
 const a=f.activity.propose('follow',web,{user_id:uid});assert.equal(a.state,'approved');
 f.advance(60*MIN);f.activity.tick();await settle(f.activity);
 assert.equal(f.calls.at(-1)[0],'/follow');
 // 05:00 local is inside the 03:00-07:30 (+-40 min) sleep window.
 f.advance(Date.parse('2026-11-21T05:00:00+08:00')-f.now());
 for(let i=0;i<3;i++){f.activity.tick();f.advance(40*MIN);}
 await settle(f.activity);
 assert.equal(f.calls.length,2,'asleep: nothing');
});

test('follows not run within two days expire, and the same creator can be proposed again later',async t=>{
 const f=fixture(t);
 const a=f.activity.propose('follow',web,{user_id:uid});
 f.store.modes.set(web,{mode:'off'});
 f.advance(49*HOUR);f.activity.due(web,f.now());
 assert.equal(f.activity.get(a.id).state,'expired');
 assert.notEqual(f.activity.propose('follow',web,{user_id:uid}).id,a.id);
});

test('after the daily cap the web account browses now and then, not continuously',async t=>{
 const f=fixture(t);
 f.store.db.prepare('INSERT OR REPLACE INTO device_pacing(device_id,day,count,burst_left,next_at,break_until) VALUES (?,?,?,?,?,?)')
  .run(web,Math.floor((f.now()+8*HOUR)/(24*HOUR))*24*HOUR-8*HOUR,f.pacer.settings(web).daily_cap,10,0,0);
 assert.equal(f.pacer.state(web).state,'daily_cap');
 f.activity.tick();await settle(f.activity);
 assert.equal(f.calls.length,1);
 f.advance(10*MIN);f.activity.tick();await settle(f.activity);
 assert.equal(f.calls.length,1,'not again within 30 minutes');
 f.advance(60*MIN);f.activity.tick();await settle(f.activity);
 assert.equal(f.calls.length,2);
});

test('a failed follow keeps the raw cause next to its code',async t=>{
 const f=fixture(t,{fail:'ACTIVITY_FAILED',detail:'navigation failed: net::ERR_ABORTED',scope:'item'});
 const a=f.activity.propose('follow',web,{user_id:uid});assert.equal(a.state,'approved');
 f.breakNow();f.activity.tick();await settle(f.activity);
 assert.deepEqual(f.activity.get(a.id).result,{code:'ACTIVITY_FAILED',detail:'navigation failed: net::ERR_ABORTED'});
});

test('a phone follow runs under the activity lease instead of finding its own device busy',async t=>{
 const {runPhoneActivity}=require('../adapters/xhs-phone/social');
 let now=Date.parse('2026-11-20T06:00:00Z');
 const store=new Store(':memory:',{now:()=>now,leaseMs:30000});
 const phone='android:fake';
 store.register({id:phone,kind:'android',serial:'fake',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.modes=new DeviceModes(store);
 const pacer=new Pacer(store,loadProfile('human_v1'),{now:()=>now,random:()=>.5});
 const drained=[];let seen=null;
 const gateway={drain:async lease=>{drained.push(lease.token);},retire:async()=>{},forgetReleased:()=>{}};
 const adapter={activity:(route,body,options)=>runPhoneActivity({store,gateway,deviceId:phone,
  transportFactory:({claim})=>{seen={owner:store.devices()[0].owner,lease:claim.lease};return {};},
  socialFactory:()=>({run:async(r,b)=>({state:'followed',notes_read:b.read_notes})})},route,body,options)};
 const activity=new WebActivity(store,new Map([[phone,adapter]]),{pacer,random:()=>.5,plan:{devices:{}},phoneActivity:true});
 t.after(async()=>{await activity.close();store.close();});
 const a=activity.propose('follow',phone,{user_id:uid,nickname:'x'});assert.equal(a.state,'approved');
 activity.run(store.devices()[0],{kind:'follow',activity:a},15*MIN);
 await settle(activity);
 const done=activity.get(a.id);
 assert.equal(done.state,'done',JSON.stringify(done.result));
 assert.deepEqual(done.result,{state:'followed',notes_read:3});
 assert.equal(seen.owner,'local:web-activity','the phone used the activity lease');
 assert.equal(drained.length,1,'phone commands drained before the lease is released');
 assert.equal(store.devices()[0].owner,null,'lease released');
});

test('a phone in use asks for itself back from browsing when approved work is due',t=>{
 let now=Date.parse('2026-11-20T06:00:00Z');
 const store=new Store(':memory:',{now:()=>now,leaseMs:30000});
 const phone='android:fake';
 store.register({id:phone,kind:'android',serial:'fake',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.modes=new DeviceModes(store);
 const profile=loadProfile('human_v1');profile.android.devices[phone]={};profile.android.sleep[phone]=['01:00','06:00'];
 const pacer=new Pacer(store,profile,{now:()=>now,random:()=>.5});
 const activity=new WebActivity(store,new Map([[phone,{activity:async()=>({})}]]),{pacer,random:()=>.5,plan:{devices:{}},phoneActivity:true});
 t.after(async()=>{await activity.close();store.close();});
 store.externalLease(phone,'local:phone-warmup');
 assert.equal(activity.phoneWants(phone),false,'nothing approved');
 activity.propose('topics',phone,{seeds:['上海美食'],image:'/tmp/x.jpg'});
 assert.equal(activity.phoneWants(phone),false,'cached for 30 s');
 now+=31000;
 assert.equal(activity.phoneWants(phone),true,'a topic read is due even while warm-up holds the phone');
 assert.equal(activity.idleAt.has(phone),false,'picked up on the next tick');
});

test('a post draft with an ISO not_before goes at that time, not never',t=>{
 let now=Date.parse('2026-11-20T12:00:00Z');
 const store=new Store(':memory:',{now:()=>now,leaseMs:30000});
 const phone='android:fake';
 store.register({id:phone,kind:'android',serial:'fake',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.modes=new DeviceModes(store);
 const pacer=new Pacer(store,loadProfile('human_v1'),{now:()=>now,random:()=>.5});
 const activity=new WebActivity(store,new Map([[phone,{activity:async()=>({})}]]),{pacer,random:()=>.5,plan:{devices:{}},phoneActivity:true});
 t.after(async()=>{await activity.close();store.close();});
 const payload=n=>({title:'t',content:'c',tags:[],images:['/tmp/x.jpg'],not_before:n});
 const ins=n=>store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created) VALUES('post',?,?,'approved',?)").run(phone,JSON.stringify(payload(n)),now).lastInsertRowid;
 const bad=ins('not a time'),later=ins('2026-11-20T21:00:46+08:00');
 assert.equal(activity.due(phone,now,{phone:true})?.kind==='post',false,'13:00 local: neither is due; an unreadable time never is');
 now=Date.parse('2026-11-20T13:01:00Z');
 const job=activity.due(phone,now,{phone:true});
 assert.equal(job?.kind,'post');assert.equal(job.activity.id,later);assert.notEqual(job.activity.id,bad);
});

test('a dry-run post reaches the phone as a dry run, goes without the days between posts and does not count as a post',async t=>{
 let now=Date.parse('2026-11-20T13:01:00Z');
 const store=new Store(':memory:',{now:()=>now,leaseMs:30000});
 const phone='android:fake';
 store.register({id:phone,kind:'android',serial:'fake',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.register({id:web,kind:'web',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.modes=new DeviceModes(store);
 const pacer=new Pacer(store,loadProfile('human_v1'),{now:()=>now,random:()=>.5});
 const calls=[];
 const adapter={activity:async(route,body)=>{calls.push([route,body]);return {state:body.dry_run?'ready':'published'};}};
 const activity=new WebActivity(store,new Map([[phone,adapter],[web,adapter]]),{pacer,random:()=>.5,plan:{devices:{}},phoneActivity:true});
 t.after(async()=>{await activity.close();store.close();});
 const post={title:'t',content:'c',tags:[],images:['/tmp/x.jpg']};
 // Refused where it could not be honoured: anything but a post.
 assert.throws(()=>activity.propose('follow',phone,{user_id:'5'.repeat(24),dry_run:true}),{code:'ACTIVITY_DRY_RUN_UNSUPPORTED'});
 assert.throws(()=>activity.propose('post',phone,{...post,dry_run:'yes'}),{code:'ACTIVITY_PAYLOAD_INVALID'});
 // A real post was just published: the next real one waits days, a dry run does not.
 store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created,done_at) VALUES('post',?,?,'done',?,?)").run(phone,JSON.stringify(post),now,now-HOUR);
 const real=store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created) VALUES('post',?,?,'approved',?)").run(phone,JSON.stringify(post),now).lastInsertRowid;
 const dry=store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created) VALUES('post',?,?,'approved',?)").run(phone,JSON.stringify({...post,dry_run:true}),now).lastInsertRowid;
 const job=activity.due(phone,now,{phone:true});
 assert.equal(job?.activity?.id,Number(dry));
 activity.run(store.devices().find(d=>d.id===phone),job,15*MIN);await settle(activity);
 assert.equal(calls.length,1);assert.equal(calls[0][0],'/publish');
 assert.equal(calls[0][1].dry_run,true,'the dry run reaches the phone');
 assert.equal(activity.get(dry).state,'done');
 // The finished dry run neither counts nor lets the real post jump the gap.
 assert.equal(activity.due(phone,now+MIN,{phone:true})?.activity?.id===Number(real),false);
 now+=8*24*HOUR;
 assert.equal(activity.due(phone,now,{phone:true})?.activity?.id,Number(real));
});

// P112 (12-08) was up although our look at it failed; counted as no post, the next
// one could have gone out the day after.
test('a post that was sent but not seen afterwards spaces the next one like a post; one that never went out does not',t=>{
 const now=Date.parse('2026-11-20T13:01:00Z'),DAY=24*HOUR,phone='android:fake',post=JSON.stringify({title:'t',content:'c',tags:[],images:['/tmp/x.jpg']});
 const next=code=>{
  const store=new Store(':memory:',{now:()=>now,leaseMs:30000});t.after(()=>store.close());
  store.register({id:phone,kind:'android',serial:'fake',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
  store.modes=new DeviceModes(store);
  const pacer=new Pacer(store,loadProfile('human_v1'),{now:()=>now,random:()=>.5});
  const activity=new WebActivity(store,new Map([[phone,{activity:async()=>({})}]]),{pacer,random:()=>.5,plan:{devices:{}},phoneActivity:true});
  store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created,done_at,result) VALUES('post',?,?,'failed',?,?,?)").run(phone,post,now-2*DAY,now-2*DAY,JSON.stringify({code}));
  const id=store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created) VALUES('post',?,?,'approved',?)").run(phone,post,now).lastInsertRowid;
  const at=time=>activity.due(phone,time,{phone:true})?.activity?.id===Number(id);
  return [at(now),at(now+6*DAY)];
 };
 assert.deepEqual(next('PUBLISH_UNCONFIRMED'),[false,true],'two days after it: not yet; eight days after it: yes');
 assert.deepEqual(next('PUBLISH_NOT_SENT'),[true,true]);
});

test('a web post can rehearse; a session that does not answer "dry run, not published" fails it loudly',async t=>{
 let now=Date.parse('2026-11-20T13:01:00Z');
 const store=new Store(':memory:',{now:()=>now,leaseMs:30000});
 store.register({id:web,kind:'web',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.modes=new DeviceModes(store);
 const pacer=new Pacer(store,loadProfile('human_v1'),{now:()=>now,random:()=>.5});
 const calls=[];let answer={published:false,dry_run:true};
 const adapter={activity:async(route,body)=>{calls.push([route,body]);return answer;}};
 const activity=new WebActivity(store,new Map([[web,adapter]]),{pacer,random:()=>.5,plan:{devices:{}}});
 t.after(async()=>{await activity.close();store.close();});
 const post={title:'t',content:'c',tags:[],images:['/tmp/x.jpg'],dry_run:true};
 const first=activity.propose('post',web,post).id;activity.decide(first,true,'test');
 activity.run(store.devices()[0],{kind:'post',activity:activity.get(first)},15*MIN);await settle(activity);
 assert.deepEqual(calls[0],['/publish',{title:'t',content:'c',tags:[],images:['/tmp/x.jpg'],visibility:'',dry_run:true}],'the web session gets the dry run and no phone-only confirmation');
 assert.equal(activity.get(first).state,'done');
 // An answer that does not say "rehearsed" may have been a real post.
 answer={published:true};
 const second=activity.propose('post',web,{...post,title:'t2'}).id;activity.decide(second,true,'test');
 activity.run(store.devices()[0],{kind:'post',activity:activity.get(second)},15*MIN);await settle(activity);
 assert.equal(activity.get(second).state,'failed');
 assert.equal(activity.get(second).result.code,'PUBLISH_DRY_RUN_IGNORED');
});

test('a phone follow carries the follower count; the DM after it carries the 小红书号 the follow saw',async t=>{
 let now=Date.parse('2026-11-20T13:01:00Z');
 const store=new Store(':memory:',{now:()=>now,leaseMs:30000});
 const phone='android:fake';
 store.register({id:phone,kind:'android',serial:'fake',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.modes=new DeviceModes(store);
 const pacer=new Pacer(store,loadProfile('human_v1'),{now:()=>now,random:()=>.5});
 const calls=[];
 const adapter={activity:async(route,body)=>{calls.push([route,body]);return route==='/follow'?{state:'followed',notes_read:0,red_id:'5567975693'}:{state:'sent'};}};
 const activity=new WebActivity(store,new Map([[phone,adapter]]),{pacer,random:()=>.5,plan:{devices:{}},phoneActivity:true});
 t.after(async()=>{await activity.close();store.close();});
 const uid='b'.repeat(24);
 const f=store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created) VALUES('follow',?,?,'approved',?)").run(phone,JSON.stringify({user_id:uid,nickname:'n',followers:409769}),now).lastInsertRowid;
 activity.run(store.devices()[0],{kind:'follow',activity:activity.get(f)},15*MIN);await settle(activity);
 assert.deepEqual(calls[0],['/follow',{user_id:uid,nickname:'n',read_notes:3,followers:409769}]);
 const d=store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created) VALUES('dm',?,?,'approved',?)").run(phone,JSON.stringify({user_id:uid,nickname:'n',message:'你好'}),now).lastInsertRowid;
 activity.run(store.devices()[0],{kind:'dm',activity:activity.get(d)},15*MIN);await settle(activity);
 assert.deepEqual(calls[1],['/dm',{user_id:uid,nickname:'n',message:'你好',red_id:'5567975693'}]);
});

test('a browse that never returns is abandoned: the session restarts and the device is free again',async t=>{
 let now=Date.parse('2026-11-20T06:00:00Z');
 const store=new Store(':memory:',{now:()=>now});
 store.register({id:web,kind:'web',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.modes=new DeviceModes(store);
 const pacer=new Pacer(store,loadProfile('human_v1'),{now:()=>now,random:()=>.5});
 let closed=0;
 const adapter={activity:()=>new Promise(()=>{}),close:async()=>{closed++;}};
 const activity=new WebActivity(store,new Map([[web,adapter]]),{pacer,random:()=>.5,plan:{devices:{}},stallMs:{browse:30,other:30}});
 t.after(async()=>{await activity.close();store.close();});
 store.db.prepare('INSERT OR REPLACE INTO device_pacing(device_id,day,count,burst_left,next_at,break_until) VALUES (?,?,?,?,?,?)').run(web,0,0,20,0,now+5*MIN);
 activity.tick();
 assert.equal(store.devices()[0].owner,'local:web-activity','browsing holds the device');
 await settle(activity);
 assert.equal(store.devices()[0].owner,null,'lease released after the stall limit');
 assert.equal(closed,1,'the hung web session is restarted');
 const ev=store.db.prepare("SELECT payload FROM events WHERE type='activity.failed'").get();
 assert.equal(JSON.parse(ev.payload).code,'ACTIVITY_STALLED');
 assert.equal(store.db.prepare('SELECT brake_until FROM device_pacing WHERE device_id=?').get(web).brake_until,0,'a stall is not a platform signal');
});
test('an approved follow that meets the lock screen keeps waiting, and the phone is asked again in half an hour',async t=>{
 const now=Date.parse('2026-11-20T06:00:00Z'),phone='android:fake',store=new Store(':memory:',{now:()=>now});
 store.register({id:phone,kind:'android',serial:'fake',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.modes=new DeviceModes(store);
 const pacer=new Pacer(store,loadProfile('human_v1'),{now:()=>now,random:()=>.5});
 let code='PHONE_LOCKED';
 const adapter={activity:async()=>{throw Object.assign(Error(code),{code,scope:'device'});}};
 const activity=new WebActivity(store,new Map([[phone,adapter]]),{pacer,random:()=>.5,plan:{devices:{}},phoneActivity:true});
 t.after(async()=>{await activity.close();store.close();});
 const a=activity.propose('follow',phone,{user_id:uid,nickname:'x'}),run=async()=>{activity.run(store.devices()[0],{kind:'follow',activity:activity.get(a.id)},15*MIN);await settle(activity);return activity.get(a.id).state;};
 assert.equal(await run(),'approved');
 assert.equal(activity.idleAt.get(phone),now+30*MIN);
 code='FOLLOW_UNCONFIRMED';
 assert.equal(await run(),'failed');
});
