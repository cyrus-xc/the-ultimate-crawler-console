'use strict';
// A full battery is brought down by its own USB port, off while the phone sleeps (service/charge_hold.js).
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../service/store');
const {DeviceModes}=require('../service/device_modes');
const {Pacer,loadProfile}=require('../service/pacer');
const {UsbPower}=require('../service/usb_power');
const {ChargeHold,heldUntil}=require('../service/charge_hold');
const {PhoneRecoveryLog}=require('../service/phone_recovery_log');
const {Watcher}=require('../tools/watcher/watcher');
const {brakeReport}=require('../tools/watcher/brake_report');
const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,NIGHT=Date.UTC(2026,11,23,16);   // midnight in Shanghai
const A='android:a',B='android:b';

function fixture(t,{env={},map={a:{location:'3-2',port:1},b:{location:'3-2',port:2}}}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'charge-hold-')),file=path.join(dir,'map.json');
 fs.writeFileSync(file,JSON.stringify(map));
 let now=NIGHT;const store=new Store(path.join(dir,'queue.db'),{now:()=>now});
 store.modes=new DeviceModes(store);
 for(const serial of ['a','b'])store.register({id:'android:'+serial,kind:'android',serial,capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 const f={store,dir,runs:[],owners:[],asleep:{[A]:[NIGHT-HOUR,NIGHT+5*HOUR]},battery:{a:{level_pct:100,temp_c:21,powered:false},b:{level_pct:60,temp_c:21,powered:true}},
  works:true,returns:true,now:()=>now,pass:ms=>{now+=ms;},events:type=>store.db.prepare('SELECT payload FROM events WHERE type=? ORDER BY seq').all(type).map(e=>JSON.parse(e.payload)),
  row:()=>store.db.prepare('SELECT * FROM device_charge_hold WHERE device_id=?').get(A),health:id=>store.devices().find(d=>d.id===id).health};
 const online=serial=>({serial,state:'device'});
 f.inventory={lastError:null,snapshot:new Map([['a',online('a')],['b',online('b')]]),
  refresh:async()=>{for(const serial of ['a','b'])store.setPresence('android:'+serial,f.inventory.snapshot.get(serial)?.state==='device');}};
 const sysfs=path.join(dir,'sys');
 for(const [port,serial] of [['3-2.1','a'],['3-2.2','b']]){fs.mkdirSync(path.join(sysfs,port),{recursive:true});fs.writeFileSync(path.join(sysfs,port,'serial'),serial+'\n');}
 f.usbPower=new UsbPower(store,{env:{UHUBCTL_CHARGE_HOLD:'1',UHUBCTL_MAP_FILE:file,...env},find:()=>'/usr/bin/uhubctl',sysfs,execute:async(_program,args)=>{
  const serial={1:'a',2:'b'}[args[3]],action=args[5];
  f.runs.push(serial+' '+action);f.owners.push(store.devices().find(d=>d.serial===serial).owner);
  if(!f.works)return;
  if(action==='off')f.inventory.snapshot.delete(serial);else if(f.returns)f.inventory.snapshot.set(serial,online(serial));
 }});
 f.start=()=>new ChargeHold(store,{usbPower:f.usbPower,inventory:f.inventory,pacer:{sleepWindow:(id,at)=>{const w=f.asleep[id];return w&&at>=w[0]&&at<w[1]?w:null;}},
  telemetry:()=>Object.fromEntries(Object.entries(f.battery).map(([serial,battery])=>[serial,{stale:false,connection:'device',battery,stays_awake:!f.dark}])),
  sleep:async()=>{},hasDisplay:id=>id===f.display,onError:error=>{throw error;}});
 f.hold=f.start();
 // The service looks once a minute, and at adb every few seconds.
 f.later=async ms=>{for(const end=now+ms;now<end;){now+=MIN;await f.inventory.refresh();await f.hold.tick();}await f.inventory.refresh();};
 t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
 return f;
}

test('a full battery: the port goes off once a night while the phone sleeps, and is back on before it wakes',async t=>{
 const f=fixture(t);
 await f.hold.tick();
 assert.deepEqual([f.runs,f.owners],[['a off'],['local:charge-hold']],'held while the port is switched');
 assert.equal(f.health(A),'disconnected');
 assert(f.store.devices().every(d=>!d.owner),'and free again when everyone can see that it is away');
 // From 100% down to half at 15% an hour: 3 h 20 min.
 assert.deepEqual(f.events('device.charge_hold_started'),[{device_id:A,reason:'full',level_pct:100,until:NIGHT+200*MIN}]);
 await f.later(199*MIN);
 assert.deepEqual(f.runs,['a off']);
 f.battery.a.level_pct=96;
 await f.later(3*MIN);
 assert.deepEqual(f.runs,['a off','a on']);
 assert.deepEqual(f.events('device.charge_hold_ended'),[{device_id:A,reason:'full',result:'BACK',minutes:201}]);
 assert.equal(f.health(A),'ready');
 await f.later(2*HOUR);
 assert.equal(f.runs.length,2,'once a night');
 f.asleep[A]=[NIGHT+23*HOUR,NIGHT+29*HOUR];
 await f.later(20*HOUR);
 assert.deepEqual(f.runs,['a off','a on','a off'],'and again the next night');
});
test('it is back on 15 minutes before the phone wakes, and a short rest of the night is left alone',async t=>{
 const f=fixture(t);
 f.asleep[A]=[NIGHT-4*HOUR,NIGHT+HOUR];
 await f.hold.tick();
 assert.equal(f.row().until,NIGHT+45*MIN);
 const g=fixture(t);
 g.asleep[A]=[NIGHT-4*HOUR,NIGHT+59*MIN];
 await g.hold.tick();
 assert.deepEqual(g.runs,[]);
});
test('the port stays on when any condition is missing',async t=>{
 for(const [name,change,options] of [
  ['awake',f=>{f.asleep={};}],['its screen would go dark',f=>{f.dark=true;}],['not full',f=>{f.battery.a.level_pct=74;}],['no reading',f=>{f.battery={};}],['screen open',f=>{f.display=A;}],
  ['in use',f=>{f.store.externalLease(A,'person');}],['isolated',f=>{f.store.quarantine(A,'RUNTIME_CLEANUP_FAILED');}],['adb silent',f=>{f.inventory.lastError='ADB_DISCOVERY_UNAVAILABLE';}],
  ['not switched on',()=>{},{env:{UHUBCTL_CHARGE_HOLD:''}}],['no map',()=>{},{env:{UHUBCTL_MAP_FILE:''}}],['not in the map',()=>{},{map:{b:{location:'3-2',port:2}}}],
 ])await t.test(name,async t=>{const f=fixture(t,options);change(f);await f.hold.tick();assert.deepEqual(f.runs,[]);assert.deepEqual(f.events('device.charge_hold_started'),[]);});
});
test('a port that shows another phone is never switched off, and the phone is not tried again for a week',async t=>{
 const f=fixture(t,{map:{a:{location:'3-2',port:2}}});
 await f.hold.tick();
 assert.ok(!f.runs.includes('b off'));
 assert.deepEqual(f.events('device.charge_hold_ended').map(e=>e.result),['USB_PORT_NOT_THIS_PHONE']);
 f.asleep[A]=[NIGHT,NIGHT+6*DAY];
 await f.later(DAY);
 assert.equal(f.events('device.charge_hold_started').length,1);
});
test('a hub that does not switch the port, or uhubctl failing, ends the hold with the port on',async t=>{
 await t.test('no effect',async t=>{
  const f=fixture(t);f.works=false;
  await f.hold.tick();
  assert.deepEqual(f.runs,['a off','a on']);
  assert.deepEqual(f.events('device.charge_hold_ended').map(e=>e.result),['USB_PORT_NOT_SWITCHED']);
  assert.equal(f.health(A),'ready');
 });
 await t.test('uhubctl fails',async t=>{
  const f=fixture(t);f.usbPower.execute=async(_p,args)=>{f.runs.push(args[5]);throw Error('no permission');};
  await f.hold.tick();
  assert.deepEqual(f.runs,['off','on']);
  assert.deepEqual(f.events('device.charge_hold_ended').map(e=>e.result),['UHUBCTL_FAILED']);
 });
});
test('at 42C a phone that still takes power gets 20 minutes without, awake or asleep; one whose own switch works does not',async t=>{
 const f=fixture(t);
 f.asleep={};f.dark=true;f.battery={a:{level_pct:60,temp_c:43,powered:false},b:{level_pct:60,temp_c:43,powered:true}};
 await f.hold.tick();
 assert.deepEqual(f.runs,['b off']);
 await f.later(22*MIN);
 assert.deepEqual(f.runs,['b off','b on']);
 await f.later(90*MIN);
 assert.equal(f.runs.length,2);
 await f.later(20*MIN);
 assert.deepEqual(f.runs,['b off','b on','b off'],'every two hours at most');
});
test('the port comes back on when the service stops, and after a crash in the middle',async t=>{
 await t.test('stop',async t=>{
  const f=fixture(t);
  await f.hold.tick();await f.hold.close();
  assert.deepEqual(f.runs,['a off','a on']);
 });
 await t.test('crash',async t=>{
  const f=fixture(t,{env:{UHUBCTL_CHARGE_HOLD:'1'}});
  await f.hold.tick();
  f.pass(10*MIN);f.store.resetAllocations();
  f.usbPower.env.UHUBCTL_CHARGE_HOLD='0';   // also when it was turned off meanwhile
  f.hold=f.start();
  await f.hold.tick();
  assert.deepEqual(f.runs,['a off','a on']);
  await f.later(MIN);
  assert.equal(f.row().ended,f.now());
 });
});
test('a phone that someone brought back early stays; one that does not return is asked for ten minutes and then left to the repair',async t=>{
 const f=fixture(t);
 await f.hold.tick();
 await f.later(30*MIN);
 f.inventory.snapshot.set('a',{serial:'a',state:'device'});
 await f.later(2*MIN);
 assert.deepEqual(f.events('device.charge_hold_ended').map(e=>e.result),['BACK_EARLY']);
 await f.later(HOUR);
 assert.deepEqual(f.runs,['a off']);
 const g=fixture(t);g.returns=false;
 await g.hold.tick();
 await g.later(200*MIN);
 assert.equal(heldUntil(g.store.db,A,g.now()),NIGHT+200*MIN,'still expected');
 await g.later(10*MIN);
 assert.deepEqual(g.runs,['a off',...Array(10).fill('a on')]);
 assert.deepEqual(g.events('device.charge_hold_ended').map(e=>e.result),['NOT_BACK']);
 assert.equal(heldUntil(g.store.db,A,g.now()),null);
});
test('nobody repairs, reports or covers for a phone that is away on purpose',async t=>{
 const f=fixture(t);
 const profile=loadProfile('human_v1');profile.android.devices={[A]:{role:'active'},[B]:{role:'hot_standby'}};delete profile.android.sleep;
 const pacer=new Pacer(f.store,profile,{now:f.now});
 const w=new Watcher({runtime:f.dir,now:f.now,env:{}});w.proxyProbe=async()=>({configured:false,ok:true});
 t.after(()=>{w._brain?.close();w.db.close();});
 f.store.db.exec("CREATE TABLE activities(id INTEGER PRIMARY KEY,kind TEXT,device_id TEXT,state TEXT,created INTEGER,decided INTEGER)");
 f.store.db.prepare("INSERT INTO activities(kind,device_id,state,created) VALUES('follow',?,'approved',?)").run(A,NIGHT);
 const waitsFor=()=>brakeReport(f.store.db,f.now(),{devices:f.store.devices()}).stalled_approved_activities.by_device[A].blocked_by;
 const view=()=>new PhoneRecoveryLog(f.store).view({...f.store.devices().find(d=>d.id===A),connection_state:'offline'},false,null)?.reason;
 await f.hold.tick();
 await f.later(HOUR);await w.alerts(f.now());
 assert.deepEqual([f.health(A),view(),w.state.disconnected,w.state.alerts],['disconnected','CHARGE_HOLD',{},{}]);
 assert.equal(pacer.roleStatus(B).effective_role,'hot_standby','the standby stays put');
 assert.equal(waitsFor(),'charge_hold');
 f.returns=false;
 await f.later(3*HOUR);await w.alerts(f.now());
 assert.equal(view(),'PHONE_OFFLINE');
 assert.ok(w.state.disconnected[A],'now it is missing');
 assert.equal(waitsFor(),'unavailable');
 assert.equal(pacer.roleStatus(B).effective_role,'active');
});
test('the real sleep window of a phone is used',t=>{
 const f=fixture(t),pacer=new Pacer(f.store,loadProfile('human_v1'),{now:f.now});
 f.store.register({id:'android:c7dee0b3',kind:'android',serial:'c7dee0b3',capabilities:[]});
 const night=pacer.sleepWindow('android:c7dee0b3',Date.UTC(2026,11,23,18));   // 02:00 in Shanghai
 assert.ok(night&&night[1]-night[0]>3*HOUR&&night[1]-night[0]<7*HOUR);
 assert.equal(pacer.sleepWindow('android:c7dee0b3',Date.UTC(2026,11,23,7)),null);
});
