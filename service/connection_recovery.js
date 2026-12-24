'use strict';
const {setTimeout: delay}=require('node:timers/promises');
const {problem}=require('./contract');

function requireOnline(transport){
 if(transport?.state==='unauthorized')throw problem('ADB_AUTHORIZATION_REQUIRED',409);
 if(transport?.state!=='device')throw problem('PHONE_RECONNECT_FAILED',409);
}

const {verifyPhoneIdle}=require('./phone_idle');
const {PhoneRecoveryLog}=require('./phone_recovery_log');
const {UsbPower}=require('./usb_power');
const {heldUntil}=require('./charge_hold');
const {USB_BLIP_CODES,isUsbTransportBlip}=require('./failure_codes');
// A phone a UI miss left unavailable (an App that ended at attachment, a
// missing filter control) used to wait for an operator: OPPO sat out 12-05
// from 18:06 on. It is now repaired on its own, with the same incident check
// and idle proof as a manual repair, 10, 20, 40 and 80 minutes on; after four
// tries for one incident it waits for an operator.
const UI_REPAIR_DELAYS_MS=[10,20,40,80].map(m=>m*60000);
const UI_REPAIR_CHECK_MS=30000;
// A phone that fails again right after each repair would cycle all day (each
// failure is a new incident); six automatic restores a day, then an operator.
const UI_REPAIRS_PER_DAY=6;
// The XHS App ending under us three times in one day: the phone rests until
// the next day, which starts at 05:00 in Shanghai, after its last late hours
// (user's rule, 12-07, when the Redmi lost it twice within ten minutes).
const APP_ENDS_PER_DAY=3,DAY=86400000,DAY_START=5*3600000-8*3600000;
const phoneDay=now=>Math.floor((now-DAY_START)/DAY)*DAY+DAY_START;
// Why the phone could not be proven idle, in this service's own words.
const idleCode=error=>/^PHONE_[A-Z_]+$/.test(error?.code)?error.code:'PHONE_IDLE_CHECK_FAILED';

