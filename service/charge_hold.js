'use strict';
// Brings a full battery down: the phone's own USB port goes off while the phone sleeps.
// The switch inside a phone only stops charging. With it off the OPPO went on running on USB power and
// was still at 100% and 4306 mV 95 minutes later (12-23); a battery kept that full ages and can swell.
// Off unless UHUBCTL_CHARGE_HOLD=1 and the hub, the port map and uhubctl are there (usb_power.js).
//
// adb is gone while a port is off and nobody can look at the phone, so a hold is rare and short enough
// to need no look:
//   full  once a night inside the phone's sleep window, back on 15 minutes before it wakes; at 15% an
//         hour, far more than a sleeping phone uses, the battery is still half full at the end. Only for a
//         phone whose screen stays on without power: any other would be dark, or locked, in the morning
//   heat  at 42C while the phone still takes USB power (its own switch did not work): 20 minutes off
// The port comes back on when the service stops, and at the next start after a crash. A phone that does
// not come back is left to the repair and the alert, and is not held again for a week.
const {setTimeout:delay}=require('node:timers/promises');
const {holdMissing}=require('./usb_power');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR;
const OWNER='local:charge-hold';
const FULL_PCT=75,FLOOR_PCT=50,DRAIN_PCT_PER_H=15,HEAT_C=42;
const COOL_MS=20*MIN,SHORTEST_MS=45*MIN,WAKE_MS=15*MIN,RETURN_MS=10*MIN;
const EVERY_MS={full:16*HOUR,heat:2*HOUR},AFTER_FAILURE_MS=7*DAY;

// Until when a phone is away on purpose, or null. For everyone who would report, repair or cover for a
// phone that is missing. The minutes it needs to come back count as well.
function heldUntil(db,id,now){
 let row;
 try{row=db.prepare('SELECT until FROM device_charge_hold WHERE device_id=? AND ended IS NULL').get(id);}
 catch{return null;}   // no such table: nothing was ever held
 return row&&now<row.until+RETURN_MS?row.until:null;
}

