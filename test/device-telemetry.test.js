'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {PROBE,collect,parseProbe,parseThermal,warningsOf,writeAtomic,xhsCpu}=require('../tools/watcher/device_telemetry');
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

// ---- the charger, Wi-Fi, the screen and XHS (2026-12-24: the Redmi's loose charger, Wi-Fi off at 24 %) ----
const WINDOWS={xhs:'  mCurrentFocus=Window{1f u0 com.xingin.xhs/com.xingin.xhs.index.v2.IndexActivityV2}',home:'  mCurrentFocus=Window{2a u0 com.miui.home/com.miui.home.launcher.Launcher}'};
// By ARGS the list also shows the probe's own shell and grep, with the probe's text and its marks. XHS started after them.
const PROCESSES=['%CPU   PID ARGS',' 7.5 12345 com.xingin.xhs',' 3.0 30001 sh -c '+PROBE,' 1.0 30002 grep -E ARGS|com.xingin.xhs',' 0.4 30500 com.xingin.xhs:pushservice',' 9.0 30501 com.xingin.xhsother',' 2.0 30502 app_process /system/bin com.xingin.xhs'].join('\n');
const more=({supply={},wifi='Wi-Fi is enabled\nmWifiInfo SSID: "Office, 5G", BSSID: 02:00:00:00:00:00, MAC: 02:00:00:00:00:00, Supplicant state: COMPLETED, RSSI: -55, Link speed: 433Mbps',airplane='0',brightness='120',
 front=WINDOWS.home+'\nmWakefulness=Awake\n    mKeyguardShowing=false',ps=PROCESSES}={},base={})=>{
 const nodes={'battery/input_suspend':0,'usb/present':1,'usb/online':0,'usb/voltage_now':4000000,'usb/input_current_settled':50000,'battery/current_now':-350000,...supply};
 return probe({level:24,status:3,...base})+['=====',...Object.entries(nodes).map(([k,v])=>`${k}=${v}`),'=====',wifi,'=====',airplane,'=====',brightness,'=====',front,'=====',ps].join('\n')+'\n';
};
const unpowered=text=>text.replace('USB powered: true','USB powered: false');
test('the charger, Wi-Fi, the screen and the XHS process are read next to what was read before',()=>{
 const got=parseProbe(unpowered(more()));
 assert.deepEqual(got.battery,{level_pct:24,temp_c:31.2,voltage_mv:4050,input_max_ma:500,status:'discharging',health:'good',powered:false,
  charge_switch_suspended:false,usb_present:true,usb_online:false,vbus_mv:4000,input_settled_ma:50,current_ma:-350});
 assert.deepEqual(got.network,{wifi_enabled:true,ssid:'Office, 5G',rssi:-55,airplane_mode:0});
 assert.deepEqual(got.display,{wakefulness:'Awake',brightness:120,locked:false,xhs_foreground:false,foreground_activity:'com.miui.home/com.miui.home.launcher.Launcher'});
 assert.deepEqual(got.runtime,{xhs_bg_cpu_pct:7.9});
 assert.equal(got.stays_awake,false);assert.equal(got.uptime_s,86400);
 const other=parseProbe(more({supply:{'battery/input_suspend':1,'usb/voltage_now':5012,'usb/input_current_settled':500,'battery/current_now':120},airplane:'1',brightness:'null',
  wifi:'Wi-Fi is disabled\nmWifiInfo SSID: <unknown ssid>, BSSID: <none>, RSSI: -127',front:WINDOWS.xhs+'\nmWakefulness=Dozing\n    mKeyguardShowing=true',ps:'%CPU   PID ARGS'}));
 assert.deepEqual([other.battery.charge_switch_suspended,other.battery.vbus_mv,other.battery.input_settled_ma,other.battery.current_ma],[true,5012,500,120],'some kernels count in thousandths');
 assert.deepEqual(other.network,{wifi_enabled:false,ssid:null,rssi:null,airplane_mode:1});
 assert.deepEqual(other.display,{wakefulness:'Dozing',brightness:null,locked:true,xhs_foreground:true,foreground_activity:'com.xingin.xhs/com.xingin.xhs.index.v2.IndexActivityV2'});
 assert.equal(other.runtime.xhs_bg_cpu_pct,0,'XHS does not run');
 assert.equal(parseProbe(more({wifi:'Wi-Fi is enabled\nmWifiInfo SSID: Plain, BSSID: 02:00'})).network.ssid,'Plain','Android 9 writes no quotes');
});
// toybox cuts a process NAME to 15 characters: "com.xingin.xhs:" for every child process.
test('the CPU of XHS is counted by the full command line of each process, wherever it stands in the list',()=>{
 for(const [line,cpu] of [['  7.5 12345 com.xingin.xhs',7.5],['7.5 1 com.xingin.xhs:pushservice',7.5],[' 7.5 12 com.xingin.xhs --flag value',7.5],['  7.5 12 com.xingin.xhs   ',7.5],['  7 12 com.xingin.xhs:p1 -x',7],
  [' 9.0 12 com.xingin.xhsother',0],[' 9.0 12 sh -c am force-stop com.xingin.xhs',0],[' 9.0 12 /system/bin/sh com.xingin.xhs',0],[' 9.0 com.xingin.xhs',0]])assert.equal(xhsCpu('%CPU   PID ARGS\n'+line+'\n'),cpu,line);
 assert.equal(xhsCpu(' 1.5 1 com.xingin.xhs\n 2.0 2 com.xingin.xhs:pushservice'),3.5);assert.equal(xhsCpu(' \n'),null);
 const {SHELL}=require('../tools/brain/red_lines');
 assert.equal(SHELL.xhsProcessRead,'ps -A -o pcpu,pid,args');assert.ok(PROBE.includes('ps -A -o pcpu,pid,args | grep -E "ARGS|com.xingin.xhs"'));assert.doesNotMatch(PROBE+SHELL.xhsProcessRead,/pid,name/);
});
test('what a phone does not have or does not say is null, and costs nothing else',()=>{
 const got=parseProbe(more({supply:Object.fromEntries(['battery/input_suspend','usb/present','usb/online','usb/voltage_now','usb/input_current_settled','battery/current_now'].map(k=>[k,''])),
  wifi:'',airplane:'null',brightness:'',front:'mCurrentFocus=null',ps:''}));
 assert.equal(got.battery.level_pct,24);
 for(const [name,value] of Object.entries({...got.network,...got.display,...got.runtime,s:got.battery.charge_switch_suspended,p:got.battery.usb_present,o:got.battery.usb_online,v:got.battery.vbus_mv,i:got.battery.input_settled_ma}))assert.equal(value,null,name);
 // adb of the old protocol mixes the error text into the output.
 assert.equal(parseProbe(more().replace('usb/online=0','cat: /sys/class/power_supply/usb/online: Permission denied\nusb/online=')).battery.usb_online,null);
 // Nothing of it for a file written before.
 assert.deepEqual(Object.keys(parseProbe(probe())).sort(),['battery','data_free_pct','mem_available_pct','stays_awake','thermal','uptime_s']);
});
test('a charger that gives nothing, and Wi-Fi that is off, are named; what we or a person switched off is not',()=>{
 const of=(options={},base={})=>warningsOf({connection:'device',...parseProbe(unpowered(more(options,base))),data_free_pct:50}).filter(w=>!/^BATTERY/.test(w));
 assert.deepEqual(of(),['USB_VBUS_SAG','POWER_DISCHARGING_ON_USB']);
 assert.deepEqual(of({supply:{'battery/input_suspend':1}}),[],'our own switch');
 assert.deepEqual(of({supply:{'battery/input_suspend':''}}),['USB_VBUS_SAG','POWER_DISCHARGING_ON_USB'],'an unreadable switch excuses nothing');
 assert.deepEqual(of({supply:{'usb/voltage_now':4500000}}),['POWER_DISCHARGING_ON_USB']);
 assert.deepEqual(of({supply:{'usb/online':1,'usb/voltage_now':4900000}},{status:2}),[]);
 assert.deepEqual(of({supply:{'usb/present':0,'usb/voltage_now':0}}),[],'unplugged is not a bad charger');
 const wifi='Wi-Fi is disabled';
 assert.deepEqual(of({wifi,supply:{'usb/present':0}}),['WIFI_DISABLED']);
 assert.deepEqual(of({wifi,airplane:'1',supply:{'usb/present':0}}),[]);
 assert.deepEqual(of({wifi,airplane:'null',supply:{'usb/present':0}}),[],'not known to be off by itself');
});
test('the charger nodes are read as root only when the shell may not, and a phone without root keeps the rest',async()=>{
 const closed=more({supply:{'battery/input_suspend':'','usb/online':''}}),calls=[];
 const pass=async root=>{calls.length=0;return (await collect({listening:async()=>true,now:NOW,execute:async(_bin,args)=>{
  if(args[0]==='devices')return {stdout:'List of devices attached\ns1 device usb:3-1\n'};
  calls.push(args[3]);if(!args[3].startsWith('su -c '))return {stdout:closed};
  if(!root)throw Error('su: not found');return {stdout:root};}})).devices.s1;};
 let got=await pass('battery/input_suspend=1\nusb/online=1\nusb/voltage_now=\n');
 assert.deepEqual([got.battery.charge_switch_suspended,got.battery.usb_online,got.battery.vbus_mv,got.error],[true,true,4000,undefined]);
 assert.equal(calls.length,2);assert.doesNotMatch(calls[1],/>|echo [01]\b|input |settings|kill/,'root reads too, and does nothing else');
 got=await pass(null);
 assert.deepEqual([got.battery.charge_switch_suspended,got.battery.level_pct,got.network.ssid,got.error],[null,24,'Office, 5G',undefined]);
 assert.doesNotMatch(PROBE,/\bsu\b|input |am |pm |settings put|>/);assert.match(PROBE,/; true$/,'an empty grep at the end is no failed probe');
});
