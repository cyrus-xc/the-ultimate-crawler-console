'use strict';
// Redmi and OPPO after the 12-19..12-23 brakes: follows #180/#182/#184 expired 24 min
// after the brake ended, and approved DMs and a post waited up to 217 h.
const test=require('node:test'),assert=require('node:assert/strict');
const {Store}=require('../service/store');
const {Pacer,loadProfile}=require('../service/pacer');
const {WebActivity}=require('../service/web_activity');
const {createServer}=require('../service/server');
const {main}=require('../tools/fleetctl');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,TOKEN='recovery-starvation-token-0123456789abcdef';
const REDMI='android:7e9c701e',ACTIVE=[['12:00','13:30'],['21:00','25:00']];
const at=s=>Date.parse(`2026-12-${s}:00+08:00`),uid=n=>String(n).padStart(24,'0');
function fixture(t,start,{plan={}}={}){
 let now=at(start);
 const store=new Store(':memory:',{now:()=>now}),ran=[];
 store.register({id:REDMI,kind:'android',serial:'7e9c701e',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 const profile=loadProfile('human_v1');for(const k of ['usage','sleep','speed','probation'])delete profile.android[k];
 const pacer=new Pacer(store,profile,{now:()=>now,random:()=>.5});
 const activity=new WebActivity(store,new Map([[REDMI,{activity:async(route,body)=>{ran.push([route,body.user_id]);return {state:'followed'};}}]]),{pacer,random:()=>.5,phoneActivity:true,autoApproveFollow:true,
  plan:{devices:{[REDMI]:{active:ACTIVE,follow:{avg:5,min:5,max:5},dm:{avg:5,min:5,max:5},dm_crawl_cooldown_min:25}},gap_min:[20,120],dm_after_days:[1,3],approved_ttl_hours:{dm:168,post:240},...plan}});
 t.after(async()=>{await activity.close();store.close();});
 const insert=(id,kind,state,{user=uid(id),created=now,done=null,payload={}}={})=>store.db.prepare('INSERT INTO activities(id,kind,device_id,payload,state,created,decided,done_at,decided_by) VALUES (?,?,?,?,?,?,?,?,?)')
  .run(id,kind,REDMI,JSON.stringify({user_id:user,message:'你好',...payload}),state,created,created,done,'feishu');
 const brake=(from,until)=>{pacer.row(REDMI);store.db.prepare('UPDATE device_pacing SET last_brake_at=?,brake_until=?,reason=? WHERE device_id=?').run(from,until,'LOGIN_OR_VERIFICATION_REQUIRED',REDMI);};
 return {store,pacer,activity,ran,insert,brake,go:s=>{now=at(s);},state:id=>activity.get(id).state,code:id=>activity.get(id).result?.code,
  settle:()=>Promise.allSettled([...activity.running.values()].map(r=>r.task))};
}

// ---- Follows --------------------------------------------------------------------------
test('#180: a follow older than its TTL survives a brake that ends outside the active hours, and runs in the next window',async t=>{
 const f=fixture(t,'20T09:20');
 const a=f.activity.propose('follow',REDMI,{user_id:uid(180)});
 f.brake(at('22T09:09'),at('23T09:09'));
 f.go('23T09:33');f.activity.tick();
 assert.equal(f.state(a.id),'approved','24 min after the brake, 2.5 h before the window');
 f.go('23T12:05');f.activity.tick();await f.settle();
 assert.equal(f.state(a.id),'done');assert.equal(f.ran.length,1);
});
test('a follow gets two whole windows after the brake, not the one already running, then expires',t=>{
 const f=fixture(t,'20T09:20'),a=f.activity.propose('follow',REDMI,{user_id:uid(1)});
 const due=s=>{f.go(s);f.activity.due(REDMI,at(s),{phone:true});return f.state(a.id);};
 f.brake(at('22T12:40'),at('23T12:40'));
 assert.equal(due('23T12:39'),'approved','never while braked');
 assert.equal(due('23T13:31'),'approved','the window it came back in does not count');
 assert.equal(due('24T01:01'),'approved','one whole window');
 assert.equal(due('24T13:29'),'approved');
 assert.equal(due('24T13:31'),'expired','two whole windows');
});
test('a cleared restriction counts like a brake; without either the 48 h stand',t=>{
 const f=fixture(t,'20T09:20'),a=f.activity.propose('follow',REDMI,{user_id:uid(1)});
 f.go('23T11:11');f.store.event(null,'device.recovered',{device_id:REDMI,cleared_faults:['xiaohongshu']});
 f.go('23T11:30');f.activity.due(REDMI,at('23T11:30'),{phone:true});
 assert.equal(f.state(a.id),'approved');
 const g=fixture(t,'20T09:20'),b=g.activity.propose('follow',REDMI,{user_id:uid(1)});
 g.go('22T09:19');g.activity.due(REDMI,at('22T09:19'),{phone:true});assert.equal(g.state(b.id),'approved');
 g.go('22T09:21');g.activity.due(REDMI,at('22T09:21'),{phone:true});assert.equal(g.state(b.id),'expired');
});

// ---- DMs and posts ----------------------------------------------------------------------
test('a DM whose follow failed or expired a day ago is withdrawn; one with a done, open or never proposed follow is not',t=>{
 const f=fixture(t,'23T10:00'),ago=h=>at('23T10:00')-h*HOUR;
 const pair=(id,state,h)=>{f.insert(id,'follow',state,{user:uid(id),created:ago(60),done:state==='approved'?null:ago(h)});f.insert(id+100,'dm','approved',{user:uid(id),created:ago(50)});};
 pair(1,'failed',25);pair(2,'expired',25);pair(3,'expired',23);pair(4,'done',40);pair(5,'approved',0);
 f.insert(106,'dm','approved',{created:ago(50)});
 pair(7,'failed',25);f.store.db.prepare("UPDATE activities SET payload=json_set(payload,'$.reply',json('true')) WHERE id=107").run();
 f.insert(8,'follow','expired',{user:uid(4),created:ago(30),done:ago(30)});
 f.activity.sweepStale();
 assert.deepEqual([101,102].map(id=>[f.state(id),f.code(id)]),[['expired','FOLLOW_NOT_DONE'],['expired','FOLLOW_NOT_DONE']]);
 assert.deepEqual([103,104,105,106,107].map(f.state),Array(5).fill('approved'));
});
test('approved DMs and posts expire at their TTL, but not before the phone had its windows back',t=>{
 const f=fixture(t,'23T09:33'),old=h=>({created:at('23T09:33')-h*HOUR});
 f.insert(161,'dm','approved',old(217));f.insert(162,'dm','approved',old(100));
 f.brake(at('19T09:09'),at('23T09:09'));
 f.activity.sweepStale();assert.deepEqual([161,162].map(f.state),['approved','approved'],'back for 24 min');
 f.go('24T01:01');f.activity.sweepStale();
 assert.deepEqual([[f.state(161),f.code(161)],f.state(162)],[['expired','APPROVAL_EXPIRED'],'approved']);
 assert.deepEqual(require('../config/activity.json').approved_ttl_hours,{dm:168,post:240});
});

// ---- Starvation -------------------------------------------------------------------------
test('inside the active hours approved work runs on a phone that is put down or at its hourly cap',async t=>{
 const f=fixture(t,'23T12:05');f.insert(1,'follow','approved');
 const job=(state,s='23T12:05')=>{f.go(s);f.pacer.state=()=>({state,until:null});return f.activity.phoneJob(REDMI,at(s))?.activity?.id??null;};
 for(const s of ['ready','gap','break','daily_cap','rest','hourly_cap','rate_cap'])assert.equal(job(s),1,s);
 for(const s of ['sleep','brake','standby'])assert.equal(job(s),null,s);
 for(const s of ['rest','hourly_cap','rate_cap'])assert.equal(job(s,'23T16:00'),null,s+' outside the active hours');
 f.go('23T12:06');f.pacer.state=()=>({state:'rest',until:null});
 assert.equal(f.activity.phoneWants(REDMI),true);
 f.activity.tick();await f.settle();assert.equal(f.state(1),'done');
});
test('a phone is never picked up only to look at the inbox',t=>{
 const f=fixture(t,'23T12:05');f.insert(1,'dm','done',{created:at('22T12:00'),done:at('22T12:10')});
 f.pacer.state=()=>({state:'ready',until:null});assert.ok(f.activity.phoneJob(REDMI,at('23T12:05')),'looks while in use');
 f.pacer.state=()=>({state:'rest',until:null});assert.equal(f.activity.phoneJob(REDMI,at('23T12:05')),null);
});

// ---- Cleanup ----------------------------------------------------------------------------
test('cleanup previews by default, then expires only the named approved rows and sends nothing',async t=>{
 const f=fixture(t,'23T10:00'),old={created:at('14T09:00')};
 f.insert(146,'follow','done',{user:uid(161),created:at('12T09:00'),done:at('12T10:00')});
 f.insert(161,'dm','approved',{...old,user:uid(161),payload:{nickname:'小羊'}});f.insert(179,'post','approved',{...old,payload:{title:'一口甜'}});
 f.insert(162,'dm','approved',old);f.insert(163,'dm','done',{...old,done:at('15T09:00')});
 const server=createServer({store:f.store,token:TOKEN,webActivity:f.activity});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>server.close(r)));
 const svc={url:`http://127.0.0.1:${server.address().port}`,token:TOKEN};
 const preview=await main(['cleanup','161','179','163','999'],svc);
 assert.match(preview,/^161 +dm +would_expire .*217h +follow=done +小羊$/m);assert.match(preview,/preview; add --apply/);
 assert.match(preview,/^163 .*skip +ACTIVITY_NOT_APPROVED/m);assert.match(preview,/^999 .*skip +ACTIVITY_NOT_FOUND/m);
 assert.deepEqual([161,162,179].map(f.state),Array(3).fill('approved'));
 assert.doesNotMatch(await main(['cleanup','D161','P179','163','--apply'],svc),/preview/);
 assert.deepEqual([161,162,163,179].map(f.state),['expired','approved','done','expired']);
 assert.deepEqual(f.activity.get(161).result,{code:'OPERATOR_CLEANUP',by:'fleetctl'});assert.deepEqual(f.ran,[]);
 const post=async b=>(await fetch(svc.url+'/v1/activities/cleanup',{method:'POST',headers:{authorization:'Bearer '+TOKEN,'content-type':'application/json'},body:JSON.stringify(b)})).status;
 for(const b of [{},{ids:[]},{ids:['162']},{ids:[162],apply:'yes'},{ids:[162],all:true}])assert.equal(await post(b),400,JSON.stringify(b));
 assert.equal(f.state(162),'approved');
});
test('cleanup leaves the row that is running',t=>{
 const f=fixture(t,'23T10:00');f.insert(1,'follow','approved');
 f.activity.running.set(REDMI,{activityId:1,controller:new AbortController(),task:Promise.resolve()});
 assert.equal(f.activity.cleanup([1],{apply:true}).items[0].why,'ACTIVITY_RUNNING');assert.equal(f.state(1),'approved');
 f.activity.running.clear();
});
