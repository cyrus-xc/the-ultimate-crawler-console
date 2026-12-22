'use strict';
// Watcher part: runs the bounded playbooks (tools/brain/playbooks.js) when code sees their case:
//   phone gone            -> reconnect that phone, then its USB port
//   phone proxy down      -> restart and prove the exit, or keep the phone closed and tell a person once
//   hot or full battery   -> charge switch, and a pause above 42C
//   brake, fault, stop    -> a standby covers, waiting follows move
//   no device for a platform -> collectors are asked to wait
// WATCHER_PLAYBOOKS=0 turns all of it off; the watcher then works as before.
const fs=require('node:fs'),path=require('node:path');
const {promisify}=require('node:util');
const execFile=promisify(require('node:child_process').execFile);
const {AndroidAdb}=require('../../android/android_adb');
const {PlaybookExecutor}=require('../brain/playbooks');
const {proxyHealthy,findUhubctl,BATTERY_RULES}=require('../brain/playbook_phone');
const {readDirective,outReason,notReady,devicesFor,serves,XHS}=require('../brain/playbook_fleet');
const {inspectPhoneFaultVision,dismissPhonePopupWithVision}=require('./vision_triage');
const {probePhoneProxy,loadPhoneProxies}=require('./phone_proxy');
const {OFFLINE_MS}=require('../../service/usb_power');
const {listConfiguredStandbys}=require('../../service/fleet_roles');
const {MIN,HOUR}=require('./common');

const RECHECK_MS=15*MIN,PROXY_RETRY_MS=HOUR,THERMAL_EVERY_MS=20*MIN,TELEMETRY_STALE_MS=15*MIN,BACKPRESSURE_MIN=30;
const ON_SCREEN=new Set(['device.dismiss_harmless_popup','phone.frida_recycle']);

// Phones that wait to cover for another: "hot_standby" in config/pacing.json (android section).
function configuredStandbys(profile=process.env.CRAWLER_PACING_PROFILE||'human_v1'){
 try{const cfg=JSON.parse(fs.readFileSync(path.join(__dirname,'..','..','config','pacing.json'),'utf8'))[profile];return listConfiguredStandbys(cfg,'android');}catch{return [];}
}
// Everything a playbook may touch, in one place. `extra` replaces parts of it in tests.
function createHealer(w,extra={}){
 return new PlaybookExecutor({
  runtime:w.runtime,env:w.env(),db:w.db,now:()=>w.now(),sleep:ms=>new Promise(r=>setTimeout(r,ms)),
  get guard(){return w.guard||null;},
  brain:()=>w.brain(),episodeBase:(...a)=>w.episodeBase(...a),onTrip:r=>w.noteTrip(r),
  api:(route,body,options)=>w.serviceCall(route,body,options),
  adb:async(args,{timeoutMs=15000}={})=>String((await execFile(process.env.ADB_PATH||'adb',args,{timeout:timeoutMs,maxBuffer:1024*1024})).stdout),
  screen:serial=>new AndroidAdb(serial),
  inspect:fault=>inspectPhoneFaultVision({...fault,llm:w.llmSource(),logFile:w.visionLog(),now:w.now()}),
  dismiss:options=>dismissPhonePopupWithVision({...options,logFile:w.visionLog(),now:w.now()}),
  proxyProbe:id=>(w.proxyProbe||probePhoneProxy)(id),proxySpec:id=>loadPhoneProxies()[id]||null,
  get proxyConfig(){return w.proxyConfig!==undefined?w.proxyConfig:(process.env.NODE_TEST_CONTEXT?null:loadPhoneProxies());},
  setProxyClosed:(id,reason)=>w.setProxyClosed(id,reason),
  offlineSince:id=>w.state.disconnected?.[id]??null,standbys:()=>configuredStandbys(),findUhubctl,
  ...extra,
 });
}

