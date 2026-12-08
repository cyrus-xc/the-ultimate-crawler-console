'use strict';
// What the crawler itself keeps about a conversation: the messages it saw, a reading it is
// given, and the rule that a silent creator gets nothing more. Who to write to and what a reply
// means is decided in xhs-analysis (app/server/outreach).
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {Store}=require('../service/store');
const {WebActivity,NO_RESPONSE_MS}=require('../service/web_activity');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,T0=Date.parse('2026-12-02T02:00:00Z');
const UID='5a1b2c3d4e5f60718293a4b5',DEV='android:7e9c701e';

// ---------- service: annotate, no_response ----------
function service(t){
 let now=T0;
 const store=new Store(':memory:',{now:()=>now});
 store.register({id:DEV,kind:'android',serial:'fake',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 const activity=new WebActivity(store,new Map([[DEV,{activity:async()=>({}),textInput:true}]]),{phoneActivity:true,plan:{devices:{}}});
 t.after(async()=>{await activity.close();store.close();});
 const out=(at)=>store.db.prepare(`INSERT INTO dm_threads(device_id,user_id,nickname,messages,checked_at) VALUES (?,?,?,?,?)
  ON CONFLICT(device_id,user_id) DO UPDATE SET messages=excluded.messages`).run(DEV,UID,'吃货小王',JSON.stringify([{dir:'out',text:'你好',at}]),at);
 return {store,activity,out,tick:ms=>{now+=ms;},now:()=>now};
}

test('annotate stores the reading on the thread and refuses unknown fields or classes',t=>{
 const s=service(t);s.out(T0);
 const row=s.activity.annotate(DEV,UID,{reply_class:'interested',reply_wechat:'abc123',reply_for:T0});
 assert.equal(row.reply_class,'interested');assert.equal(row.reply_wechat,'abc123');
 const done=s.activity.annotate(DEV,UID,{reply_action:'saved',wechat_saved:'abc123',wechat_pending:1});
 assert.equal(done.reply_action_at,T0);assert.equal(done.wechat_pending,1);
 assert.throws(()=>s.activity.annotate(DEV,UID,{reply_class:'maybe'}),/ACTIVITY_PAYLOAD_INVALID/);
 assert.throws(()=>s.activity.annotate(DEV,UID,{status:'no_response'}),/ACTIVITY_PAYLOAD_INVALID/,'only the service sets no_response');
 assert.equal(s.activity.annotate(DEV,UID,{status:'wechat_saved'}).status_at,T0);
 s.tick(10*24*HOUR);assert.deepEqual(s.activity.markSilent(),[],'a saved WeChat ID is never turned into no_response');
 assert.throws(()=>s.activity.annotate(DEV,'ffffffffffffffffffffffff',{}),/DM_THREAD_NOT_FOUND/);
});

test('creator silent 3 days after our last message: no_response, nothing more is sent',t=>{
 const s=service(t);s.out(T0);
 const pending=s.activity.propose('dm',DEV,{user_id:UID,nickname:'吃货小王',message:'再问一下',reply:true});
 s.activity.decide(pending.id,true);
 s.tick(NO_RESPONSE_MS-MIN);
 assert.deepEqual(s.activity.markSilent(),[],'not yet');
 s.tick(2*MIN);
 assert.equal(s.activity.threads({since:0})[0].status,'no_response','threads() marks too and shows it');
 const row=s.store.db.prepare('SELECT status FROM dm_threads WHERE user_id=?').get(UID);
 assert.equal(row.status,'no_response');
 assert.equal(s.activity.get(pending.id).state,'rejected','a waiting DM is withdrawn');
 assert.equal(s.activity.get(pending.id).decided_by,'no_response');
 assert.throws(()=>s.activity.propose('dm',DEV,{user_id:UID,message:'你好'}),/DM_NO_RESPONSE/);
 assert.throws(()=>s.activity.reply(DEV,UID,'那怎么联系你比较方便呀？'),/DM_NO_RESPONSE/);
 assert.equal(s.activity.due(DEV,s.now(),{phone:true})?.kind==='dm',false,'due never picks it');
 assert.ok(s.store.db.prepare("SELECT 1 FROM events WHERE type='dm.no_response'").get());
 // The creator writes again: back in the flow.
 s.activity.saveThread(DEV,{user_id:UID,nickname:'吃货小王',messages:[{dir:'out',text:'你好',at:T0},{dir:'in',text:'不好意思才看到'}]});
 assert.equal(s.store.db.prepare('SELECT status FROM dm_threads WHERE user_id=?').get(UID).status,null);
 assert.equal(s.activity.reply(DEV,UID,'那怎么联系你比较方便呀？').state,'approved');
});

test('a thread whose last message is the creator never becomes no_response',t=>{
 const s=service(t);
 s.activity.saveThread(DEV,{user_id:UID,nickname:'x',messages:[{dir:'out',text:'你好',at:T0},{dir:'in',text:'嗯'}]});
 s.tick(10*DAY);
 assert.deepEqual(s.activity.markSilent(),[]);
});

test('the fixed follow-up of the outreach service passes the phone gate',()=>{
 const gate=eval(fs.readFileSync(path.join(__dirname,'..','adapters','xhs-phone','social.js'),'utf8').match(/const CONTACT=(\/.*\/[a-z]*);/)[1]);
 assert.equal(gate.test('那怎么联系你比较方便呀？'),false);
});