class ChargeHold {
 constructor(store,{usbPower,inventory,pacer=null,telemetry=()=>({}),hasDisplay=()=>false,before=()=>{},sleep=delay,pollMs=MIN,onError=()=>{}}={}){
  Object.assign(this,{store,usbPower,inventory,pacer,telemetry,hasDisplay,before,sleep,pollMs,onError});
  this.busy=null;this.closed=false;
  store.db.exec(`CREATE TABLE IF NOT EXISTS device_charge_hold(
    device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
    reason TEXT NOT NULL, started INTEGER NOT NULL, until INTEGER NOT NULL, ended INTEGER, failed INTEGER NOT NULL DEFAULT 0)`);
  // Still open: the service died in the middle. Those ports go on at the first look.
  store.db.prepare('UPDATE device_charge_hold SET until=min(until,?) WHERE ended IS NULL').run(store.now());
 }
 open(){return this.store.db.prepare('SELECT h.*,h.device_id id,d.serial FROM device_charge_hold h JOIN devices d ON d.id=h.device_id WHERE h.ended IS NULL').all();}
 // What adb says of a phone: true, false, or null while adb itself does not answer.
 connected(serial){
  if(this.inventory.lastError||!this.inventory.snapshot)return null;
  return ['device','unauthorized'].includes(this.inventory.snapshot.get(serial)?.state);
 }
 // Why, and for how long, this phone's port may go off now; or null.
 plan(device){
  const now=this.store.now(),{id,serial}=device;
  if(device.health!=='ready'||device.quarantined||device.owner||this.hasDisplay(id)||holdMissing(this.usbPower.env,serial,this.usbPower.find))return null;
  const seen=this.telemetry()[serial],{level_pct:level,temp_c:temp,powered}=seen?.battery||{};
  if(!seen||seen.stale||seen.connection!=='device'||!Number.isFinite(level)||!Number.isFinite(temp)||level<FLOOR_PCT)return null;
  let plan=null;
  if(temp>=HEAT_C)plan=powered?{reason:'heat',ms:COOL_MS,level}:null;
  else if(level>=FULL_PCT&&seen.stays_awake){
   const wakes=this.pacer?.sleepWindow(id,now)?.[1];
   const ms=wakes?Math.min((level-FLOOR_PCT)/DRAIN_PCT_PER_H*HOUR,wakes-WAKE_MS-now):0;
   if(ms>=SHORTEST_MS)plan={reason:'full',ms:Math.round(ms),level};
  }
  if(!plan)return null;
  const last=this.store.db.prepare('SELECT started,failed FROM device_charge_hold WHERE device_id=?').get(id);
  return last&&now-last.started<(last.failed?AFTER_FAILURE_MS:EVERY_MS[plan.reason])?null:plan;
 }
 async hold(device,{reason,ms,level}){
  const {id,serial}=device,started=this.store.now(),until=started+ms;
  let lease;
  try{lease=this.store.externalLease(id,OWNER);}catch{return;}   // taken since the look
  try{
   this.before();
   // Written first: after a crash in the middle the port still comes back on.
   this.store.tx(()=>{
    this.store.db.prepare(`INSERT INTO device_charge_hold(device_id,reason,started,until) VALUES (?,?,?,?)
      ON CONFLICT(device_id) DO UPDATE SET reason=excluded.reason,started=excluded.started,until=excluded.until,ended=NULL,failed=0`).run(id,reason,started,until);
    this.store.event(null,'device.charge_hold_started',{device_id:id,reason,level_pct:level,until});
   });
   const refused=await this.usbPower.power(device,'off');
   // The lease ends only when everyone can see that the phone is away.
   for(let i=0;i<(refused?1:6);i++){
    this.store.heartbeat(lease);
    await this.sleep(2000);await this.inventory.refresh();
    if(!refused&&this.connected(serial)===false)return;
   }
   if(this.closed||this.connected(serial)===null)return;   // the port comes back on by itself, at `until` or in close()
   // uhubctl failed, the map is wrong, or this hub switches no single port.
   await this.usbPower.power(device,'on');
   if(this.connected(serial))this.end({id,reason,started},refused||'USB_PORT_NOT_SWITCHED',true);
   else this.store.db.prepare('UPDATE device_charge_hold SET until=? WHERE device_id=?').run(this.store.now(),id);
  }finally{this.store.releaseExternal(lease);}
 }
 end({id,reason,started},result,failed=false){
  const now=this.store.now();
  this.store.tx(()=>{
   this.store.db.prepare('UPDATE device_charge_hold SET ended=?,failed=? WHERE device_id=?').run(now,failed?1:0,id);
   this.store.event(null,'device.charge_hold_ended',{device_id:id,reason,result,minutes:Math.round((now-started)/MIN)});
  });
 }
 async bringBack(row){
  const now=this.store.now();
  // Also when it is back early: someone repaired it or put it on another port.
  if(this.connected(row.serial))return this.end(row,now<row.until?'BACK_EARLY':'BACK');
  if(now<row.until)return;
  if(now>=row.until+RETURN_MS)return this.end(row,'NOT_BACK',true);
  await this.usbPower.power(row,'on');
 }
 async round(){
  for(const row of this.open())await this.bringBack(row);
  for(const device of this.store.devices()){
   if(this.closed)return;
   const plan=device.kind==='android'&&this.connected(device.serial)?this.plan(device):null;
   if(plan)await this.hold(device,plan);
  }
 }
 // One round at a time.
 tick(){return this.busy??=this.round().catch(this.onError).finally(()=>{this.busy=null;});}
 start(){
  this.timer=setInterval(()=>this.tick(),this.pollMs);
  this.timer.unref();this.tick();
  return this;
 }
 // Nobody would switch the ports back on while the service is down.
 async close(){
  this.closed=true;clearInterval(this.timer);
  await this.busy;
  for(const row of this.open())await this.usbPower.power(row,'on');
 }
}
module.exports={ChargeHold,heldUntil,OWNER};
