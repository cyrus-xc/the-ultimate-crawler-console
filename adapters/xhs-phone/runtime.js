'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {wakeScreen}=require('./screen');
const {LSPOSED_DEFAULT_PORT,validateObserverMode}=require('./observer_mode');
const fail=code=>Object.assign(Error(code),{code,scope:'device'});
// An App we have just launched is left alone for a moment, and its pid is read again, before
// anything attaches to it. Of the 137 attempts with a launch 12-09..12-23, two hung at the attach
// (Redmi 12-16 14:06, 12-23 11:49 KST) and two found the pid replaced; no other attempt hung.
const LAUNCH_SETTLE_MS=2000;
const escapeRe=s=>String(s).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const validPackage=pkg=>typeof pkg==='string'&&/^[A-Za-z0-9._]+$/.test(pkg)&&pkg.includes('.');
const parseVersionParts=v=>{
 if(typeof v!=='string')return null;
 const match=v.match(/^(\d+(?:\.\d+)*)/);
 return match?match[1].split('.').map(Number):null;
};
function compareVersions(a,b){
 const pa=parseVersionParts(a),pb=parseVersionParts(b);
 if(!pa||!pb)return null;
 const len=Math.max(pa.length,pb.length);
 for(let i=0;i<len;i++){
  const diff=(pa[i]||0)-(pb[i]||0);
  if(diff!==0)return diff;
 }
 return 0;
}
function matchesVersionPattern(actual,pattern){
 if(typeof actual!=='string'||!actual||typeof pattern!=='string'||!pattern)return false;
 if(pattern==='*')return true;
 if(pattern.endsWith('.*'))return actual.startsWith(pattern.slice(0,-1));
 return actual===pattern;
}
function compileVersionPattern(pattern){
 if(typeof pattern!=='string'||!pattern)return null;
 try{return new RegExp(pattern);}catch{return null;}
}
function matchesContractVersion(actual,contract){
 if(typeof actual!=='string'||!actual)return false;
 let checked=false;
 if(typeof contract.min_version==='string'&&contract.min_version){
  checked=true;
  const cmp=compareVersions(actual,contract.min_version);
  if(cmp===null||cmp<0)return false;
 }
 if(typeof contract.version_pattern==='string'&&contract.version_pattern){
  checked=true;
  const re=compileVersionPattern(contract.version_pattern);
  if(!re||!re.test(actual))return false;
 }
 if(Array.isArray(contract.versions)&&contract.versions.length){
  checked=true;
  if(!contract.versions.some(v=>matchesVersionPattern(actual,v)))return false;
 }
 if(typeof contract.version==='string'&&contract.version){
  checked=true;
  if(!matchesVersionPattern(actual,contract.version))return false;
 }
 return checked;
}
// Extracted from the previous bridge. No App service invocation lives here.
function foregroundMainPid(activity,candidates,packageName='com.xingin.xhs'){
 const pkg=escapeRe(packageName||'com.xingin.xhs');
 const resumed=[...activity.matchAll(new RegExp(`mResumedActivity:\\s*ActivityRecord\\{(\\S+)\\s+[^\\n]*?${pkg}\\/`,'g'))].map(m=>m[1]);
 if(new Set(resumed).size!==1)return null;
 const headers=[...activity.matchAll(/^\s*\* Hist #\d+: ActivityRecord\{(\S+)[^\n]*/gm)],found=new Set();
 const procRe=new RegExp(`^\\s*app=ProcessRecord\\{\\S+\\s+(\\d+):${pkg}\\/`,'gm');
 for(let i=0;i<headers.length;i++){
  if(headers[i][1]!==resumed[0])continue;
  const block=activity.slice(headers[i].index+headers[i][0].length,headers[i+1]?.index??activity.length);
  for(const match of block.matchAll(procRe))if(candidates.includes(match[1]))found.add(match[1]);
 }
 return found.size===1?[...found][0]:null;
}
function processStart(stat){const tail=stat.slice(stat.lastIndexOf(')')+1).trim().split(/\s+/);return /^\d+$/.test(tail[19]||'')?tail[19]:null;}
class PhoneRuntime {
 constructor(adb,{binary,sha256,devicePath='/data/local/tmp/xhs-lab-frida-16.7.19',devicePort,observerMode='frida',contract,cleanupAdb=adb,now=Date.now,state,preserveExistingServer=false}={}){
  if(!adb?.serial)throw fail('DEVICE_REQUIRED');
  const mode=validateObserverMode(observerMode);
  const resolvedPort=devicePort===undefined?(mode==='lsposed'?LSPOSED_DEFAULT_PORT:27043):devicePort;
  if(!Number.isInteger(resolvedPort)||resolvedPort<1||resolvedPort>65535)throw fail('INVALID_RUNTIME_CONFIG');
  if(mode==='frida'&&(!/^\/data\/local\/tmp\/[a-zA-Z0-9_.-]+$/.test(devicePath)||!/^[a-f0-9]{64}$/.test(sha256||'')))throw fail('INVALID_RUNTIME_CONFIG');
  const pkg=contract?.package||'com.xingin.xhs';
  const badPattern=contract&&typeof contract==='object'&&contract.version_pattern!==undefined&&!compileVersionPattern(contract.version_pattern);
  const badMinVersion=contract&&typeof contract==='object'&&contract.min_version!==undefined&&!parseVersionParts(contract.min_version);
  const hasVersion=!!contract&&typeof contract==='object'&&!badPattern&&!badMinVersion&&(
   (typeof contract.version==='string'&&contract.version.length>0)||
   (Array.isArray(contract.versions)&&contract.versions.length>0&&contract.versions.every(v=>typeof v==='string'&&v.length>0))||
   (typeof contract.min_version==='string'&&!!parseVersionParts(contract.min_version))||
   (typeof contract.version_pattern==='string'&&!!compileVersionPattern(contract.version_pattern))
  );
  if(!contract||typeof contract!=='object'||!validPackage(pkg)||!hasVersion)throw fail('INVALID_APP_CONTRACT');
  this.adb=adb;this.cleanupAdb=cleanupAdb;this.observerMode=mode;this.binary=mode==='lsposed'?(binary?path.resolve(binary):null):path.resolve(binary);this.sha256=sha256||null;this.devicePath=devicePath;this.devicePort=resolvedPort;this.packageName=pkg;this.contract={...contract,package:pkg};this.now=now;this.preserveExistingServer=Boolean(preserveExistingServer);
  // A consumer may share one state object across its units so the forward and
  // the owned frida-server outlive one unit while its observer host is attached.
  this.state=state||{forward:null,ownedServer:null};
 }
 get forward(){return this.state.forward??null;}
 set forward(value){this.state.forward=value;}
 get ownedServer(){return this.state.ownedServer??null;}
 set ownedServer(value){this.state.ownedServer=value;}
 async root(command,adb=this.adb){return adb.command(['shell','su','-c',`'${command}'`]);}
 async pidof(name,adb=this.adb){
  try{return (await adb.shell('pidof',name)).trim();}
  catch(error){if(['LEASE_LOST','DEVICE_CONTROL_LOST','STOP_REQUESTED'].includes(error.code))throw error;return '';}
 }
 async forwarded(adb=this.adb){
  const list=await adb.command(['forward','--list'],{device:false});
  return list.split('\n').some(line=>{const [serial,local,remote]=line.trim().split(/\s+/);return serial===adb.serial&&local===`tcp:${this.forward}`&&remote===`tcp:${this.devicePort}`;});
 }
 async verifyApp(){
  const info=await this.adb.shell('dumpsys','package',this.packageName);
  const actualVersion=info.match(/\bversionName=([^\s]+)/)?.[1]||'';
  if(!matchesContractVersion(actualVersion,this.contract))throw fail('APP_VERSION_MISMATCH');
  const paths=(await this.adb.shell('pm','path',this.packageName)).trim().split(/\r?\n/).map(x=>x.replace(/^package:/,''));
  const base=paths.filter(p=>p.endsWith('/base.apk'));
  if(base.length!==1||!/^\/[A-Za-z0-9_./=+~-]+$/.test(base[0]))throw fail('APP_PACKAGE_UNAVAILABLE');
  const hash=(await this.root(`sha256sum ${base[0]}`)).trim().split(/\s+/)[0];
  if(!/^[a-f0-9]{64}$/.test(hash))throw fail('APP_DIGEST_UNAVAILABLE');
  this.app={version:actualVersion,apk_sha256:hash,known_build:Boolean(this.contract.apk_sha256&&hash===this.contract.apk_sha256)||Object.hasOwn(this.contract.known_apk_sha256||{},hash)};
  return this.app;
 }
 async ensureServer(){
  if(this.observerMode==='lsposed')return null;
  if(crypto.createHash('sha256').update(fs.readFileSync(this.binary)).digest('hex')!==this.sha256)throw fail('RUNTIME_DIGEST_MISMATCH');
  const present=(await this.root(`if [ -f ${this.devicePath} ]; then sha256sum ${this.devicePath}; fi`)).trim();
  if(present&&present.split(/\s+/)[0]!==this.sha256)throw fail('DEVICE_RUNTIME_DIGEST_MISMATCH');
  if(!present)await this.adb.command(['push',this.binary,this.devicePath]);
  await this.root(`chmod 700 ${this.devicePath}`);
  const name=path.posix.basename(this.devicePath);let pid=await this.pidof(name);
  if(pid&&!/^\d+$/.test(pid))throw fail('RUNTIME_PROCESS_AMBIGUOUS');
  const wasRunning=Boolean(pid);
  if(!pid){
   await this.root(`${this.devicePath} -l 127.0.0.1:${this.devicePort} -P --policy-softener=internal > ${this.devicePath}.log 2>&1 < /dev/null &`);
   for(let i=0;i<20;i++){pid=await this.pidof(name);if(/^\d+$/.test(pid))break;await this.adb.wait(250);}
   if(!/^\d+$/.test(pid))throw fail('FRIDA_START_FAILED');
  }
  // The server under this name is ours whoever started it (unless preserveExistingServer
  // is explicitly enabled for a co-resident app sharing an existing server).
  const start=processStart(await this.root(`cat /proc/${pid}/stat`));
  if(!start)throw fail('RUNTIME_PROCESS_IDENTITY_UNAVAILABLE');
  const alreadyOwned=this.ownedServer?.pid===pid&&this.ownedServer.start===start;
  if(!wasRunning){
   this.ownedServer={pid,start};
  }else if(this.preserveExistingServer){
   if(!alreadyOwned)this.ownedServer=null;
  }else if(!alreadyOwned){
   this.ownedServer={pid,start};
  }
  return this.ownedServer;
 }
 async prepare(options){return this.ensure(options);}
 async ensure({foregroundOnly=false,recoverLaunch=true}={}){
  if(!(await this.adb.devices()).some(d=>d.serial===this.adb.serial&&d.state==='device'))throw fail('DEVICE_UNAVAILABLE');
  await this.verifyApp();
  await this.ensureServer();
  if(this.forward&&!await this.forwarded())this.forward=null;
  if(!this.forward){
   this.forward=Number((await this.adb.command(['forward','tcp:0',`tcp:${this.devicePort}`])).trim());
   if(!Number.isInteger(this.forward)||this.forward<1||this.forward>65535){this.forward=null;throw fail('FORWARD_FAILED');}
  }
  const appPid=foregroundOnly ? await this.waitForForeground() : await this.startApp(recoverLaunch);
  if(!appPid)throw fail('APP_NOT_READY');
  return {pid:Number(appPid),endpoint:`127.0.0.1:${this.forward}`,app:this.app};
 }
 async foregroundPid(){
  const candidates=(await this.pidof(this.packageName)).split(/\s+/);
  const appPid=foregroundMainPid(await this.adb.shell('dumpsys','activity','activities'),candidates,this.packageName);
  if(!appPid)return null;
  const name=(await this.adb.shell('cat',`/proc/${appPid}/cmdline`)).split('\0',1)[0];
  // A process Zygote has just forked reads "<pre-initialized>" until it names
  // itself, and an exiting one reads empty: not the App yet, ask again.
  if(name===''||name==='<pre-initialized>')return null;
  if(name!==this.packageName)throw Object.assign(fail('APP_MAIN_PROCESS_MISMATCH'),{diagnostics:{stage:'foreground',exception_type:'ProcessNameMismatch'}});
  return appPid;
 }
 async waitForForeground(){
  const deadline=this.now()+4000;
  while(this.now()<deadline){
   const appPid=await this.foregroundPid();
   if(appPid)return appPid;
   await this.adb.wait(250);
  }
  return null;
 }
 async launchApp(){
  try{await this.adb.shell('monkey','-p',this.contract.package,'-c','android.intent.category.LAUNCHER','1');}
  catch(error){if(error.code!=='ADB_COMMAND_FAILED')throw error;}
  if(!await this.waitForForeground())return null;
  await this.adb.wait(LAUNCH_SETTLE_MS);
  return this.waitForForeground();
 }
 async startApp(recoverLaunch){
  // A person keeps using the open App between items; relaunch only when XHS
  // is not already the foreground app.
  const current=await this.foregroundPid();
  if(current)return current;
  await wakeScreen(this.adb);
  for(let attempt=0;attempt<(recoverLaunch?3:1);attempt++){
   const pid=await this.launchApp();if(pid)return pid;
  }
  if(!recoverLaunch)return null;
  await this.adb.shell('am','force-stop',this.contract.package);
  return this.launchApp();
 }
 async restartApp(){
  // A bounded caller-selected recovery for a warm cached profile. This is an
  // ordinary process restart, never package/data clearing or credential reset.
  // Keep the same guarded transport, runtime ownership and explicit forward.
  await this.verifyApp();
  await this.adb.shell('am','force-stop',this.packageName);
  return this.ensure({recoverLaunch:false});
 }
 async close({keep=false}={}){
  // keep: a healthy persistent observer still uses this forward and server;
  // both stay owned in the shared state and are released by a later close().
  if(keep)return;
  // The caller keeps its device lease through cleanup. A supervisor may provide
  // a lease-only cleanupAdb so cancellation cannot suppress owned cleanup.
  const errors=[];
  if(this.forward){
   try{
    // adb drops its forwards with the phone's USB connection and with its own server. Asking it to
    // remove such a one fails, and that alone isolated a phone.
    try{await this.cleanupAdb.command(['forward','--remove',`tcp:${this.forward}`]);}
    catch(error){if(await this.forwarded(this.cleanupAdb).catch(()=>true))throw error;}
    this.forward=null;
   }catch(error){errors.push(error);}
  }
  if(this.observerMode!=='lsposed'&&this.ownedServer){
   try{
    const {pid,start}=this.ownedServer;
    const isOwned=async()=>{
     const stat=await this.root(`cat /proc/${pid}/stat 2>/dev/null || test ! -d /proc/${pid}`,this.cleanupAdb);
     if(!stat.trim())return false;
     const current=processStart(stat);
     if(!current)throw fail('RUNTIME_PROCESS_IDENTITY_UNAVAILABLE');
     return current===start;
    };
    const waitForExit=async()=>{
     for(let attempt=0;attempt<20;attempt++){
      if(!await isOwned())return true;
      await this.cleanupAdb.wait(100);
     }
     return !await isOwned();
    };
    if(await isOwned()){
     try{await this.root(`kill ${pid}`,this.cleanupAdb);}
     catch(error){if(await isOwned())throw error;}
     if(!await waitForExit()){
      // Escalate only for the process created by this runner, under its lease.
      await this.root(`kill -KILL ${pid}`,this.cleanupAdb);
      if(!await waitForExit())throw fail('RUNTIME_STOP_UNCONFIRMED');
     }
    }
    this.ownedServer=null;
   }catch(error){errors.push(error);}
  }
  if(errors.length){const error=fail('RUNTIME_CLEANUP_FAILED');error.cleanup_codes=errors.map(e=>e.code||e.constructor.name);throw error;}
 }
}
module.exports={PhoneRuntime,foregroundMainPid,processStart};
