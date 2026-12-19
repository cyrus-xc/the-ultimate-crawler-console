'use strict';
// Follow / DM / post / inbox scheduling across the web account and phones.
const test=require('node:test');
const assert=require('node:assert/strict');
const {Store}=require('../service/store');
const {Pacer,loadProfile,localDay}=require('../service/pacer');
const {DeviceModes}=require('../service/device_modes');
const {WebActivity}=require('../service/web_activity');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR;
const web='web:xhs:default',phone='android:c7dee0b3';
const uid=n=>String(n).padStart(24,'a').slice(-24).replace(/[^a-f0-9]/g,'b');
const PLAN={devices:{[web]:{follow:{avg:5,min:2,max:8},active:[['12:00','13:30'],['19:00','24:00']]},
 [phone]:{follow:{avg:3,min:0,max:5},dm:{avg:3,min:0,max:5},active:[['08:00','09:30'],['12:00','13:30'],['20:00','23:30']]}},
 gap_min:[20,120],dm_after_days:[1,3],post_every_days:[3,7],inbox_every_min:[40,120]};
function fixture(t,{replies=[],phoneActivity=true,plan=PLAN}={}){
 // 20:30 local: inside both accounts' active hours.
 let now=localDay(Date.UTC(2026,10,20,6))+20.5*HOUR;
 const store=new Store(':memory:',{now:()=>now});
 store.register({id:web,kind:'web',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.register({id:phone,kind:'android',serial:'c7dee0b3',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 store.modes=new DeviceModes(store);
 const profile=loadProfile('human_v1');delete profile.android.usage;delete profile.android.speed;delete profile.web.speed;
 const pacer=new Pacer(store,profile,{now:()=>now,random:()=>.5});
 const calls=[];
 const adapter=id=>({activity:async(route,body)=>{calls.push([id,route,body]);now+=5000;
  if(route==='/inbox')return {threads:replies.map(r=>({nickname:r.nickname,unread:true,last_text:r.text}))};
  if(route==='/thread'){const r=replies.find(x=>x.nickname===body.nickname);return {messages:[{dir:'out',text:'hi'},{dir:'in',text:r.text}]};}
  return route==='/browse'?{scrolls:1,opened:0}:{state:'ok'};}});
 const activity=new WebActivity(store,new Map([[web,adapter(web)],[phone,adapter(phone)]]),{pacer,random:()=>.5,phoneActivity,plan});
 t.after(async()=>{await activity.close();store.close();});
 return {store,pacer,activity,calls,advance:ms=>{now+=ms;},now:()=>now,set:v=>{now=v;}};
}
const settle=async a=>{await Promise.allSettled([...a.running.values()].map(r=>r.task));};

test('daily follow targets are averages that change from day to day',t=>{
 const f=fixture(t),webDays=[],phoneDays=[];
 for(let d=0;d<200;d++){const day=localDay(f.now())+d*DAY;webDays.push(f.activity.target(web,'follow',day));phoneDays.push(f.activity.target(phone,'follow',day));}
 const avg=a=>a.reduce((x,y)=>x+y,0)/a.length;
 assert.ok(webDays.every(n=>n>=2&&n<=8)&&phoneDays.every(n=>n>=0&&n<=5));
 assert.ok(Math.abs(avg(webDays)-5)<.6,'web average '+avg(webDays));
 assert.ok(Math.abs(avg(phoneDays)-3)<.7,'phone average '+avg(phoneDays));
 assert.ok(new Set(webDays).size>=4&&new Set(phoneDays).size>=4,'not the same number every day');
});

test('a phone follows inside its usage time, never two in a row without a 20-120 min gap',async t=>{
 const f=fixture(t);
 for(let i=0;i<3;i++){const a=f.activity.propose('follow',phone,{user_id:uid(i),nickname:'k'+i});assert.equal(a.state,'approved');}
 f.activity.tick();await settle(f.activity);
 const follows=()=>f.calls.filter(c=>c[1]==='/follow');
 if(f.activity.target(phone,'follow',localDay(f.now()))===0)return;
 assert.equal(follows().length,1);
 assert.equal(follows()[0][2].read_notes,3,'the phone reads notes before following');
 f.advance(10*MIN);f.activity.idleAt.clear();f.activity.tick();await settle(f.activity);
 assert.equal(follows().length,1,'not again within 20 minutes');
});

test('a web follow sends only what the web session decodes, and a failure still spaces the next',async t=>{
 const f=fixture(t);
 for(let i=0;i<3;i++){const a=f.activity.propose('follow',web,{user_id:uid(i),nickname:'k'+i});assert.equal(a.state,'approved');}
 if(f.activity.target(web,'follow',localDay(f.now()))===0)return;
 const job=f.activity.due(web,f.now());assert.equal(job?.kind,'follow');
 f.activity.run(f.store.devices().find(d=>d.id===web),job,5*MIN);await settle(f.activity);
 const follows=f.calls.filter(c=>c[1]==='/follow');assert.equal(follows.length,1);
 // crawler.FollowRequest has user_id and xsec_token only (DisallowUnknownFields).
 assert.deepEqual(Object.keys(follows[0][2]).filter(k=>!['user_id','xsec_token'].includes(k)),[]);
 f.store.db.prepare("UPDATE activities SET state='failed' WHERE id=?").run(job.activity.id);
 f.advance(MIN);
 assert.notEqual(f.activity.due(web,f.now())?.kind,'follow','no new try right after a failed one');
});

test('the opening DM waits 1-3 days after the same phone followed, and goes out once per creator',async t=>{
 const f=fixture(t);
 const fo=f.activity.propose('follow',phone,{user_id:uid(7),nickname:'kol'});assert.equal(fo.state,'approved');
 f.store.db.prepare("UPDATE activities SET state='done',done_at=? WHERE id=?").run(f.now(),fo.id);
 const dm=f.activity.propose('dm',phone,{user_id:uid(7),nickname:'kol',message:'你好呀'});
 assert.equal(f.activity.get(dm.id).auto_at,null,'a DM is never approved by silence');
 assert.equal(f.activity.propose('dm',phone,{user_id:uid(7),nickname:'kol',message:'again'}).id,dm.id,'one opening message per creator');
 f.activity.decide(dm.id,true);
 assert.notEqual(f.activity.due(phone,f.now(),{phone:true})?.kind,'dm','not on the day of the follow');
 f.set(f.now()+3*DAY);
 // 21:00-25:00 is inside the phone's evening hours.
 f.set(localDay(f.now())+22*HOUR);
 const job=f.activity.due(phone,f.now(),{phone:true});
 if(f.activity.target(phone,'dm',localDay(f.now()))>0)assert.equal(job?.kind,'dm');
});

test("the web account cannot be given a DM, and a phone DM waits for that same phone's follow first",async t=>{
 const f=fixture(t);
 assert.throws(()=>f.activity.propose('dm',web,{user_id:uid(8),nickname:'kol',message:'你好'}),{code:'ACTIVITY_UNSUPPORTED'});
 const fo=f.activity.propose('follow',web,{user_id:uid(8),nickname:'kol'});assert.equal(fo.state,'approved');
 f.store.db.prepare("UPDATE activities SET state='done',done_at=? WHERE id=?").run(f.now()-5*DAY,fo.id);
 const dm=f.activity.propose('dm',phone,{user_id:uid(8),nickname:'kol',message:'你好'});f.activity.decide(dm.id,true);
 f.set(localDay(f.now())+22*HOUR);
 assert.notEqual(f.activity.due(phone,f.now(),{phone:true})?.kind,'dm','the web follow does not count for the phone');
});

test('a reply in the inbox is saved with the thread and announced; a person\'s answer is sent as written',async t=>{
 const f=fixture(t,{replies:[{nickname:'kol',text:'可以呀，怎么联系你'}]});
 const dm=f.activity.propose('dm',phone,{user_id:uid(9),nickname:'kol',message:'你好'});f.activity.decide(dm.id,true);
 f.store.db.prepare("UPDATE activities SET state='done',done_at=? WHERE id=?").run(f.now(),dm.id);
 f.store.db.prepare("INSERT INTO dm_threads(device_id,user_id,nickname,messages,checked_at) VALUES (?,?,?,?,0)").run(phone,uid(9),'kol','[{"dir":"out","text":"你好"}]');
 assert.equal(f.activity.due(phone,f.now(),{phone:true}).kind,'inbox');
 f.activity.run(f.store.devices().find(d=>d.id===phone),{kind:'inbox'},5*MIN);await settle(f.activity);
 const [thread]=f.activity.threads();
 assert.equal(thread.messages.at(-1).text,'可以呀，怎么联系你');
 assert.ok(thread.last_in_at);
 assert.ok(f.store.db.prepare("SELECT 1 FROM events WHERE type='dm.replied'").get());
 const r=f.activity.reply(phone,uid(9),'太好了！','feishu:ou_x');
 assert.equal(r.state,'approved');assert.equal(r.payload.message,'太好了！');
 assert.equal(f.activity.due(phone,f.now(),{phone:true}).activity.id,r.id,'a person\'s reply goes out first');
});

test('posts go out at most every 3-7 days and only after approval; publish is an alias of post',async t=>{
 const f=fixture(t);
 const p=f.activity.propose('publish',web,{title:'t',content:'c',images:['/x/a.jpg']});
 assert.equal(p.kind,'post');
 assert.notEqual(f.activity.due(web,f.now())?.kind,'post','not without approval');
 f.activity.decide(p.id,true);
 assert.equal(f.activity.due(web,f.now()).kind,'post');
 f.store.db.prepare("UPDATE activities SET state='done',done_at=? WHERE id=?").run(f.now(),p.id);
 const q=f.activity.propose('post',web,{title:'t2',content:'c',images:['/x/b.jpg']});f.activity.decide(q.id,true);
 f.set(f.now()+2*DAY);
 assert.notEqual(f.activity.due(web,f.now())?.kind,'post','not within 3 days');
 f.set(f.now()+6*DAY);
 assert.equal(f.activity.due(web,f.now())?.kind,'post');
});

test('an approved post waits for its planned time',async t=>{
 const f=fixture(t);
 const p=f.activity.propose('post',web,{title:'t',content:'c',images:['/x/a.jpg'],not_before:f.now()+3*HOUR});f.activity.decide(p.id,true);
 assert.notEqual(f.activity.due(web,f.now())?.kind,'post');
 f.set(f.now()+3*HOUR+MIN);
 if(f.activity.active(web,f.now()))assert.equal(f.activity.due(web,f.now())?.kind,'post');
});

test('an approved post sent to a phone carries confirm_publish; the web body does not',async t=>{
 const f=fixture(t);
 for(const id of [web,phone]){const p=f.activity.propose('post',id,{title:'t',content:'c',images:['/x/a.jpg']});f.activity.decide(p.id,true);
  f.activity.run(f.store.devices().find(d=>d.id===id),{kind:'post',activity:f.activity.get(p.id)},5*MIN);await settle(f.activity);}
 const bodies=Object.fromEntries(f.calls.filter(c=>c[1]==='/publish').map(c=>[c[0],c[2]]));
 assert.equal(bodies[phone].confirm_publish,true);
 assert.equal('confirm_publish' in bodies[web],false);
});

test('with PHONE_ACTIVITY off no phone follows, messages or posts, even when its adapter could',async t=>{
 const f=fixture(t,{phoneActivity:false});
 assert.throws(()=>f.activity.propose('follow',phone,{user_id:uid(1),nickname:'k'}),{code:'ACTIVITY_DEVICE_REQUIRED'});
 f.store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created) VALUES ('follow',?,?,'approved',?)").run(phone,JSON.stringify({user_id:uid(2),nickname:'k2'}),f.now());
 f.activity.tick();await settle(f.activity);
 assert.equal(f.calls.filter(c=>c[0]===phone).length,0);
 assert.ok(f.activity.propose('follow',web,{user_id:uid(3),nickname:'w'}).id,'the web account is not gated');
});

test('PHONE_ACTIVITY can name single phones: a listed phone acts, an unlisted one does not',async t=>{
 const on=fixture(t,{phoneActivity:new Set([phone])});
 assert.ok(on.activity.propose('follow',phone,{user_id:uid(5),nickname:'k'}).id);
 const off=fixture(t,{phoneActivity:new Set(['android:7e9c701e'])});
 assert.throws(()=>off.activity.propose('follow',phone,{user_id:uid(6),nickname:'k'}),{code:'ACTIVITY_DEVICE_REQUIRED'});
});

test('a topic read runs on a phone without approval, never on the web account, and only one at a time',async t=>{
 const f=fixture(t);
 assert.throws(()=>f.activity.propose('topics',web,{seeds:['上海美食'],image:'/x/a.jpg'}),{code:'ACTIVITY_UNSUPPORTED'});
 assert.throws(()=>f.activity.propose('topics',phone,{seeds:['上海 美食'],image:'/x/a.jpg'}),{code:'ACTIVITY_PAYLOAD_INVALID'});
 const a=f.activity.propose('topics',phone,{seeds:['上海美食','上海咖啡'],image:'/x/a.jpg'});
 assert.equal(a.state,'approved');
 assert.equal(f.activity.propose('topics',phone,{seeds:['上海日料'],image:'/x/b.jpg'}).id,a.id,'one open read at a time');
 f.set(localDay(f.now())+22*HOUR);
 const job=f.activity.due(phone,f.now(),{phone:true});
 assert.equal(job?.kind,'topics');
 f.activity.run(f.store.devices().find(d=>d.id===phone),job,5*MIN);await settle(f.activity);
 const call=f.calls.find(c=>c[1]==='/topics');
 assert.deepEqual(call[2],{seeds:['上海美食','上海咖啡'],image:'/x/a.jpg'});
 assert.equal(f.activity.get(a.id).state,'done');
});

test('a phone without text input (no clipboard helper) gets no DM, post or topic read; follows still work',async t=>{
 const f=fixture(t);
 f.activity.adapters.get(phone).textInput=false;
 for(const [kind,payload] of [['dm',{user_id:uid(11),nickname:'k',message:'你好'}],['post',{title:'t',content:'c',images:['/x/a.jpg']}],['topics',{seeds:['上海美食'],image:'/x/a.jpg'}]])
  assert.throws(()=>f.activity.propose(kind,phone,payload),{code:'ACTIVITY_UNSUPPORTED'},kind);
 assert.ok(f.activity.propose('follow',phone,{user_id:uid(12),nickname:'k'}).id);
});

test('an account limited to follows takes no DM, post or topic read, and runs none approved earlier',async t=>{
 const plan={...PLAN,devices:{...PLAN.devices,[phone]:{...PLAN.devices[phone],kinds:['follow'],follow:{avg:1.5,min:1,max:2}}}};
 const f=fixture(t,{plan});
 for(const [kind,payload] of [['dm',{user_id:uid(1),nickname:'k',message:'你好'}],['post',{title:'t',content:'c',images:['/tmp/a.jpg']}],['topics',{seeds:['上海美食'],image:'/tmp/a.jpg'}]])
  assert.throws(()=>f.activity.propose(kind,phone,payload),{code:'ACTIVITY_DEVICE_REQUIRED'},kind);
 // One approved before the limit was set.
 f.store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created) VALUES ('post',?,?,'approved',?)").run(phone,JSON.stringify({title:'t',content:'c',images:['/tmp/a.jpg']}),f.now());
 assert.equal(f.activity.due(phone,f.now(),{phone:true}),null);
 const a=f.activity.propose('follow',phone,{user_id:uid(2),nickname:'k2'});assert.equal(a.state,'approved');
 assert.equal(f.activity.due(phone,f.now(),{phone:true}).activity.id,a.id);
 for(let d=0;d<60;d++)assert.ok([1,2].includes(f.activity.target(phone,'follow',localDay(f.now())+d*DAY)));
});

test('the real config keeps the OPPO to follows, one or two a day',()=>{
 const {loadPlan}=require('../service/web_activity');const oppo=loadPlan().devices['android:c7dee0b3'];
 assert.deepEqual([oppo.kinds,oppo.follow.min,oppo.follow.max],[['follow','post'],1,2]);
});

test('a creator another account followed can be followed again only by the account whose approved DM waits for it',async t=>{
 const f=fixture(t),done=id=>f.store.db.prepare("UPDATE activities SET state='done',done_at=? WHERE id=?").run(f.now(),id);
 const w=f.activity.propose('follow',web,{user_id:uid(3),nickname:'k3'});done(w.id);
 assert.equal(f.activity.propose('follow',phone,{user_id:uid(3),nickname:'k3'}).id,w.id,'one account per creator');
 const dm=f.activity.propose('dm',phone,{user_id:uid(3),nickname:'k3',message:'你好呀'});
 assert.equal(f.activity.propose('follow',phone,{user_id:uid(3),nickname:'k3'}).id,w.id,'not for a DM nobody approved');
 f.activity.decide(dm.id,true);
 const own=f.activity.propose('follow',phone,{user_id:uid(3),nickname:'k3'});
 assert.equal(own.device_id,phone);assert.notEqual(own.id,w.id);
 assert.equal(f.activity.propose('follow',phone,{user_id:uid(3),nickname:'k3'}).id,own.id,'once');
});
