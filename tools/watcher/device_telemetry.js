'use strict';
// One read-only hardware pass over the phones on USB, every 5 minutes
// (deploy/systemd/crawler-device-telemetry.timer). Writes
// runtime/watcher/device-telemetry.json; /v1/devices shows it as `telemetry`.
// It only reads: dumpsys, /proc, the charger's sysfs nodes, settings, the process list and the host's USB
// state. No input, no App; root only to read the charger nodes on a build that keeps them from the shell.
const fs=require('node:fs'),net=require('node:net'),path=require('node:path');
const {promisify}=require('node:util');
const run=promisify(require('node:child_process').execFile);
const {parseDevices}=require('../../service/device_inventory');
const {isLocked}=require('../../adapters/xhs-phone/screen');
const {POWER_RULES}=require('../brain/phone_power_fsm');

const KEEP_ABSENT_MS=7*86400000;
// hot, full, empty and stuck are followed over time in battery_care.js; one reading here is only a sign.
const LIMITS={hot_c:38,critical_c:42,high_mv:4300,low_pct:15,must_charge_pct:30,data_free_pct:10};
const MARK='=====';
// Android says "USB powered" or not. Why not is in these nodes: our own switch (input_suspend), or a charger
// that is plugged in and gives nothing (the Redmi: present 1, online 0, 4000 mV, 50 mA). One "name=value" line
// for each; a node that is missing or closed leaves its value empty.
const SUPPLY=['battery/input_suspend','usb/present','usb/online','usb/voltage_now','usb/input_current_settled','battery/current_now'];
const READ_SUPPLY=`for f in ${SUPPLY.join(' ')}; do echo "$f=$(cat /sys/class/power_supply/$f)"; done`;
const ROOT_SUPPLY=`su -c '${READ_SUPPLY}'`;
// The big dumps are cut down on the phone. The last command decides the exit code, and an empty grep is no failure.
const PROBE=['dumpsys battery','dumpsys thermalservice','cat /proc/uptime','df -k /data','cat /proc/meminfo','settings get system screen_off_timeout',
 READ_SUPPLY,'dumpsys wifi | grep -m 4 -E "^Wi-Fi is |mWifiInfo "','settings get global airplane_mode_on','settings get system screen_brightness',
 'dumpsys window | grep -m 2 -E "mCurrentFocus=|mFocusedApp="; dumpsys power | grep -m 1 mWakefulness=; dumpsys activity activities | grep -m 1 KeyguardShowing=',
 'ps -A -o pcpu,pid,args | grep -E "ARGS|com.xingin.xhs"'].join(`; echo ${MARK}; `)+'; true';
// "Stay awake while charging" ends when Android sees no power. Then only a screen timeout of a day or more
// keeps the screen on; with a shorter one the phone goes dark, and with a PIN it locks.
const staysAwake=timeout=>Number(String(timeout).trim())>=86400000;
const HEALTH={1:'unknown',2:'good',3:'overheat',4:'dead',5:'over_voltage',6:'failure',7:'cold'};
const STATUS={1:'unknown',2:'charging',3:'discharging',4:'not_charging',5:'full'};
const number=(text,pattern)=>{const m=pattern.exec(text);return m?Number(m[1]):null;};

