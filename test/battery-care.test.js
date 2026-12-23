'use strict';
// What people hear about the phones' batteries, from the 5-minute telemetry (tools/watcher/battery_care.js).
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../service/store');
const {Watcher}=require('../tools/watcher/watcher');
const {warningsOf}=require('../tools/watcher/device_telemetry');
const {readOvernightHeld}=require('../tools/watcher/feishu_policy');
const MIN=60000,HOUR=60*MIN,NOON=Date.UTC(2026,11,23,4);   // 12:00 in Shanghai
const OPPO='c7dee0b3',REDMI='7e9c701e';
// Both as they were on 12-23.
const FULL={level_pct:100,temp_c:20.3,voltage_mv:4306,status:'full',powered:false};
const STUCK={level_pct:25,temp_c:26.5,voltage_mv:3760,status:'not_charging',powered:true,input_max_ma:500};

function fixture(t,{at=NOON,serials=[OPPO,REDMI],env={}}={}){
 const runtime=fs.mkdtempSync(path.join(os.tmpdir(),'battery-'));
 let now=at;const store=new Store(path.join(runtime,'queue.db'),{now:()=>now});
 for(const serial of serials)store.register({id:'android:'+serial,kind:'android',serial,capabilities:[]});
 const sent=[],w=new Watcher({runtime,now:()=>now,env:{FEISHU_APP_ID:'a',FEISHU_APP_SECRET:'s',FEISHU_CHAT_ID:'c',...env},
  fetchImpl:async(url,options)=>{if(url.includes('/im/v1/messages'))sent.push(JSON.parse(JSON.parse(options.body).content).text);return {ok:true,json:async()=>({tenant_access_token:'t',code:0})};}});
 t.after(()=>{w._brain?.close();w.db.close();store.close();fs.rmSync(runtime,{recursive:true,force:true});});
 const phones=Object.fromEntries(serials.map(serial=>[serial,{}]));
 const write=()=>fs.writeFileSync(path.join(w.dir,'device-telemetry.json'),JSON.stringify({devices:Object.fromEntries(Object.entries(phones).map(([serial,{stays_awake=true,...now_}])=>{
  const battery={level_pct:60,temp_c:25,voltage_mv:3900,status:'charging',health:'good',powered:true,...now_};
  return [serial,{collected_at:new Date(now).toISOString(),connection:'device',battery,stays_awake,warnings:warningsOf({connection:'device',battery})}];
 }))}));
 // The telemetry and the watcher both look every five minutes.
 const pass=async(ms,change)=>{for(const end=now+ms;now<end;){now+=5*MIN;change?.();write();await w.batteryAlerts(now);}};
 return {w,store,sent,phones,write,pass,now:()=>now,held:()=>readOvernightHeld(w.overnightHeldFile).items};
}