const methods={
 async serviceCall(route,body,{timeoutMs=30000}={}){
  const service=this.service();if(!service)return {ok:false,code:'SERVICE_UNCONFIGURED',body:{}};
  try{
   const res=await this.fetchImpl(service.url.replace(/\/$/,'')+route,{method:'POST',headers:{Authorization:'Bearer '+service.token,'Content-Type':'application/json'},
    body:JSON.stringify(body),signal:AbortSignal.timeout(timeoutMs)});
   const value=await res.json().catch(()=>({}));
   return res.ok?{ok:true,code:null,body:value}:{ok:false,code:value.error?.code||value.code||'HTTP_'+res.status,body:value};
  }catch(error){return {ok:false,code:error.name==='TimeoutError'?'SERVICE_TIMEOUT':'SERVICE_UNREACHABLE',body:{}};}
 },
 // One playbook, with its line in playbooks.jsonl. A refusal changed nothing, so it is not journaled.
 async playbook(tool,args,meta){
  if(!this.healer)return {ok:false,status:'refused',code:'PLAYBOOKS_OFF'};
  let r;try{r=await this.healer.execute(tool,args,meta);}catch(error){r={ok:false,status:'refused',tool,code:error.code||'PLAYBOOK_ERROR'};}
  this.append('playbooks.jsonl',JSON.stringify({agent:'crawler',at:this.now(),args,for:meta?.code,by:meta?.by||'rule',...r})+'\n');
  if(r.status!=='refused')this.journal(`Playbook ${tool} · ${r.device_id}`,`- Cause ${meta.code}\n- Result ${r.ok?'done, checked again in 2 and 15 minutes':`${r.status}: ${r.code}`}`);
  return r;
 },
 async verifyPlaybooks(now){
  if(!this.healer)return;
  let done=[];try{done=await this.healer.verifyDue(now);}catch(error){process.stderr.write(`[watcher-heal] ${error.code||error.message}\n`);}
  for(const v of done){
   this.append('playbooks.jsonl',JSON.stringify({agent:'crawler',at:now,verified:v})+'\n');
   if(!ON_SCREEN.has(v.tool)||!['still_failing','regressed'].includes(v.status))continue;
   // It did not hold: keep a picture of why, and give the phone half an hour before anything else.
   await this.playbook('vision.inspect_screen',{device_id:v.device_id},{code:v.code});
   await this.playbook('device.soft_rest',{device_id:v.device_id,minutes:30,reason:'PLAYBOOK_DID_NOT_HOLD'},{code:v.code});
  }
 },
 async selfHeal(now){
  if(!this.healer)return;
  const s=(this.state.heal??={thermal:{},covered:{}});
  // One phone's trouble must not cost the others, or the rest of the watcher's round.
  const step=async fn=>{try{await fn();}catch(error){process.stderr.write(`[watcher-heal] ${error.code||error.message}\n`);}};
  for(const d of this.db.prepare("SELECT * FROM devices WHERE kind='android' ORDER BY id").all()){
   await step(()=>d.health==='disconnected'?this.bringBack(d,now):this.careForBattery(d,now,s.thermal));
   if(serves(d,XHS))await step(()=>this.coverFor(d,s.covered));
  }
  await step(()=>this.holdCollectors(now));
 },
 async bringBack(d,now){
  const since=this.state.disconnected?.[d.id];
  if(since===undefined||now-since<=OFFLINE_MS)return;
  const r=await this.playbook('phone.adb_reconnect_single',{serial:d.serial},{code:'PHONE_DISCONNECTED'});
  if(!r.ok)await this.playbook('phone.usb_port_power_cycle',{serial:d.serial},{code:'PHONE_DISCONNECTED'});
 },
 // The 5-minute telemetry only says when to look; the playbook reads the phone itself.
 async careForBattery(d,now,last){
  let t;try{t=JSON.parse(fs.readFileSync(path.join(this.dir,'device-telemetry.json'),'utf8')).devices[d.serial];}catch{return;}
  const {level_pct:level,temp_c:temp,powered}=t?.battery||{},pause=this.guard?.state.pauses[d.id],ours=pause?.codes.includes('THERMAL');
  if(!(now-Date.parse(t?.collected_at)<TELEMETRY_STALE_MS)||!Number.isFinite(level)||!Number.isFinite(temp))return;
  const R=BATTERY_RULES,hot=temp>=R.pause_c,urgent=hot&&!(ours&&pause.until-now>15*MIN);
  const due=hot||(ours&&temp<=R.resume_c)||(level>=R.stop_pct&&powered)||(level<=R.start_pct&&!powered&&temp<=R.resume_c);
  if(!due||(!urgent&&now-(last[d.id]??-Infinity)<THERMAL_EVERY_MS))return;
  last[d.id]=now;
  await this.playbook('phone.thermal_charge_guard',{serial:d.serial},{code:hot?'BATTERY_HOT':'BATTERY_CHARGE_RANGE'});
 },
 // Once when a phone goes out; undone when it is back.
 async coverFor(d,covered){
  const {ctx}=this.healer,out=outReason(ctx,d);
  const standbyOf=()=>Object.entries(readDirective(ctx,'standby','promoted')).find(([,e])=>e.for_device_id===d.id)?.[0];
  if(!out){
   if(!covered[d.id])return;
   const standby=standbyOf();
   if(!standby||(await this.playbook('fleet.demote_hot_standby',{standby_id:standby},{code:'COVERED_PHONE_BACK'})).ok)delete covered[d.id];
   return;
  }
  if(covered[d.id]===out)return;
  covered[d.id]=out;
  const code='PHONE_'+out,free=ctx.standbys().filter(id=>!readDirective(ctx,'standby','promoted')[id]);
  if(!standbyOf())for(const standby_id of free)if((await this.playbook('fleet.promote_hot_standby',{standby_id,for_device_id:d.id,reason:code},{code})).ok)break;
  await this.playbook('fleet.reroute_or_park_activities',{from_device_id:d.id},{code});
 },
 async holdCollectors(now){
  const {ctx}=this.healer,set=readDirective(ctx,'backpressure','platforms'),platforms=new Set();
  for(const d of this.db.prepare('SELECT capabilities FROM devices').all())try{for(const c of JSON.parse(d.capabilities))platforms.add(c.platform);}catch{/* no capabilities */}
  for(const platform of platforms){
   if(set[platform]?.expires_at-now>5*MIN||devicesFor(ctx,platform).some(d=>!notReady(ctx,d)))continue;
   await this.playbook('fleet.apply_collector_backpressure',{platform,pause_min:BACKPRESSURE_MIN,reason:'NO_READY_DEVICE'},{code:'NO_READY_DEVICE'});
  }
 },

 // ---- a phone behind its own proxy ----
 setProxyClosed(id,reason){
  const s=(this.state.proxyClosed??={}),now=this.now();
  if(!reason)delete s[id];
  else s[id]={since:now,reason,...s[id],tried_at:now,checked_at:now};
  this.save();
 },
 // The alert for this phone's proxy, or null. A closed phone stays closed until its exit is proven.
 async proxyAlert(d,probe,now){
  const down=probe&&!probe.ok&&probe.sustained!==false;
  if(!this.healer)return down?'PHONE_PROXY_UNREACHABLE:'+probe.reason:null;
  const closed=()=>this.state.proxyClosed?.[d.id],code='PHONE_PROXY_UNREACHABLE';
  if(closed()?now-closed().tried_at>=PROXY_RETRY_MS:down){
   const r=await this.playbook('phone.proxy_restart_and_verify',{serial:d.serial},{code});
   if(r.ok)delete this.state.proxyCheck?.[d.id];   // the probe kept for 15 minutes is from before
   if(!r.ok&&!closed())return `${code}:${probe.reason}`;   // not tried: busy, blocked or out of tries
  }
  // A person may have repaired it: look again without touching the phone.
  if(closed()&&now-closed().checked_at>=RECHECK_MS){
   closed().checked_at=now;
   if((await proxyHealthy(this.healer.ctx,d.serial).catch(()=>null))?.ok)this.setProxyClosed(d.id,null);
  }
  if(!closed())return null;
  await this.guard?.restAtLeast(d.id,30,['PROXY_FAIL_CLOSED'],now);
  // The first reason stays, so a person is told once.
  return 'PROXY_FAIL_CLOSED:'+closed().reason;
 },

 // ---- a web session after a transient failure ----
 // Never clears a platform fault or a quarantine: one that came up meanwhile stays for a person.
 async recoverWeb(id,code){
  const r=await this.serviceCall('/v1/devices/'+encodeURIComponent(id)+'/recover',{clear_faults:false,unquarantine:false,by:'crawler-watcher',reason:'transient_'+String(code||'socket').toLowerCase()});
  if(r.ok&&(r.body.recovered||r.body.device?.health==='ready'))return {ok:true};
  return {ok:false,code:({SERVICE_UNREACHABLE:'REPAIR_UNREACHABLE',SERVICE_TIMEOUT:'REPAIR_TIMEOUT'})[r.code]||r.code||'HTTP_200'};
 },
};
module.exports={methods,createHealer,configuredStandbys};