function parseBattery(text){
 const level=number(text,/^\s*level:\s*(\d+)/m),temp=number(text,/^\s*temperature:\s*(-?\d+)/m),input=number(text,/^\s*Max charging current:\s*(\d+)/m);
 return {level_pct:level,temp_c:temp===null?null:temp/10,voltage_mv:number(text,/^\s*voltage:\s*(\d+)/m),input_max_ma:input===null?null:Math.round(input/1000),
  status:STATUS[number(text,/^\s*status:\s*(\d+)/m)]||null,health:HEALTH[number(text,/^\s*health:\s*(\d+)/m)]||null,
  powered:/^\s*(?:AC|USB|Wireless|Dock) powered:\s*true/m.test(text)};
}
// The live HAL section only: the cached section above it can be hours old.
function parseThermal(text){
 const live=text.split('Current temperatures from HAL:')[1]?.split(/\n\S/)[0]||'';
 const max=type=>{const values=[...live.matchAll(/mValue=(-?[\d.]+), mType=(\d+)/g)].filter(m=>Number(m[2])===type).map(m=>Number(m[1]));return values.length?Math.max(...values):null;};
 return {status:number(text,/Thermal Status:\s*(\d+)/),cpu_c:max(0),skin_c:max(3)};
}
// Microvolts and microamperes on most kernels, thousandths of that on some.
const milli=(value,micro)=>value===null?null:Math.abs(value)>=micro?Math.round(value/1000):value;
function parseSupply(text){
 const read=Object.fromEntries([...text.matchAll(/^(\w+\/\w+)=\s*(-?\d+)\s*$/gm)].map(m=>[m[1],Number(m[2])]));
 const of=name=>read[name]??null,flag=name=>of(name)===null?null:of(name)>0;
 return {charge_switch_suspended:flag('battery/input_suspend'),usb_present:flag('usb/present'),usb_online:flag('usb/online'),
  vbus_mv:milli(of('usb/voltage_now'),100000),input_settled_ma:milli(of('usb/input_current_settled'),10000),current_ma:milli(of('battery/current_now'),20000)};
}
function parseWifi(text){
 const on=/^\s*Wi-Fi is (enabl|disabl)/m.exec(text),info=/mWifiInfo .*/.exec(text)?.[0]||'';
 const ssid=/\bSSID: ("?)(.*?)\1, BSSID:/.exec(info)?.[2]||null,rssi=number(info,/\bRSSI: (-?\d+)/);
 return {wifi_enabled:on?on[1]==='enabl':null,ssid:ssid&&/^<.*>$/.test(ssid)?null:ssid,rssi:rssi!==null&&rssi>-127?rssi:null};
}
// Is XHS the window in front? Null when the phone did not say.
function foregroundActivity(text){
 const window=/mCurrentFocus=(?!null)(.*)/.exec(text)?.[1]||/mFocusedApp=(?!null)(.*)/.exec(text)?.[1];
 const m=window&&/\b([a-zA-Z0-9_.]+\/[a-zA-Z0-9_.$]+)\b/.exec(window);
 return m?m[1]:null;
}
function xhsInFront(text){
 const window=/mCurrentFocus=(?!null)(.*)/.exec(text)?.[1]||/mFocusedApp=(?!null)(.*)/.exec(text)?.[1];
 return window?/\bcom\.xingin\.xhs\//.test(window):null;
}
// CPU share of all XHS processes together; null when there is no process list at all. By ARGS, as in phone_idle.js: a
// process name is cut to 15 characters on Android, and "com.xingin.xhs:pushservice" no longer says which one it is.
function xhsCpu(text){
 if(!/\S/.test(text))return null;
 return Math.round([...text.matchAll(/^\s*([\d.]+)\s+\d+\s+com\.xingin\.xhs(?::\S+)?(?:\s|$)/gm)].reduce((sum,m)=>sum+Number(m[1]),0)*10)/10;
}
function parseProbe(stdout){
 // The process list comes last and shows the shell of this very probe with all its text, marks included.
 const [battery='',thermal='',uptime='',df='',mem='',screen='',supply,wifi,airplane='',brightness='',front='',...processes]=stdout.replace(/\r/g,'').split(MARK);
 const disk=df.trim().split('\n').at(-1).trim().split(/\s+/),total=Number(disk[1]),free=Number(disk[3]);
 const memTotal=number(mem,/MemTotal:\s*(\d+)/),memFree=number(mem,/MemAvailable:\s*(\d+)/);
 return {battery:{...parseBattery(battery),...(supply===undefined?{}:parseSupply(supply))},thermal:parseThermal(thermal),uptime_s:number(uptime,/^\s*(\d+)/),
  data_free_pct:total>0&&Number.isFinite(free)?Math.round(free/total*100):null,
  mem_available_pct:memTotal&&memFree!==null?Math.round(memFree/memTotal*100):null,stays_awake:staysAwake(screen),
  ...(wifi===undefined?{}:{network:{...parseWifi(wifi),airplane_mode:number(airplane,/^\s*([01])\s*$/)},
   display:{wakefulness:/mWakefulness=(\w+)/.exec(front)?.[1]||null,brightness:number(brightness,/^\s*(\d+)\s*$/),
    locked:/KeyguardShowing=/.test(front)?isLocked(front):null,xhs_foreground:xhsInFront(front),foreground_activity:foregroundActivity(front)},
   runtime:{xhs_bg_cpu_pct:xhsCpu(processes.join(MARK))}})};
}
// `adb devices -l` names the port ("usb:3-2.1"), which is also the sysfs directory.
function usbPorts(stdout){
 const ports={};
 for(const line of stdout.split('\n')){const m=/^(\S+)\s+.*\busb:(\d+-[\d.]+)/.exec(line);if(m)ports[m[1]]=m[2];}
 return ports;
}
function readUsb(port,sysfs='/sys/bus/usb/devices'){
 if(!port)return null;
 const read=name=>{try{return fs.readFileSync(path.join(sysfs,port,name),'utf8').trim();}catch{return null;}};
 const speed=read('speed');
 return {port,speed_mbps:speed===null?null:Number(speed),autosuspend_off:(c=>c===null?null:c==='on')(read('power/control'))};
}
function warningsOf({connection,usb,battery,thermal,data_free_pct,network}){
 const out=[],b=battery||{};
 if(connection!=='device')out.push('NOT_CONNECTED');
 if(usb?.autosuspend_off===false)out.push('USB_AUTOSUSPEND_ON');
 if(b.temp_c!=null&&b.temp_c>=LIMITS.critical_c)out.push('BATTERY_CRITICAL_HEAT');
 else if(b.temp_c!=null&&b.temp_c>=LIMITS.hot_c)out.push('BATTERY_HOT');
 if(b.voltage_mv!=null&&b.voltage_mv>=LIMITS.high_mv)out.push('BATTERY_HIGH_VOLTAGE');
 if(b.level_pct!=null&&b.level_pct<=LIMITS.low_pct)out.push('BATTERY_LOW');
 // On USB power, and all of it goes into running the phone (the Redmi on a 500 mA port, 12-23: 24-25% for hours).
 if(b.level_pct!=null&&b.level_pct<=LIMITS.must_charge_pct&&b.powered&&['not_charging','discharging'].includes(b.status))out.push('BATTERY_NOT_CHARGING');
 // A charger that is plugged in and does not charge. With our own switch off that is what we asked for.
 if(b.usb_present===true&&b.charge_switch_suspended!==true){
  if(b.usb_online===false&&b.vbus_mv!=null&&b.vbus_mv<POWER_RULES.vbus_low_mv)out.push('USB_VBUS_SAG');
  if(b.status==='discharging')out.push('POWER_DISCHARGING_ON_USB');
 }
 if(network?.wifi_enabled===false&&network.airplane_mode===0)out.push('WIFI_DISABLED');
 if(b.health&&!['good','unknown'].includes(b.health))out.push('BATTERY_HEALTH_'+b.health.toUpperCase());
 if(thermal?.status>=3)out.push('THERMAL_THROTTLING');
 if(data_free_pct!=null&&data_free_pct<LIMITS.data_free_pct)out.push('STORAGE_LOW');
 return out;
}
// An adb client that finds no server starts one inside its own cgroup, so look before calling adb.
function serverListening({port=5037,host='127.0.0.1',timeoutMs=2000}={}){
 return new Promise(resolve=>{
  const socket=net.connect({port,host}),done=value=>{socket.destroy();resolve(value);};
  socket.setTimeout(timeoutMs,()=>done(false));socket.once('connect',()=>done(true));socket.once('error',()=>done(false));
 });
}
async function collect({previous={},execute=run,adbPath='adb',listening=serverListening,sysfs,now=Date.now()}={}){
 const at=new Date(now).toISOString(),before=previous.devices||{};
 // Entries keep their own collected_at, so readers see them go stale.
 if(!await listening())return {version:1,collected_at:at,adb_server:'down',devices:before};
 const {stdout}=await execute(adbPath,['devices','-l'],{timeout:10000,maxBuffer:256*1024});
 const ports=usbPorts(stdout),found=parseDevices(stdout);
 const devices=Object.fromEntries(await Promise.all(found.map(async({serial,state})=>{
  const entry={collected_at:at,last_seen:at,connection:state,usb:readUsb(ports[serial],sysfs)};
  if(state==='device'){
   const shell=async(command,timeout)=>(await execute(adbPath,['-s',serial,'shell',command],{timeout,maxBuffer:1024*1024})).stdout;
   try{
    const seen=parseProbe(await shell(PROBE,20000));
    // The switch could not be read as the shell user: ask as root. That may fail too, and the rest still counts.
    if(seen.battery.charge_switch_suspended===null)try{for(const [name,value] of Object.entries(parseSupply(await shell(ROOT_SUPPLY,10000))))if(value!==null)seen.battery[name]=value;}catch{/* no root */}
    Object.assign(entry,seen);
   }
   catch(error){entry.error=error.killed?'PROBE_TIMEOUT':'PROBE_FAILED';}
  }
  return [serial,{...entry,warnings:warningsOf(entry)}];
 })));
 for(const [serial,old] of Object.entries(before)){
  if(devices[serial]||!(now-Date.parse(old.last_seen)<KEEP_ABSENT_MS))continue;
  devices[serial]={collected_at:at,last_seen:old.last_seen,connection:'absent',usb:null,warnings:['NOT_CONNECTED']};
 }
 return {version:1,collected_at:at,adb_server:'up',devices};
}
function writeAtomic(file,value){
 fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
 const temp=file+'.'+process.pid+'.tmp';
 fs.writeFileSync(temp,JSON.stringify(value,null,1)+'\n',{mode:0o600});fs.renameSync(temp,file);
}
async function main(env=process.env){
 const file=path.join(path.resolve(env.CRAWLER_RUNTIME_DIR||'runtime'),'watcher','device-telemetry.json');
 let previous={};try{previous=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}
 const result=await collect({previous,adbPath:env.ADB_PATH||'adb'});
 writeAtomic(file,result);
 const all=Object.values(result.devices);
 process.stdout.write(`device telemetry: adb ${result.adb_server}, ${all.filter(d=>d.connection==='device').length}/${all.length} connected, ${all.filter(d=>d.warnings.length).length} with warnings\n`);
}
if(require.main===module)main().catch(error=>{process.stderr.write('DEVICE_TELEMETRY_FAILED '+(error.code||error.message)+'\n');process.exit(1);});
module.exports={LIMITS,PROBE,staysAwake,collect,parseProbe,parseThermal,parseWifi,xhsInFront,foregroundActivity,xhsCpu,readUsb,usbPorts,warningsOf,writeAtomic};