test('a battery that stays full is reported in English after an hour, then once a day',async t=>{
 const f=fixture(t);
 f.phones[OPPO]=FULL;
 await f.pass(HOUR);
 assert.deepEqual(f.sent,[],'not for less than an hour');
 await f.pass(5*MIN);
 assert.equal(f.sent.length,1);
 assert.equal(f.sent[0],`Crawler watcher alert (person needed): phone battery
- OPPO (android:c7dee0b3): 100%, 4306 mV, 20.3 C. Full, at or above 4300 mV for 1 h. [BATTERY_HIGH_VOLTAGE]
  Done so far: charging is off inside the phone, but it runs on USB power and stays full.
  Please: unplug it until it shows about 70%, plug it in again and unlock its screen, and look for a swollen back. A battery kept this full ages fast.`);
 await f.pass(10*HOUR);
 assert.equal(f.sent.length,1,'told once');
 assert.match(fs.readFileSync(path.join(f.w.dir,'journal.md'),'utf8'),/Battery alert/);
 assert.equal(f.w.brain().db.prepare("SELECT count(*) n FROM episodes WHERE tool_name='person' AND error_code='BATTERY_HIGH_VOLTAGE'").get().n,1);
 await f.pass(24*HOUR);
 assert.equal(f.sent.length,2,'still full a day later');
});
test('a full phone that would go dark without charging says why nothing was done',async t=>{
 const f=fixture(t,{env:{UHUBCTL_CHARGE_HOLD:'1'}});
 f.phones[OPPO]={...FULL,powered:true,stays_awake:false};
 await f.pass(HOUR+5*MIN);
 assert.equal(f.sent.length,1,'no port is switched off for it at night either, so nobody waits for that');
 assert.match(f.sent[0],/Done so far: nothing, because without charging its screen goes dark and locks\.\n/);
});
test('overnight it is held once and sent after the quiet hours, if it is still true',async t=>{
 for(const [name,morning,messages] of [['still full',FULL,1],['no longer full',{level_pct:70,voltage_mv:4000},0]])await t.test(name,async t=>{
  const f=fixture(t,{at:Date.UTC(2026,11,23,14,30)});   // 22:30 in Shanghai
  f.phones[OPPO]=FULL;
  await f.pass(8*HOUR);
  assert.deepEqual(f.sent,[]);
  assert.deepEqual(f.held().map(i=>[i.key,i.tier,i.count]),[['battery:android:c7dee0b3:BATTERY_HIGH_VOLTAGE','action',1]]);
  f.phones[OPPO]=morning;
  await f.pass(3*HOUR);
  assert.equal(f.sent.length,messages);
  assert.equal(f.held().length,1);
 });
});
test('one high reading, the same reading again, and old readings are no alert',async t=>{
 const f=fixture(t);
 f.phones[OPPO]={temp_c:43};
 f.write();
 for(let i=0;i<20;i++)await f.w.batteryAlerts(f.now());
 f.phones[OPPO]={};
 await f.pass(HOUR);
 f.phones[OPPO]=FULL;
 f.write();
 for(let i=0;i<4;i++)await f.w.batteryAlerts(f.now()+i*HOUR);
 assert.deepEqual(f.sent,[]);
});
test('a value that hovers at its limit is one case; a battery that empties is none',async t=>{
 await t.test('hovers',async t=>{
  const f=fixture(t);let i=0;
  await f.pass(4*HOUR,()=>{f.phones[OPPO]={...FULL,voltage_mv:i++%2?4280:4306};});
  assert.equal(f.sent.length,1);
 });
 await t.test('empties',async t=>{
  const f=fixture(t);let level=100;
  await f.pass(5*HOUR,()=>{level-=.25;f.phones[OPPO]={...FULL,status:'discharging',level_pct:Math.round(level)};});
  assert.deepEqual(f.sent,[]);
 });
});
test('a hot battery is reported at the second reading, with what was already done',async t=>{
 const f=fixture(t);
 f.w.guard={state:{pauses:{['android:'+OPPO]:{codes:['THERMAL']}}}};
 f.phones[OPPO]={temp_c:43.5,powered:false,status:'discharging'};
 await f.pass(5*MIN);
 assert.deepEqual(f.sent,[]);
 await f.pass(5*MIN);
 assert.equal(f.sent.length,1);
 assert.match(f.sent[0],/43\.5 C\. At or above 42 C for 5 min\. \[BATTERY_CRITICAL_HEAT\]\n  Done so far: the phone rests, and charging is off\./);
 await f.pass(3*HOUR,()=>{f.phones[OPPO]={temp_c:f.now()%(10*MIN)?41:43};});
 assert.equal(f.sent.length,1);
});
test('a phone that cannot charge on its port is reported, one that slowly does is not',async t=>{
 const f=fixture(t);let level=25;
 f.phones[OPPO]=STUCK;
 await f.pass(3*HOUR,()=>{level+=.1;f.phones[REDMI]={...STUCK,level_pct:Math.floor(level)};});
 assert.equal(f.sent.length,1);
 assert.match(f.sent[0],/OPPO \(android:c7dee0b3\): 25%, 3760 mV, 26\.5 C\. Not charging for 2 h although it is on USB\. \[BATTERY_NOT_CHARGING\]\n.*500 mA at most/);
 assert.doesNotMatch(f.sent[0],/Redmi/);
});
test('five phones with trouble make one message',async t=>{
 const serials=['p1','p2','p3','p4','p5'],f=fixture(t,{serials});
 for(const serial of serials)f.phones[serial]=FULL;
 f.phones.p5={health:'over_voltage'};
 await f.pass(15*MIN);
 assert.equal(f.sent.length,1);
 assert.match(f.sent[0],/p5: .* The phone reports its battery as "over_voltage" for 5 min\. \[BATTERY_HEALTH_OVER_VOLTAGE\]/);
 await f.pass(2*HOUR);
 assert.equal(f.sent.length,2);
 assert.equal(f.sent[1].match(/\[BATTERY_HIGH_VOLTAGE\]/g).length,4);
});
test('with a switchable port the night gets a chance first; a day without any effect is reported',async t=>{
 const f=fixture(t,{env:{UHUBCTL_CHARGE_HOLD:'1'}});
 const map=path.join(f.w.runtime,'map.json');fs.writeFileSync(map,JSON.stringify({[OPPO]:{location:'3-2',port:1}}));
 f.w.settings.UHUBCTL_MAP_FILE=map;f.w.healer={ctx:{findUhubctl:()=>'/usr/bin/uhubctl'}};
 f.phones[OPPO]=FULL;f.phones[REDMI]=FULL;
 await f.pass(2*HOUR);
 assert.equal(f.sent.length,1);assert.doesNotMatch(f.sent[0],/OPPO/,'the other phone has no port of its own');
 await f.pass(20*HOUR);
 f.phones[OPPO]={...FULL,level_pct:97};
 await f.pass(20*HOUR);
 assert.ok(!f.sent.some(text=>text.includes('OPPO')),'the night lowered it');
 await f.pass(8*HOUR);
 assert.match(f.sent.find(text=>text.includes('OPPO')),/OPPO .*for 26 h\. .*\n.*Its USB port is set to go off at night, and that did not lower it\./);
});