class ConnectionRecovery {
 constructor(store,gateway,inventory,{hasDisplay=()=>false,pollMs=1000,retryMs=60000,waitMs=800,attempts=24,sleep=delay,verifyIdle=(serial,options)=>verifyPhoneIdle(serial,{adbPath:gateway.adbPath,...options}),finishCleanup=async()=>{},usbPower=new UsbPower(store)}={}){
  Object.assign(this,{store,gateway,inventory,hasDisplay,pollMs,retryMs,waitMs,attempts,sleep,verifyIdle,finishCleanup,usbPower});
  this.log=new PhoneRecoveryLog(store);
  this.pending=new Map();
  this.lastAttempt=new Map();
  this.uiChecked=new Map();
  this.closed=false;
 }
 isRepairing(id){return this.pending.has(id);}
 repair(id,{manual=true,uiMiss=null}={}){
  if(this.closed)return Promise.reject(problem('CONNECTION_REPAIR_UNAVAILABLE',503));
  const active=this.pending.get(id);
  if(active)return active;
  const work=this.attempt(id,manual,uiMiss).finally(()=>this.pending.delete(id));
  this.pending.set(id,work);
  return work;
 }
 async attempt(id,manual,uiMiss=null){
  const device=this.store.devices().find(d=>d.id===id&&d.kind==='android');
  if(!device)throw problem('ANDROID_DEVICE_REQUIRED',404);
  const schedule=device.quarantined?this.log.schedule(id):null;
  // Asked before the work starts: the repair itself leaves events behind.
  const usbBlip=!!uiMiss&&this.usbBlip(id,this.store.profileFailureForRepair(id));
  const entry=this.log.start(id,manual,schedule,uiMiss?{auto:'ui_miss',failure_seq:uiMiss}:{});
  try{return await this.reconnect(device,manual,schedule,!!uiMiss,usbBlip);}
  catch(error){
   const code=/^[A-Z][A-Z0-9_]{0,70}$/.test(error.code)?error.code:'CONNECTION_REPAIR_FAILED';
   this.log.failed(entry,code,this.offlineRetry(device));
   throw problem(code,error.status||409);
  }
 }
 offlineRetry(device){
  const last=this.lastAttempt.get(device.id);
  return this.inventory.snapshot?.get(device.serial)?.state==='offline' && last!==undefined ? last+this.retryMs : null;
 }
 describe(device){
  return this.log.view(device,this.isRepairing(device.id),this.offlineRetry(device));
 }
 async reconnect(device,manual,schedule,uiMiss=false,usbBlip=false){
  const id=device.id;
  if(this.hasDisplay(id))throw problem('DEVICE_BUSY',409);
  this.gateway.beforeCommand();
  if(schedule && this.store.db.prepare("SELECT 1 FROM attempts WHERE device_id=? AND finished IS NULL").get(id))throw problem('DEVICE_BUSY',409);
  const lease=this.store.externalLease(id,'local:connection-repair',{connectionRepair:true});
  // `kept`: why the phone stays out of service, for whoever asked. Without it the
  // watcher read a refused repair as "HTTP_200" and spent its daily tries on it.
  let verified=false,kept=null;
  try{
   let transport=await this.readTransport(device.serial),cycled=false;
   const wasAway=device.health==='disconnected'||transport?.state!=='device';
   // Only a repair someone asked for may switch the USB port, once; this lease keeps every other use away.
   const powerCycle=async()=>{
    if(!manual||cycled||(transport&&transport.state!=='offline'))return;
    cycled=await this.usbPower.cycle(device);
    if(cycled)transport=await this.waitOnline(lease,device.serial);
   };
   if(!transport)await powerCycle();
   if(!transport)throw problem('PHONE_NOT_DETECTED',409);
   if(transport.state==='unauthorized')throw problem('ADB_AUTHORIZATION_REQUIRED',409);
   if(!['device','offline'].includes(transport.state))throw problem('PHONE_CONNECTION_UNAVAILABLE',409);
   if(transport.state==='offline'){
    this.lastAttempt.set(id,this.store.now());
    try{
     await this.gateway.executeTrusted(lease,{serial:device.serial,args:['reconnect']},{timeoutMs:3500,cleanup:!!schedule});
    }catch(error){
     // The transport can disappear after inventory but before the ADB command.
     // Recheck the connection without retrying an uncertain command.
     if(error.code!=='ADB_COMMAND_FAILED')throw error;
    }
    transport=await this.waitOnline(lease,device.serial);
    await powerCycle();
   }
   requireOnline(transport);
   this.store.heartbeat(lease);
   // The inventory takes a phone back at its second look in a row; the repair has it in hand and looks again now.
   for(let look=1;look<(this.inventory.presenceThreshold||1)&&this.store.devices().find(d=>d.id===id)?.health==='disconnected';look++)
    requireOnline(await this.readTransport(device.serial));
   if(schedule||wasAway){
    // Its adapter first removes what it left there itself: with the USB link went our end of the observer and of its
    // forward, and the server on the phone runs on without either. Whether that was all, the idle check says.
    try{await this.finishCleanup(id,lease);}catch{}
    this.store.heartbeat(lease);
   }
   if(schedule){
    try{await this.verifyIdle(device.serial);}
    catch(error){throw problem(idleCode(error),409);}
   }
   // A phone left unavailable by a UI-observation failure (first page, next
   // page, blocking overlay) returns to service only after its recorded
   // incident is confirmed and the phone is proven idle.
   if((manual||uiMiss)&&!schedule&&device.health==='unavailable'){
    const failure=this.store.profileFailureForRepair(id);
    if(!failure)kept=Object.keys(device.faults).length?null:'FAILURE_NOT_REPAIRABLE';
    else{
     // An incomplete probe cannot restore health.
     try{await this.verifyIdle(device.serial,{unlocked:true});}catch(error){kept=idleCode(error);}
     if(!kept&&!this.closed){
      requireOnline(await this.readTransport(device.serial));
      this.store.heartbeat(lease);
      this.gateway.beforeCommand();
      if(this.hasDisplay(id)||this.gateway.recoveryFaults.has(id))kept='DEVICE_BUSY';
      else if(!this.store.restoreProfileFailure(lease,failure.seq))kept='RECOVERY_SUPERSEDED';
     }
    }
   }
   await this.gateway.drain(lease);
   this.store.tx(()=>{
    this.gateway.beforeCommand();
    const current=this.store.devices().find(d=>d.id===id);
    if(this.closed || this.hasDisplay(id) || (!!current.quarantined!==!!schedule) ||
       (schedule && this.log.schedule(id).incident!==schedule.incident))throw problem('RECOVERY_SUPERSEDED',409);
    this.store.releaseExternal(lease);
    if(schedule)this.gateway.recoverDevice(id,{stopped:true});
    const healthy=(!!schedule||current.health==='ready') && !Object.keys(current.faults).length;
    if(healthy)kept=null;
    this.store.event(null,'device.connection_verified',{device_id:id,manual,healthy,...(uiMiss?{auto:'ui_miss'}:{}),...(usbBlip?{usb_blip:true}:{}),...(kept?{code:kept}:{})});
   });
   verified=true;
  }finally{
   if(!verified){
    await this.gateway.drain(lease);
    this.store.releaseExternal(lease);
   }
  }
  const current=this.store.devices().find(d=>d.id===id);
  return {connection_state:'device',health:current.health,capabilities:current.capabilities.length,...(kept?{code:kept}:{})};
 }
 async waitOnline(lease,serial){
  const deadline=performance.now()+20000;let transport;
  for(let attempt=0;attempt<this.attempts&&performance.now()<deadline;attempt++){
   this.store.heartbeat(lease);
   await this.sleep(this.waitMs);
   transport=await this.readTransport(serial);
   if(transport?.state==='device'||transport?.state==='unauthorized')break;
  }
  return transport;
 }
 async readTransport(serial){
  const found=await this.inventory.refresh();
  if(this.inventory.lastError)throw problem(this.inventory.lastError,503);
  return found.find(item=>item.serial===serial);
 }
 tick(){
  if(this.closed)return;
  if(this.inventory.lastError||!this.inventory.snapshot)this.usbPower.forget();
  for(const device of this.store.devices()){
   if(device.kind!=='android')continue;
   if(this.inventory.snapshot&&!this.inventory.lastError){
    const seen=this.inventory.snapshot.get(device.serial)?.state;
    this.usbPower.observe(device.serial,seen);this.log.seen(device.id,seen==='device');
   }
   // A repair refuses a phone whose screen someone watches; asked anyway, each refusal used up one of its tries.
   if(this.isRepairing(device.id)||this.hasDisplay(device.id))continue;
   if(device.quarantined){
    if(this.store.now()>=this.log.schedule(device.id).next)this.repair(device.id,{manual:false}).catch(()=>{});
    continue;
   }
   const state=this.inventory.snapshot?.get(device.serial)?.state;
   if(device.health==='unavailable'&&!device.owner&&state==='device'){
    const failure=this.uiMissDue(device);
    if(failure)this.repair(device.id,{manual:false,uiMiss:failure.seq}).catch(()=>{});
    continue;
   }
   if(device.owner||state!=='offline'||heldUntil(this.store.db,device.id,this.store.now()))continue;
   if(this.store.now()-(this.lastAttempt.get(device.id)??-Infinity)<this.retryMs)continue;
   this.lastAttempt.set(device.id,this.store.now());
   this.repair(device.id,{manual:false}).catch(()=>{});
  }
 }
 // Did the phone's USB link drop under the item that failed? That says nothing about the App or its screen, so it
 // neither rests the phone for the day nor uses up one of the day's repairs.
 usbBlip(id,failure){
  if(!failure||!USB_BLIP_CODES.has(failure.code))return false;
  return isUsbTransportBlip(this.store.db,id,this.store.db.prepare('SELECT created FROM events WHERE seq=?').get(failure.seq)?.created);
 }
 uiMissDue(device){
  const now=this.store.now();
  if(now-(this.uiChecked.get(device.id)??-Infinity)<UI_REPAIR_CHECK_MS)return null;
  this.uiChecked.set(device.id,now);
  const failure=this.store.profileFailureForRepair(device.id);
  if(!failure)return null;
  const day=phoneDay(now),blip=this.usbBlip(device.id,failure);
  if(!blip&&failure.ended&&this.store.appEnds(device.id,day)>=APP_ENDS_PER_DAY){
   if(!this.store.db.prepare("SELECT 1 FROM events WHERE type='device.day_rest' AND json_extract(payload,'$.device_id')=? AND created>=?").get(device.id,day))
    this.store.event(null,'device.day_rest',{device_id:device.id,code:failure.code,until:day+DAY});
   return null;
  }
  const restored=this.store.db.prepare(`SELECT count(*) n FROM events WHERE type='device.connection_verified' AND json_extract(payload,'$.device_id')=?
   AND json_extract(payload,'$.auto')='ui_miss' AND json_extract(payload,'$.healthy')=1 AND json_extract(payload,'$.usb_blip') IS NULL AND created>=?`).get(device.id,now-86400000).n;
  if(!blip&&restored>=UI_REPAIRS_PER_DAY)return null;
  const tries=this.store.db.prepare(`SELECT count(*) n,max(created) last FROM events WHERE type='device.repair_started'
   AND json_extract(payload,'$.device_id')=? AND json_extract(payload,'$.failure_seq')=?`).get(device.id,failure.seq);
  if(tries.n>=UI_REPAIR_DELAYS_MS.length)return null;
  const from=tries.n?tries.last:this.store.db.prepare('SELECT created FROM events WHERE seq=?').get(failure.seq)?.created??0;
  return now>=from+UI_REPAIR_DELAYS_MS[tries.n]?failure:null;
 }
 start(){
  this.timer=setInterval(()=>this.tick(),this.pollMs);
  this.timer.unref();this.tick();
  return this;
 }
 async close(){
  this.closed=true;
  clearInterval(this.timer);
  await Promise.allSettled(this.pending.values());
 }
}
module.exports={ConnectionRecovery,APP_ENDS_PER_DAY,phoneDay};
