'use strict';
// What /v1/devices says about a device's hour, and about a brake that is over (12-23).
const test=require('node:test'),assert=require('node:assert/strict');
const {Store}=require('../service/store');
const {Pacer,loadProfile}=require('../service/pacer');

const MIN=60000,HOUR=60*MIN,BILI='web:bili:default',OPPO='android:c7dee0b3';
function fixture(t){
 let now=Date.parse('2026-12-23T10:00:00+08:00');
 const store=new Store(':memory:',{now:()=>now});
 store.register({id:BILI,kind:'web',capabilities:[{platform:'bili',operation:'post.metrics'}]});
 store.register({id:OPPO,kind:'android',serial:'c7dee0b3',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 const profile=loadProfile('human_v1');for(const k of ['usage','sleep','probation'])delete profile.android[k];
 const pacer=new Pacer(store,profile,{now:()=>now,random:()=>.5});
 t.after(()=>store.close());
 return {store,pacer,now:()=>now,advance:ms=>{now+=ms;},hour:id=>{const v=pacer.view(id);return {used:v.hourly_used,left:v.hourly_remaining,reset:v.hourly_reset_at,cap:v.hourly_cap,state:v.state,until:v.until};}};
}

test('the rolling hour is published: used, remaining and when the next slot opens',t=>{
 const f=fixture(t),start=f.now(),{cap}=f.hour(BILI);
 assert.ok(cap>0);assert.deepEqual({...f.hour(BILI),state:0,until:0},{used:0,left:cap,reset:null,cap,state:0,until:0});
 for(let i=0;i<cap;i++){f.pacer.started(BILI,'post.metrics');f.advance(2*MIN);}
 const full=f.hour(BILI);
 assert.deepEqual([full.used,full.left,full.reset],[cap,0,start+HOUR]);
 assert.deepEqual([full.state,full.until],['hourly_cap',start+HOUR],'the state and the fields agree');
 f.advance(start+HOUR+1-f.now());
 const open=f.hour(BILI);
 assert.deepEqual([open.used,open.left,open.reset],[cap-1,open.cap-cap+1,start+2*MIN+HOUR],'the cap itself varies by clock hour');assert.notEqual(open.state,'hourly_cap');
});
test('a device without an hourly cap says null, not zero',t=>{
 const f=fixture(t);f.store.register({id:'headless:bili',kind:'headless',capabilities:[]});
 assert.equal(f.hour('headless:bili').left,null);
});
test('a brake explains itself while it lasts; after it only last_brake keeps the reason',t=>{
 const f=fixture(t);f.pacer.finished(OPPO,'XHS_ACCESS_RESTRICTED');
 const during=f.pacer.view(OPPO);
 assert.equal(during.state,'brake');assert.match(during.reason,/XHS_ACCESS_RESTRICTED/);
 f.store.db.prepare('UPDATE device_pacing SET stopped_day=NULL WHERE device_id=?').run(OPPO);
 f.advance(during.brake_until-f.now()+MIN);
 const after=f.pacer.view(OPPO);
 assert.notEqual(after.state,'brake');assert.equal(after.reason,null);
 assert.match(after.last_brake.reason,/XHS_ACCESS_RESTRICTED/);assert.equal(after.last_brake.at,during.last_brake_at);
 assert.equal(after.brake_until,during.brake_until,'the brake itself is never touched');
 assert.equal(f.store.db.prepare('SELECT reason FROM device_pacing WHERE device_id=?').get(OPPO).reason,null);
});
test('a rhythm sentence written during a brake ends with it; one written after it stays',t=>{
 const f=fixture(t);f.pacer.finished(OPPO,'XHS_ACCESS_RESTRICTED');
 const row=f.store.db.prepare('SELECT * FROM device_pacing WHERE device_id=?').get(OPPO);
 f.store.db.prepare('UPDATE device_pacing SET stopped_day=NULL WHERE device_id=?').run(OPPO);
 let planned=row.last_brake_at+MIN;
 f.pacer.deviceRhythm=()=>({planned_at:planned});
 f.pacer.effectiveDailyCap=()=>({cap:68,source:'rhythm',tier:'quiet',reason:'recovering from the brake'});
 assert.equal(f.pacer.view(OPPO).rhythm_reason,'recovering from the brake');
 f.advance(row.brake_until-f.now()+MIN);
 assert.equal(f.pacer.view(OPPO).rhythm_reason,undefined);assert.equal(f.pacer.view(OPPO).cap,68);
 planned=row.brake_until+1;
 assert.equal(f.pacer.view(OPPO).rhythm_reason,'recovering from the brake');
});
