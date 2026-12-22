'use strict';
// Last step for a phone adb lost: switch its own USB port off and on (uhubctl).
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
 occupied(serial,{location,port}){
  const dir=path.join(this.sysfs,`${location}.${port}`);
  if(!fs.existsSync(dir))return false;
  try{return fs.readFileSync(path.join(dir,'serial'),'utf8').trim()!==serial;}catch{return true;}
 }
 // The port to switch, or why not. Read only.
 plan(device){
  const {ports,reason}=loadPortMap(this.env.UHUBCTL_MAP_FILE);
  if(reason)return {reason};
  const target=ports[device.serial];
  if(!target)return {reason:'USB_PORT_UNMAPPED'};
  const program=this.find(this.env);
  if(!program)return {reason:'UHUBCTL_NOT_INSTALLED'};
  const since=this.offlineSince.get(device.serial);
  if(since===undefined||this.store.now()-since<=OFFLINE_MS)return {reason:'USB_OFFLINE_TOO_SHORT'};
  if(this.usedToday(device.id)>=PER_DAY)return {reason:'USB_CYCLE_LIMIT'};
  if(this.occupied(device.serial,target))return {reason:'USB_PORT_HAS_OTHER_DEVICE'};
  return {...target,program,offline_ms:this.store.now()-since};
 }
 // Runs under the caller's lease, the fence against work on the phone. True when uhubctl reported success.
 async cycle(device){
  const {reason,program,location,port,offline_ms}=this.plan(device);
  if(reason)return false;
  // Written first: a crash in the middle still counts toward the two a day.
  this.store.event(null,EVENT,{device_id:device.id,location,port,offline_ms});
  try{await this.execute(program,['-l',location,'-p',String(port),'-a','cycle','-d',String(OFF_SECONDS)],{timeout:20000,maxBuffer:256*1024});return true;}
  catch(error){this.store.event(null,'device.usb_power_failed',{device_id:device.id,code:error.killed?'UHUBCTL_TIMEOUT':'UHUBCTL_FAILED'});return false;}
 }
}
module.exports={UsbPower,loadPortMap,findUhubctl,EVENT,OFFLINE_MS,PER_DAY};
