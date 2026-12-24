'use strict';
const test=require('node:test'),assert=require('node:assert/strict');const {Store}=require('../service/store'),{DeviceInventory}=require('../service/device_inventory');
test('discovery registers physical devices without claiming collection capabilities',async t=>{
 const s=new Store();t.after(()=>s.close());const inventory=new DeviceInventory(s,{execute:async()=>({stdout:'List of devices attached\ns1 device product:p model:Phone\ns2 unauthorized model:Locked\n'})});
 await inventory.refresh();const devices=s.devices();assert.equal(devices.length,1);assert.equal(devices[0].serial,'s1');assert.deepEqual(devices[0].capabilities,[]);assert.equal(inventory.describe(devices[0]).connection_state,'device');
});
test('reconnect restores connection state but never clears quarantine or platform faults',async t=>{
 const s=new Store();t.after(()=>s.close());s.register({id:'p',serial:'s1',kind:'android',capabilities:[]});let online=false;
 const inventory=new DeviceInventory(s,{execute:async()=>({stdout:'List of devices attached\n'+(online?'s1 device model:Phone\n':'')})});
 await inventory.refresh();assert.equal(s.devices()[0].health,'disconnected');s.db.prepare('UPDATE devices SET quarantined=1,faults=? WHERE id=?').run(JSON.stringify({xiaohongshu:'LOGIN_REQUIRED'}),'p');
 online=true;await inventory.refresh();const device=s.devices()[0];assert.equal(device.quarantined,1);assert.equal(device.faults.xiaohongshu,'LOGIN_REQUIRED');assert.equal(inventory.describe(device).connection_state,'device');
});
test('busy devices are refreshed without registration replacing their lease',async t=>{
 const s=new Store();t.after(()=>s.close());s.register({id:'p',serial:'s1',kind:'android',capabilities:[]});const lease=s.externalLease('p','test');
 const inventory=new DeviceInventory(s,{execute:async()=>({stdout:'List of devices attached\ns1 device model:Phone\n'})});await inventory.refresh();assert.equal(s.assertLease(lease).token,lease.token);
});

// The Redmi's plug drops the phone for seconds, up to 30 times a day.
const adbOf=()=>{const phones=new Set(['s1']);const adb={phones,fails:false,execute:async()=>{if(adb.fails)throw Error('adb');return {stdout:'List of devices attached\n'+[...phones].map(s=>s+' device model:Phone\n').join('')};}};return adb;};
const drops=s=>s.db.prepare("SELECT payload FROM events WHERE type='device.presence' ORDER BY seq").all().map(e=>JSON.parse(e.payload).present);
test('a phone changes its presence only when two looks in a row say so, in both directions',async t=>{
 const s=new Store();t.after(()=>s.close());const adb=adbOf(),inventory=new DeviceInventory(s,{execute:adb.execute}),health=()=>s.devices().find(d=>d.serial==='s1').health;
 const look=async there=>{there?adb.phones.add('s1'):adb.phones.delete('s1');await inventory.refresh();return [health(),inventory.describe(s.devices()[0]).connection_state];};
 assert.deepEqual(await look(true),['ready','device']);
 for(let i=0;i<5;i++){assert.deepEqual(await look(false),['ready','offline'],'what adb shows is still told as it is');assert.deepEqual(await look(true),['ready','device']);}
 assert.deepEqual(drops(s),[],'gone for one look is no event');
 await look(false);assert.deepEqual(await look(false),['disconnected','offline']);
 for(let i=0;i<5;i++){assert.deepEqual(await look(true),['disconnected','device']);assert.equal((await look(false))[0],'disconnected');}
 await look(true);assert.equal((await look(true))[0],'ready');
 assert.deepEqual(drops(s),[false,true]);
});
test('a look without an answer from adb counts for nothing, and the count goes on after it',async t=>{
 const s=new Store();t.after(()=>s.close());const adb=adbOf(),inventory=new DeviceInventory(s,{execute:adb.execute}),health=()=>s.devices()[0].health;
 await inventory.refresh();adb.phones.clear();
 for(let i=0;i<4;i++){adb.fails=true;await inventory.refresh();assert.equal(health(),'ready');}
 adb.fails=false;await inventory.refresh();assert.equal(health(),'ready');
 adb.fails=true;await inventory.refresh();adb.fails=false;await inventory.refresh();assert.equal(health(),'disconnected');
});
test('a new phone is there at first sight, the threshold is an option, and a health set elsewhere is put right again',async t=>{
 const s=new Store();t.after(()=>s.close());const adb=adbOf(),inventory=new DeviceInventory(s,{execute:adb.execute,presenceThreshold:1});
 await inventory.refresh();adb.phones.add('s2');await inventory.refresh();
 assert.deepEqual(s.devices().map(d=>[d.serial,d.health]),[['s1','ready'],['s2','ready']]);
 adb.phones.delete('s2');await inventory.refresh();assert.equal(s.devices()[1].health,'disconnected','one look is enough here');
 s.db.prepare("UPDATE devices SET health='ready' WHERE serial='s2'").run();await inventory.refresh();assert.equal(s.devices()[1].health,'disconnected');
 for(const presenceThreshold of [0,-1,1.5,'2'])assert.throws(()=>new DeviceInventory(s,{presenceThreshold}),{code:'INVALID_PRESENCE_THRESHOLD'});
});
test('a phone that a failed item put out of service has each drop noted, and stays out',async t=>{
 const s=new Store();t.after(()=>s.close());const adb=adbOf(),inventory=new DeviceInventory(s,{execute:adb.execute});
 await inventory.refresh();s.db.prepare("UPDATE devices SET health='unavailable'").run();
 adb.phones.clear();await inventory.refresh();await inventory.refresh();adb.phones.add('s1');await inventory.refresh();await inventory.refresh();
 assert.deepEqual(drops(s),[false,true]);assert.equal(s.devices()[0].health,'unavailable');
 // Gone for one look, its item fails, and it is back at the next one: that look counted for nothing until then.
 s.db.prepare("UPDATE devices SET health='ready'").run();await inventory.refresh();
 adb.phones.clear();await inventory.refresh();assert.equal(drops(s).length,2);
 s.db.prepare("UPDATE devices SET health='unavailable'").run();adb.phones.add('s1');await inventory.refresh();await inventory.refresh();
 assert.deepEqual(drops(s),[false,true,false,true]);
});
