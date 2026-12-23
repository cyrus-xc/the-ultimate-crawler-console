'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Store}=require('../service/store');
const {ConnectionRecovery}=require('../service/connection_recovery');
const {UsbPower}=require('../service/usb_power');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createServer}=require('../service/server');

function fixture(t,{hasDisplay=()=>false}={}){
 let now=1000;
 const store=new Store(':memory:',{now:()=>now});
 const id='android:phone', serial='phone';
 store.register({id,serial,kind:'android'});
 store.register({id:'android:other',serial:'other',kind:'android'});
 const inventory={snapshot:new Map(),async refresh(){
  const found=[...this.snapshot.values()];
  store.setPresence(id,found.some(item=>item.serial===serial&&item.state==='device'));
  return found;
 }};
 const calls=[];
 const gate={
  beforeCommand(){},
  async executeTrusted(lease,command){
   assert.equal(store.assertLease(lease).owner,'local:connection-repair');
   assert.equal(lease.device_id,id);
   calls.push(command);
   inventory.snapshot.set(serial,{serial,state:'device'});
  },
  async drain(){},
 };
 const recovery=new ConnectionRecovery(store,gate,inventory,{sleep:async()=>{},hasDisplay});
 t.after(async()=>{await recovery.close();store.close();});
 return {store,id,serial,inventory,gate,recovery,calls,at:value=>{now=value;}};
}
test('automatic repair targets only a known offline transport under its lease',async t=>{
 const f=fixture(t);
 f.inventory.snapshot.set(f.serial,{serial:f.serial,state:'offline'});
 await f.inventory.refresh();
 assert.equal(f.store.devices().find(d=>d.id===f.id).health,'disconnected');
 f.recovery.tick();
 await f.recovery.pending.get(f.id);
 assert.deepEqual(f.calls,[{serial:f.serial,args:['reconnect']}]);
 assert.equal(f.store.devices().find(d=>d.id===f.id).health,'ready');
 assert(f.store.devices().every(d=>!d.owner));
 assert.equal(f.store.events(null).filter(e=>e.type==='device.connection_verified').length,1);
});
test('repair preserves platform and capture failures even when transport is online',async t=>{
 const f=fixture(t);
 f.inventory.snapshot.set(f.serial,{serial:f.serial,state:'device'});
 f.store.db.prepare("UPDATE devices SET health='unavailable',faults=? WHERE id=?").run('{"xiaohongshu":"LOGIN_REQUIRED"}',f.id);
 const response=await f.recovery.repair(f.id);
 assert.deepEqual(response,{connection_state:'device',health:'unavailable',capabilities:0});
 assert.deepEqual(f.calls,[]);
 assert.deepEqual(f.store.devices().find(d=>d.id===f.id).faults,{xiaohongshu:'LOGIN_REQUIRED'});
});
test('repair rejects active control, active display, and unauthorized or absent devices',async t=>{
 let display=false;
 const f=fixture(t,{hasDisplay:()=>display});
 const lease=f.store.externalLease(f.id,'test');
 await assert.rejects(f.recovery.repair(f.id),{code:'DEVICE_BUSY'});
 f.store.releaseExternal(lease);
 display=true;
 await assert.rejects(f.recovery.repair(f.id),{code:'DEVICE_BUSY'});
 display=false;
 await assert.rejects(f.recovery.repair(f.id),{code:'PHONE_NOT_DETECTED'});
 f.inventory.snapshot.set(f.serial,{serial:f.serial,state:'unauthorized'});
 await assert.rejects(f.recovery.repair(f.id),{code:'ADB_AUTHORIZATION_REQUIRED'});
 f.store.quarantine(f.id,'RUNTIME_CLEANUP_FAILED');
 await assert.rejects(f.recovery.repair(f.id),{code:'ADB_AUTHORIZATION_REQUIRED'});
 assert.deepEqual(f.calls,[]);
});
test('concurrent clicks share one repair, and offline automatic retries are bounded',async t=>{
 const f=fixture(t);
 f.inventory.snapshot.set(f.serial,{serial:f.serial,state:'offline'});
 f.gate.executeTrusted=async(_lease,command)=>f.calls.push(command);
 const a=f.recovery.repair(f.id),b=f.recovery.repair(f.id);
 assert.equal(a,b);
 await assert.rejects(a,{code:'PHONE_RECONNECT_FAILED'});
 f.recovery.tick();
 assert.equal(f.recovery.pending.size,0);
 f.at(61000);
 f.recovery.tick();
 await assert.rejects(f.recovery.pending.get(f.id),{code:'PHONE_RECONNECT_FAILED'});
 assert.equal(f.calls.length,2);
});
test('the authenticated repair route accepts only a single Android device id',async t=>{
 const f=fixture(t);
 f.inventory.snapshot.set(f.serial,{serial:f.serial,state:'offline'});
 const token='fixture-device-repair-credential-000';
 const server=createServer({store:f.store,token,connectionRecovery:f.recovery});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const call=(body,headers={})=>fetch('http://127.0.0.1:'+server.address().port+'/v1/devices/repair-connection',{
  method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body),
 });
 const auth={authorization:'Bearer '+token};
 assert.equal((await call({device_id:f.id})).status,401);
 assert.equal((await call({device_id:'web:xhs:default'},auth)).status,400);
 const result=await call({device_id:f.id},auth);
 assert.equal(result.status,200);
 assert.equal((await result.json()).connection_state,'device');
 assert.equal(f.calls.length,1);
});

