'use strict';
const {execFile}=require('node:child_process');const {promisify}=require('node:util');
const run=promisify(execFile);
function parseDevices(stdout){
 return String(stdout).split(/\r?\n/).slice(1).map(line=>line.trim().split(/\s+/)).filter(parts=>parts.length>1&&/^[\w.:-]+$/.test(parts[0])).map(([serial,state,...rest])=>({serial,state,model:rest.find(x=>x.startsWith('model:'))?.slice(6)||serial}));
}
class DeviceInventory {
 constructor(store,{adbPath=process.env.ADB_PATH||'adb',execute=run,pollMs=5000,presenceThreshold=2,onError=()=>{}}={}){
  if(!Number.isInteger(presenceThreshold)||presenceThreshold<1)throw Object.assign(Error('INVALID_PRESENCE_THRESHOLD'),{code:'INVALID_PRESENCE_THRESHOLD'});
  this.store=store;this.adbPath=adbPath;this.execute=execute;this.pollMs=pollMs;this.presenceThreshold=presenceThreshold;this.onError=onError;
  this.timer=null;this.pending=null;this.closed=false;this.lastError=null;this.snapshot=null;this.presence=new Map();
 }
 refresh(){
  if(this.closed)return Promise.resolve([]);if(this.pending)return this.pending;
  this.pending=this.scan().finally(()=>{this.pending=null;});return this.pending;
 }
 async scan(){
  let found;
  try{const result=await this.execute(this.adbPath,['devices','-l'],{timeout:5000,maxBuffer:256*1024,windowsHide:true});found=parseDevices(result.stdout);}
  catch{this.lastError='ADB_DISCOVERY_UNAVAILABLE';this.onError(this.lastError);return [];}
  const known=this.store.devices().filter(d=>d.kind==='android'),ready=new Set(found.filter(d=>d.state==='device').map(d=>d.serial));
  for(const serial of ready){
   if(known.some(d=>d.serial===serial))continue;
   this.store.register({id:'android:'+serial,serial,kind:'android',capabilities:[]});this.presence.set('android:'+serial,{present:true,against:0});
  }
  for(const device of known)this.look(device,ready.has(device.serial));
  this.lastError=null;this.snapshot=new Map(found.map(d=>[d.serial,d]));return found;
 }
 // A loose plug takes a phone away for one look and gives it back at the next (the Redmi, 30 times a day). A known
 // phone's presence changes only when `presenceThreshold` looks in a row say so. The first look after a start
 // decides alone, and a look without an answer from adb never gets here.
 look(device,present){
  const counts=['ready','disconnected'].includes(device.health),seen=this.presence.get(device.id);
  if(!seen)this.presence.set(device.id,{present,against:0});
  else if(!counts){
   // A phone that a failure put out of service changes nothing by coming and going, so each drop is noted at once, also
   // the one look still held back when its item failed: the store keeps quiet about it, and the drop is mostly what the
   // item died of (failure_codes.js).
   for(const now of seen.against?[!seen.present,present]:[present])if(now!==seen.present){seen.present=now;this.store.event(null,'device.presence',{device_id:device.id,present:now});}
   seen.against=0;
  }
  else if(present===seen.present)seen.against=0;
  else if(++seen.against<this.presenceThreshold)return;
  else Object.assign(seen,{present,against:0});
  this.store.setPresence(device.id,present);
 }
 describe(device){return device.kind==='android'?{...device,model:this.snapshot?.get(device.serial)?.model||device.serial,connection_state:this.snapshot&&!this.lastError?(this.snapshot.get(device.serial)?.state||'offline'):'unknown'}:device;}
 start(){if(this.timer)return this;this.closed=false;const tick=()=>{this.refresh().catch(()=>{this.lastError='DEVICE_DISCOVERY_FAILED';this.onError(this.lastError);});};tick();this.timer=setInterval(tick,this.pollMs);this.timer.unref();return this;}
 async close(){this.closed=true;clearInterval(this.timer);this.timer=null;if(this.pending)await this.pending;}
}
module.exports={DeviceInventory,parseDevices};
