'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {collect,parseProbe,parseThermal,warningsOf,writeAtomic}=require('../tools/watcher/device_telemetry');
const {readTelemetry,STALE_MS}=require('../service/device_telemetry_view');
const {Store}=require('../service/store'),{createServer}=require('../service/server');
const NOW=Date.parse('2026-12-22T03:00:00Z');
const temp=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'telemetry-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
const probe=({level=63,tempTenths=312,mv=4050,status=2,timeout=1800000}={})=>`Current Battery Service state:
  AC powered: false
  USB powered: true
  Max charging current: 500000
  Max charging voltage: 5000000
  status: ${status}
  health: 2
  level: ${level}
  voltage: ${mv}
  temperature: ${tempTenths}
=====
Thermal Status: 1
Cached temperatures:
	Temperature{mValue=99.0, mType=0, mName=CPU, mStatus=0}
Current temperatures from HAL:
	Temperature{mValue=41.5, mType=0, mName=CPU0, mStatus=0}
	Temperature{mValue=44.0, mType=0, mName=CPU1, mStatus=0}
	Temperature{mValue=33.2, mType=3, mName=SKIN, mStatus=0}
Current cooling devices from HAL:
	CoolingDevice{mValue=0, mType=2, mName=thermal-cpufreq-0}
=====
86400.12 500000.00
=====
Filesystem     1K-blocks     Used Available Use% Mounted on
/dev/block/dm-5 100000000 95000000   5000000  95% /data
=====
MemTotal:        8000000 kB
MemFree:          200000 kB
MemAvailable:    2000000 kB
=====
${timeout}
`;
test('one probe is parsed into battery, temperature, storage and memory',()=>{
 const got=parseProbe(probe());
 assert.deepEqual(got.battery,{level_pct:63,temp_c:31.2,voltage_mv:4050,input_max_ma:500,status:'charging',health:'good',powered:true});
 assert.deepEqual(got.thermal,{status:1,cpu_c:44,skin_c:33.2});
 assert.equal(got.uptime_s,86400);assert.equal(got.data_free_pct,5);assert.equal(got.mem_available_pct,25);
 assert.deepEqual(parseThermal(''),{status:null,cpu_c:null,skin_c:null});
 assert.equal(parseProbe('').battery.level_pct,null);
 // Without USB power the screen stays on only by its own timeout: 30 minutes on the OPPO, "never" is 2147483647.
 assert.deepEqual([1800000,60000,86400000,2147483647,'null',''].map(timeout=>parseProbe(probe({timeout})).stays_awake),[false,false,true,true,false,false]);
});
test('a phone on USB that does not charge is named only when it has little left',()=>{
 const of=options=>warningsOf({connection:'device',...parseProbe(probe(options)),data_free_pct:50});
 assert.deepEqual(of({level:25,status:4}),['BATTERY_NOT_CHARGING'],'the Redmi on 12-23');
 assert.deepEqual(of({level:12,status:3}),['BATTERY_LOW','BATTERY_NOT_CHARGING']);
 assert.deepEqual(of({level:25,status:2}),[]);
 assert.deepEqual(of({level:60,status:4}),[],'our own range keeps it from charging');
});
test('a pass covers healthy, hot, offline, failing and absent phones',async t=>{
 const sysfs=temp(t);
 for(const [port,control] of [['3-1','on'],['3-2.4','auto']]){
  fs.mkdirSync(path.join(sysfs,port,'power'),{recursive:true});fs.writeFileSync(path.join(sysfs,port,'speed'),'480\n');fs.writeFileSync(path.join(sysfs,port,'power/control'),control+'\n');
 }
 const calls=[],execute=async(_bin,args)=>{
  calls.push(args);
  if(args[0]==='devices')return {stdout:'List of devices attached\nok1 device usb:3-1 product:a model:A transport_id:1\nhot1 device usb:3-2.4 model:B transport_id:2\noff1 offline usb:3-9 transport_id:3\nbad1 device usb:3-1 transport_id:4\n\n'};
  if(args[1]==='bad1')throw Object.assign(Error('x'),{killed:true});
  return {stdout:args[1]==='hot1'?probe({tempTenths:425,mv:4306,level:100}):probe()};
 };
 const iso=ms=>new Date(NOW-ms).toISOString();
 const previous={devices:{gone1:{last_seen:iso(3600000)},old1:{last_seen:iso(30*86400000)}}};
 const out=await collect({previous,execute,listening:async()=>true,sysfs,now:NOW});
 assert.deepEqual(Object.keys(out.devices).sort(),['bad1','gone1','hot1','off1','ok1']);
 assert.deepEqual(out.devices.ok1.usb,{port:'3-1',speed_mbps:480,autosuspend_off:true});
 assert.deepEqual(out.devices.ok1.warnings,['STORAGE_LOW']);
 assert.deepEqual(out.devices.hot1.warnings,['USB_AUTOSUSPEND_ON','BATTERY_CRITICAL_HEAT','BATTERY_HIGH_VOLTAGE','STORAGE_LOW']);
 assert.deepEqual(out.devices.off1.warnings,['NOT_CONNECTED']);
 assert.equal(out.devices.bad1.error,'PROBE_TIMEOUT');
 assert.equal(out.devices.gone1.connection,'absent');assert.equal(out.devices.gone1.last_seen,iso(3600000));
 assert.ok(!calls.some(args=>args.includes('off1')),'an offline phone is not probed');
 const shell=calls.filter(args=>args[2]==='shell').map(args=>args[3]).join('\n');
 assert.doesNotMatch(shell,/\bsu\b|input |am |pm |settings put|>/,'the probe only reads');
});
test('with no adb server the pass never runs adb and keeps the old entries',async()=>{
 const previous={devices:{s1:{collected_at:'2026-12-22T02:00:00.000Z',connection:'device'}}};
 const out=await collect({previous,listening:async()=>false,execute:async()=>assert.fail('adb would start its own server'),now:NOW});
 assert.equal(out.adb_server,'down');assert.deepEqual(out.devices,previous.devices);
});
test('the reader marks old entries stale and survives a missing or broken file',t=>{
 const file=path.join(temp(t),'watcher','t.json');
 assert.deepEqual(readTelemetry(file),{});
 writeAtomic(file,{devices:{a:{collected_at:new Date(NOW-60000).toISOString()},b:{collected_at:new Date(NOW-STALE_MS-1).toISOString()},c:{}}});
 assert.equal(fs.statSync(file).mode&0o777,0o600);assert.deepEqual(fs.readdirSync(path.dirname(file)),['t.json']);
 const got=readTelemetry(file,{now:NOW});
 assert.deepEqual([got.a.age_s,got.a.stale,got.b.stale,got.c.stale],[60,false,true,true]);
 fs.writeFileSync(file,'{broken');assert.deepEqual(readTelemetry(file),{});
});
test('/v1/devices shows telemetry on phones only, and null when there is none',async t=>{
 const file=path.join(temp(t),'device-telemetry.json'),token='telemetry-test-token-not-a-real-credential';
 const store=new Store();store.now=()=>NOW;
 for(const serial of ['s1','s2'])store.register({id:'android:'+serial,serial,kind:'android',capabilities:[]});
 store.register({id:'web:xhs:default',kind:'web',capabilities:[]});
 const server=createServer({store,token,telemetryFile:file});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));store.close();});
 const list=async()=>{const r=await fetch('http://127.0.0.1:'+server.address().port+'/v1/devices',{headers:{authorization:'Bearer '+token}});assert.equal(r.status,200);return Object.fromEntries((await r.json()).devices.map(d=>[d.id,d]));};
 assert.equal((await list())['android:s1'].telemetry,null);
 writeAtomic(file,{devices:{s1:{collected_at:new Date(NOW).toISOString(),battery:{level_pct:60}}}});
 const got=await list();
 assert.equal(got['android:s1'].telemetry.battery.level_pct,60);assert.equal(got['android:s1'].telemetry.stale,false);
 assert.equal(got['android:s2'].telemetry,null);assert.ok(!('telemetry' in got['web:xhs:default']));
});
