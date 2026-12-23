'use strict';
// One phone's own USB port on a hub that can switch single ports (PPPS), through uhubctl.
//   cycle  off and on again: the last step for a phone adb lost
//   power  one way only, for a charge hold (charge_hold.js)
// Off unless UHUBCTL_MAP_FILE names a map and uhubctl is installed:
//   {"<serial>":{"location":"3-2","port":1}}
// One port per phone, never a whole hub (`-f`), never a port that shows another device.
const fs=require('node:fs'),path=require('node:path');
const {promisify}=require('node:util');
const run=promisify(require('node:child_process').execFile);

const DAY=86400000,OFFLINE_MS=90000,PER_DAY=2,OFF_SECONDS=5;
const EVENT='device.usb_power_cycled';
const LOCATION=/^\d{1,3}-\d{1,2}(?:\.\d{1,2}){0,5}$/;

// Ports by serial. One wrong entry refuses the whole map: a typo could cut another phone's power.
function loadPortMap(file){
 if(!file)return {ports:{},reason:'USB_MAP_UNSET'};
 let raw;
 try{raw=JSON.parse(fs.readFileSync(file,'utf8'));}
 catch(error){return {ports:{},reason:error.code==='ENOENT'?'USB_MAP_MISSING':'USB_MAP_INVALID'};}
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return {ports:{},reason:'USB_MAP_INVALID'};
 const ports={},used=new Set();
 for(const [serial,entry] of Object.entries(raw)){
  const {location,port}=entry||{},key=location+':'+port;
  if(!/^[\w.:-]+$/.test(serial)||typeof location!=='string'||!LOCATION.test(location)||!Number.isInteger(port)||port<1||port>16||used.has(key))
   return {ports:{},reason:'USB_MAP_INVALID'};
  used.add(key);ports[serial]={location,port};
 }
 return {ports,reason:null};
}
// The program's full path, so a missing one is found before anything is recorded.
function findUhubctl(env){
 for(const dir of String(env.PATH||'').split(path.delimiter)){
  if(!path.isAbsolute(dir))continue;
  const file=path.join(dir,'uhubctl');
  try{fs.accessSync(file,fs.constants.X_OK);if(fs.statSync(file).isFile())return file;}catch{/* next */}
 }
 return null;
}

// The port of one phone and the program that switches it, or why there is none.
function portOf(env,serial,find=findUhubctl){
 const {ports,reason}=loadPortMap(env.UHUBCTL_MAP_FILE);
 if(reason)return {reason};
 if(!ports[serial])return {reason:'USB_PORT_UNMAPPED'};
 const program=find(env);
 return program?{...ports[serial],program}:{reason:'UHUBCTL_NOT_INSTALLED'};
}
// What a charge hold lacks for this phone, or null. The watcher asks too, for what it tells a person.
function holdMissing(env,serial,find){
 return ['1','true'].includes(env.UHUBCTL_CHARGE_HOLD)?portOf(env,serial,find).reason||null:'CHARGE_HOLD_OFF';
}

class UsbPower {
 constructor(store,{env=process.env,execute=run,find=findUhubctl,sysfs='/sys/bus/usb/devices'}={}){
  Object.assign(this,{store,env,execute,find,sysfs});
  this.offlineSince=new Map();
 }
 // Called with every known transport state. A restart starts the clock again.
 observe(serial,state){
  if(state==='device'||state==='unauthorized')this.offlineSince.delete(serial);
  else if(!this.offlineSince.has(serial))this.offlineSince.set(serial,this.store.now());
 }
 // adb itself did not answer: nothing is known about any phone.
 forget(){this.offlineSince.clear();}
 usedToday(deviceId){
  return this.store.db.prepare("SELECT count(*) n FROM events WHERE type=? AND json_extract(payload,'$.device_id')=? AND created>?").get(EVENT,deviceId,this.store.now()-DAY).n;
 }
 // The serial on a port: null when nothing is there, '' when it does not say.
 serialOn({location,port}){
  const dir=path.join(this.sysfs,`${location}.${port}`);
  if(!fs.existsSync(dir))return null;
  try{return fs.readFileSync(path.join(dir,'serial'),'utf8').trim();}catch{return '';}
 }
 // The port to switch, or why not. Read only.
 plan(device){
  const target=portOf(this.env,device.serial,this.find);
  if(target.reason)return target;
  const since=this.offlineSince.get(device.serial);
  if(since===undefined||this.store.now()-since<=OFFLINE_MS)return {reason:'USB_OFFLINE_TOO_SHORT'};
  if(this.usedToday(device.id)>=PER_DAY)return {reason:'USB_CYCLE_LIMIT'};
  if(![null,device.serial].includes(this.serialOn(target)))return {reason:'USB_PORT_HAS_OTHER_DEVICE'};
  return {...target,offline_ms:this.store.now()-since};
 }
 // Runs uhubctl on one port. Null, or the code of what went wrong.
 async uhubctl(device,{program,location,port},args){
  try{await this.execute(program,['-l',location,'-p',String(port),...args],{timeout:20000,maxBuffer:256*1024});return null;}
  catch(error){
   const code=error.killed?'UHUBCTL_TIMEOUT':'UHUBCTL_FAILED';
   this.store.event(null,'device.usb_power_failed',{device_id:device.id,code});return code;
  }
 }
 // Runs under the caller's lease, the fence against work on the phone. True when uhubctl reported success.
 async cycle(device){
  const target=this.plan(device);
  if(target.reason)return false;
  // Written first: a crash in the middle still counts toward the two a day.
  this.store.event(null,EVENT,{device_id:device.id,location:target.location,port:target.port,offline_ms:target.offline_ms});
  return !await this.uhubctl(device,target,['-a','cycle','-d',String(OFF_SECONDS)]);
 }
 // 'off' or 'on', to stay so. Null, or why it was not done. Off needs this very phone on the port:
 // with a wrong map another one would go dark.
 async power(device,action){
  const target=portOf(this.env,device.serial,this.find);
  if(target.reason)return target.reason;
  if(action==='off'&&this.serialOn(target)!==device.serial)return 'USB_PORT_NOT_THIS_PHONE';
  return this.uhubctl(device,target,['-a',action]);
 }
}
module.exports={UsbPower,loadPortMap,holdMissing,findUhubctl,EVENT,OFFLINE_MS,PER_DAY};