// ---- one USB port off and on (uhubctl) ----
function usbFixture(t,{map={phone:{location:'3-2',port:1}},installed=true,returns=true}={}){
 const f=fixture(t),dir=fs.mkdtempSync(path.join(os.tmpdir(),'usb-power-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'map.json'),runs=[];
 if(map!==null)fs.writeFileSync(file,typeof map==='string'?map:JSON.stringify(map));
 f.recovery.usbPower=new UsbPower(f.store,{env:{UHUBCTL_MAP_FILE:file},find:()=>installed?'/usr/bin/uhubctl':null,sysfs:path.join(dir,'sys'),
  execute:async(program,args)=>{
   assert.equal(f.store.devices().find(d=>d.id===f.id).owner,'local:connection-repair','the port is switched under the repair lease');
   runs.push([program,...args]);
   if(returns)f.inventory.snapshot.set(f.serial,{serial:f.serial,state:'device'});
  }});
 return {...f,runs,dir,sys:path.join(dir,'sys'),gone(ms){f.recovery.tick();f.at(1000+ms);},
  events:type=>f.store.db.prepare('SELECT payload FROM events WHERE type=?').all(type).map(e=>JSON.parse(e.payload))};
}
test('a phone gone for over 90 s gets its own USB port switched once and comes back',async t=>{
 const f=usbFixture(t);
 f.gone(91000);
 assert.equal((await f.recovery.repair(f.id)).connection_state,'device');
 assert.deepEqual(f.runs,[['/usr/bin/uhubctl','-l','3-2','-p','1','-a','cycle','-d','5']]);
 assert.deepEqual(f.events('device.usb_power_cycled'),[{device_id:f.id,location:'3-2',port:1,offline_ms:91000}]);
 assert(f.store.devices().every(d=>!d.owner));
});
test('the USB port is left alone when any gate is closed, with the same error as before',async t=>{
 const refused=async(f,code='PHONE_NOT_DETECTED')=>{await assert.rejects(f.recovery.repair(f.id),{code});assert.deepEqual(f.runs,[]);assert.deepEqual(f.events('device.usb_power_cycled'),[]);};
 await t.test('no map file',async t=>{const f=usbFixture(t,{map:null});f.gone(200000);await refused(f);});
 await t.test('uhubctl not installed',async t=>{const f=usbFixture(t,{installed:false});f.gone(200000);await refused(f);});
 await t.test('gone for 90 s or less',async t=>{const f=usbFixture(t);f.gone(90000);await refused(f);});
 await t.test('phone not in the map',async t=>{const f=usbFixture(t,{map:{other:{location:'3-2',port:1}}});f.gone(200000);await refused(f);});
 await t.test('another device on the port',async t=>{
  const f=usbFixture(t);fs.mkdirSync(path.join(f.sys,'3-2.1'),{recursive:true});fs.writeFileSync(path.join(f.sys,'3-2.1','serial'),'other\n');
  f.gone(200000);await refused(f);
 });
 await t.test('someone holds the phone',async t=>{const f=usbFixture(t);f.gone(200000);f.store.externalLease(f.id,'person');await refused(f,'DEVICE_BUSY');});
 await t.test('adb did not answer in between, so the time offline is unknown',async t=>{
  const f=usbFixture(t);f.gone(200000);f.inventory.lastError='ADB_DISCOVERY_UNAVAILABLE';f.recovery.tick();f.inventory.lastError=null;f.recovery.tick();await refused(f);
 });
 for(const [name,map] of Object.entries({
  'broken file':'{','whole hub':{phone:{location:'3-2',port:'1,2'}},'no port':{phone:{location:'3-2'}},'extra arguments':{phone:{location:'3-2 -f',port:1}},
  'two phones on one port':{phone:{location:'3-2',port:1},other:{location:'3-2',port:1}},
 }))await t.test('map refused: '+name,async t=>{const f=usbFixture(t,{map});f.gone(200000);await refused(f);});
});
test('the USB port is switched at most twice in 24 h, and never by the automatic retry',async t=>{
 const f=usbFixture(t,{returns:false});
 f.gone(91000);
 await assert.rejects(f.recovery.repair(f.id,{manual:false}),{code:'PHONE_NOT_DETECTED'});
 assert.equal(f.runs.length,0);
 for(let i=0;i<4;i++)await assert.rejects(f.recovery.repair(f.id));
 assert.equal(f.runs.length,2);
 f.at(91000+86400000+2000);
 await assert.rejects(f.recovery.repair(f.id));
 assert.equal(f.runs.length,3);
});
test('a failed uhubctl is recorded and leaves the phone reported as gone',async t=>{
 const f=usbFixture(t);
 f.recovery.usbPower.execute=async()=>{throw Error('no compatible devices');};
 f.gone(91000);
 await assert.rejects(f.recovery.repair(f.id),{code:'PHONE_NOT_DETECTED'});
 assert.deepEqual(f.events('device.usb_power_failed'),[{device_id:f.id,code:'UHUBCTL_FAILED'}]);
 assert(f.store.devices().every(d=>!d.owner));
});

test('a phone someone watches keeps its automatic tries for afterwards',async t=>{
 let watched=true;
 const f=fixture(t,{hasDisplay:()=>watched});
 f.inventory.snapshot.set(f.serial,{serial:f.serial,state:'offline'});
 await f.inventory.refresh();
 const tries=()=>f.store.events(null).filter(e=>e.type==='device.repair_started').length;
 for(let i=1;i<=5;i++){f.at(1000+i*60000);f.recovery.tick();await f.recovery.pending.get(f.id)?.catch(()=>{});}
 assert.equal(tries(),0);
 watched=false;f.recovery.tick();await f.recovery.pending.get(f.id);
 assert.equal(f.store.devices().find(d=>d.id===f.id).health,'ready');
});
