'use strict';
// A phone whose USB link drops under a running item (the Redmi's loose plug, a hub that blinks): the item fails
// like one whose App ended, and three of those used to rest the phone for the day.
const test=require('node:test'),assert=require('node:assert/strict');
const {Store}=require('../service/store');
const {DeviceInventory}=require('../service/device_inventory');
const {ConnectionRecovery}=require('../service/connection_recovery');
const {isUsbTransportBlip,appEnds,USB_BLIP_CODES}=require('../service/failure_codes');

const MIN=60000,HOUR=60*MIN,NOON=Date.parse('2026-12-24T12:00:00+08:00'),PHONE='android:s1',OTHER='android:s2';

function world(t,{verifyIdle=async()=>{},finishCleanup=async()=>{}}={}){
 let now=NOON;const store=new Store(':memory:',{now:()=>now,leaseMs:HOUR});
 for(const id of [PHONE,OTHER])store.register({id,kind:'android',serial:id.slice(8),capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 const adb={s1:'device',s2:'device'},commands=[];
 const inventory=new DeviceInventory(store,{execute:async()=>({stdout:'List of devices attached\n'+Object.entries(adb).filter(([,s])=>s).map(([s,state])=>s+' '+state+'\n').join('')})});
 const gateway={beforeCommand(){},drain:async()=>{},recoveryFaults:new Set(),recoverDevice:(id,proof)=>store.recoverDevice(id,proof),
  executeTrusted:async(lease,command)=>{store.assertLease(lease);commands.push([command.serial,...command.args].join(' '));adb[command.serial]='device';}};
 const recovery=new ConnectionRecovery(store,gateway,inventory,{sleep:async()=>{now+=800;},verifyIdle,finishCleanup});
 t.after(async()=>{await recovery.close();store.close();});
 let n=0;
 const w={store,adb,inventory,recovery,commands,now:()=>now,pass:ms=>{now+=ms;},device:(id=PHONE)=>store.devices().find(d=>d.id===id),
  events:type=>store.db.prepare('SELECT payload FROM events WHERE type=? ORDER BY seq').all(type).map(e=>JSON.parse(e.payload)),
  // One item of this phone that fails with `code`; with `drop` its USB link went away at that moment.
  async lose(code,{drop=false,diagnostics}={}){
   await inventory.refresh();
   store.submit({schema_version:'crawler.request.v1',idempotency_key:'k'+n++,platform:'xiaohongshu',operation:'profile.posts',targets:[{user_id:String(n).padStart(24,'a')}],routing:{device_ids:[PHONE]}});
   const claim=store.claim({deviceIds:[PHONE]});assert.ok(claim,'the phone took the item');now+=20000;
   if(drop)adb.s1=null;
   store.fail(claim,{code,scope:'device',...(diagnostics?{diagnostics}:{})});
   now+=3000;await inventory.refresh();now+=5000;await inventory.refresh();
   adb.s1='device';now+=5000;await inventory.refresh();now+=5000;await inventory.refresh();
   assert.equal(w.device().health,'unavailable');
  },
  due(){recovery.uiChecked.clear();return recovery.uiMissDue(w.device());},
  async repaired(){now+=10*MIN;assert.ok(w.due(),'due for a repair');recovery.uiChecked.clear();recovery.tick();await recovery.pending.get(PHONE);return w.device().health;},
 };
 return w;
}

test('a drop within 15 seconds of the failure, before or after it, is a blip; of this phone only',t=>{
 const w=world(t),at=(ms,present,device_id=PHONE)=>w.store.db.prepare('INSERT INTO events(request_id,type,payload,created) VALUES (NULL,?,?,?)').run('device.presence',JSON.stringify({device_id,present}),NOON+ms);
 const is=ms=>isUsbTransportBlip(w.store.db,PHONE,NOON+ms);
 assert.equal(is(0),false,'no event at all');
 at(-60000,false);at(-50000,true);at(0,true);at(0,false,OTHER);at(100000,false);
 assert.deepEqual([-60000,-45000,-44999,0,84999,85000,100000,115000,115001].map(is),[true,true,false,false,false,true,true,true,false]);
 for(const nothing of [undefined,null,NaN])assert.equal(is(nothing-NOON),false);
 // A busy phone writes thousands of events a day; the look ends where the window does.
 for(let i=0;i<1200;i++)w.store.db.prepare('INSERT INTO events(request_id,type,payload,created) VALUES (NULL,?,?,?)').run('lease.acquired',JSON.stringify({device_id:PHONE}),NOON+200000+i);
 assert.deepEqual([is(100000),is(200000)],[true,false]);
 assert.deepEqual([...USB_BLIP_CODES].sort(),['ADB_COMMAND_FAILED','DEVICE_UNAVAILABLE','OBSERVER_DETACHED']);
});

test('an observer that went with the USB link is no App that ended; every other end still counts',async t=>{
 const w=world(t),count=()=>appEnds(w.store.db,PHONE,NOON-HOUR);
 await w.lose('OBSERVER_DETACHED',{drop:true});assert.equal(count(),0);
 assert.equal(await w.repaired(),'ready');
 await w.lose('OBSERVER_DETACHED');assert.equal(count(),1);
 assert.equal(await w.repaired(),'ready');
 await w.lose('APP_NOT_READY',{drop:true});assert.equal(count(),2,'the App itself was not there');
 assert.equal(w.store.appEnds(PHONE,NOON-HOUR),2,'the store asks the same');
});

test('blips neither rest the phone for the day nor use up its six repairs',async t=>{
 const w=world(t);
 for(let i=0;i<8;i++){
  await w.lose(i%2?'OBSERVER_DETACHED':'ADB_COMMAND_FAILED',{drop:true});
  assert.equal(await w.repaired(),'ready','blip '+i);
 }
 assert.deepEqual(w.events('device.day_rest'),[]);
 const verified=w.events('device.connection_verified').filter(e=>e.auto==='ui_miss');
 assert.equal(verified.length,8);assert.ok(verified.every(e=>e.healthy&&e.usb_blip===true));
 // Six real misses of the screen do use them up, and the seventh waits for a person.
 for(let i=0;i<6;i++){await w.lose('SEARCH_CONTROL_UNAVAILABLE');assert.equal(await w.repaired(),'ready','miss '+i);}
 assert.ok(w.events('device.connection_verified').slice(-6).every(e=>!('usb_blip' in e)));
 await w.lose('SEARCH_CONTROL_UNAVAILABLE');w.pass(10*MIN);assert.equal(w.due(),null);
 w.store.db.prepare("UPDATE devices SET health='ready' WHERE id=?").run(PHONE);
 await w.lose('ADB_COMMAND_FAILED',{drop:true});
 assert.equal(await w.repaired(),'ready','a blip needs no person, whatever the day had before');
});

test('three Apps that really ended still rest the phone until the next morning',async t=>{
 const w=world(t);
 for(let i=0;i<2;i++){await w.lose('APP_MAIN_PROCESS_MISMATCH');assert.equal(await w.repaired(),'ready');}
 await w.lose('OBSERVER_DETACHED');w.pass(10*MIN);
 assert.equal(w.due(),null);assert.equal(w.events('device.day_rest').length,1);
});

test('a phone that comes back from offline is cleaned up under the repair lease, also when it was never isolated',async t=>{
 const cleaned=[];let w;
 w=world(t,{finishCleanup:async(id,lease)=>{assert.equal(w.store.assertLease(lease).owner,'local:connection-repair');cleaned.push(id);throw Error('no server left');}});
 await w.inventory.refresh();
 w.adb.s1='offline';await w.inventory.refresh();await w.inventory.refresh();
 assert.equal(w.device().health,'disconnected');
 w.recovery.tick();
 assert.deepEqual(await w.recovery.pending.get(PHONE),{connection_state:'device',health:'ready',capabilities:1},'in service at once: the repair has it in hand');
 assert.deepEqual([cleaned,w.commands],[[PHONE],['s1 reconnect']],'a cleanup that fails stops nothing');
 assert.equal(w.device(OTHER).health,'ready');assert.equal(w.device().owner,null);
 // It was there all the time: its observer is alive and stays.
 await w.recovery.repair(PHONE);assert.equal(cleaned.length,1);
 // Its item failed while it was gone for a moment, and it is back by itself: the screen is checked, nothing more.
 await w.lose('ADB_COMMAND_FAILED',{drop:true});assert.equal(await w.repaired(),'ready');assert.equal(cleaned.length,1);
});
