'use strict';
// Watcher part: runs the bounded playbooks (tools/brain/playbooks.js) when code sees their case:
//   phone gone            -> reconnect that phone, then its USB port
//   loose plug, low power -> kept in power-state.json, dimmed while it rests, its Wi-Fi switched back on
//   25%, 15% battery      -> only campaign work, then none until it charges, and a person is told once
//   phone proxy down      -> restart and prove the exit, or keep the phone closed and tell a person once
//   hot or full battery   -> charge switch, and a pause above 42C (battery_care.js)
//   brake, fault, stop    -> a standby covers, waiting follows move
//   gone 10 min, 25%      -> a standby covers
//   no device for a platform -> collectors are asked to wait, and told at once when one is back
//   web session down, dead browser's lock -> the lock is removed and the session comes back
// Most steps also run between the rounds, as soon as an event names their device (qwen_brain.js, fast_loop.js).
// WATCHER_PLAYBOOKS=0 turns all of it off; the watcher then works as before.
const fs=require('node:fs'),path=require('node:path');
const {promisify}=require('node:util');
const execFile=promisify(require('node:child_process').execFile);
const {AndroidAdb}=require('../../android/android_adb');
const {PlaybookExecutor}=require('../brain/playbooks');
const {proxyHealthy,findUhubctl,inUse}=require('../brain/playbook_phone');
const {readDirective,outReason,coverReason,notReady,heldTier,anyReady,scopeOf,serves,XHS}=require('../brain/playbook_fleet');
const {leftovers,isStale,webProfileDir,pidAlive}=require('../brain/playbook_web');
const {isTestProcess}=require('../brain/live_guard');
const {readPower,markPower,clearPower,phonePower}=require('../brain/directives');
const {POWER_RULES,updatePhonePowerState,isFlapping,shouldShedNonCampaign,shouldParkAll}=require('../brain/phone_power_fsm');
const {DIMMED,BUSY_CPU_PCT,WIFI_OFF_MS,isRestingOrParked}=require('../brain/playbook_phone_power');
const {readTelemetry}=require('../../service/device_telemetry_view');
const {inspectPhoneFaultVision,dismissPhonePopupWithVision}=require('./vision_triage');
const {probePhoneProxy,loadPhoneProxies}=require('./phone_proxy');
const {OFFLINE_MS}=require('../../service/usb_power');
const {listConfiguredStandbys,settledAway}=require('../../service/fleet_roles');
const {isQuietHours}=require('./feishu_policy');
const {MIN,HOUR,DAY,nameOf}=require('./common');

const RECHECK_MS=15*MIN,PROXY_RETRY_MS=HOUR,BACKPRESSURE_MIN=30,ASK_AGAIN_MS=30*MIN;
const ON_SCREEN=new Set(['device.dismiss_harmless_popup','phone.clear_modal_and_home','phone.escape_stuck_screen','phone.frida_recycle']);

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
  canaryProbe:opts=>w.runCanaryProbe(opts),
  // `dumpsys wifi` alone is several megabytes.
  adb:async(args,{timeoutMs=15000}={})=>String((await execFile(process.env.ADB_PATH||'adb',args,{timeout:timeoutMs,maxBuffer:16*1024*1024})).stdout),
  screen:serial=>new AndroidAdb(serial),
  inspect:fault=>inspectPhoneFaultVision({...fault,llm:w.llmSource(),logFile:w.visionLog(),now:w.now()}),
  dismiss:options=>dismissPhonePopupWithVision({...options,logFile:w.visionLog(),now:w.now()}),
  proxyProbe:id=>(w.proxyProbe||probePhoneProxy)(id),proxySpec:id=>loadPhoneProxies()[id]||null,
  get proxyConfig(){return w.proxyConfig!==undefined?w.proxyConfig:(process.env.NODE_TEST_CONTEXT?null:loadPhoneProxies());},
  setProxyClosed:(id,reason)=>w.setProxyClosed(id,reason),
  offlineSince:id=>w.state.disconnected?.[id]??null,standbys:()=>configuredStandbys(),findUhubctl,
  telemetry:serial=>w.phoneTelemetry(serial),powerState:id=>w.state.power?.[id]||null,wifiOffSince:id=>w.state.wifiOff?.[id]??null,
  // A test sees only its own runtime, never the profile of a live browser.
  webSessionDir:id=>webProfileDir(id,{env:isTestProcess()?{}:w.env(),runtime:w.runtime}),pidAlive,
  ...extra,
 });
}

// The service answers 200 once it has looked, also when the device stays out; its code says why.
const repaired=(r,back)=>r.ok&&back?{ok:true}:{ok:false,code:({SERVICE_UNREACHABLE:'REPAIR_UNREACHABLE',SERVICE_TIMEOUT:'REPAIR_TIMEOUT'})[r.code]||r.code||r.body.code||'STILL_UNAVAILABLE'};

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
 // Real bounded canary probe via UCC POST /v1/devices/:id/canary-probe (vetted by red_lines.assertServiceCall).
 async runCanaryProbe({device_id,platform='xiaohongshu',target}={}){
  const route=`/v1/devices/${encodeURIComponent(device_id)}/canary-probe`;
  const payload=target?{platform,target}:{platform};
  require('../brain/red_lines').assertServiceCall(route,payload);
  const res=await this.serviceCall(route,payload,{timeoutMs:55000});
  if(!res.ok)return {ok:false,api_ok:false,http_status:null,code:res.code||'CANARY_PROBE_FAILED'};
  const ok=Boolean(res.body?.ok)&&res.body?.api_ok!==false;
  return {ok,api_ok:ok,http_status:res.body?.http_status??(ok?200:null),code:res.body?.code??null};
 },
 // One playbook, with its line in playbooks.jsonl. A refusal, a look at the screen, or a look that found nothing to do,
 // changed nothing and is not journaled.
 async playbook(tool,args,meta){
  if(!this.healer)return {ok:false,status:'refused',code:'PLAYBOOKS_OFF'};
  let r;try{r=await this.healer.execute(tool,args,meta);}catch(error){r={ok:false,status:'refused',tool,code:error.code||'PLAYBOOK_ERROR'};}
  // The quick loop asks every 15 seconds: the same refusal is written down once in half an hour.
  if(r.status==='refused'){
   const key=JSON.stringify([tool,args,r.code]),refusals=(this._refusals??=new Map());
   if(this.now()-(refusals.get(key)??-Infinity)<ASK_AGAIN_MS)return r;
   refusals.set(key,this.now());
  }
  this.append('playbooks.jsonl',JSON.stringify({agent:'crawler',at:this.now(),args,for:meta?.code,by:meta?.by||'rule',...r})+'\n');
  if(['refused','noop','seen'].includes(r.status))return r;
  this.acted=(this.acted||0)+1;   // what the snapshot says may be old now (fast_loop.js)
  this.journal(`Playbook ${tool} · ${r.device_id}`,`- Cause ${meta.code}\n- Result ${r.ok?'done, checked again in 2 and 15 minutes':`${r.status}: ${r.code}`}`);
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
  // One phone's trouble must not cost the others, or the rest of the watcher's round.
  const step=async fn=>{try{await fn();}catch(error){process.stderr.write(`[watcher-heal] ${error.code||error.message}\n`);}};
  for(const d of this.db.prepare("SELECT * FROM devices WHERE kind IN ('android','web') ORDER BY kind,id").all()){
   if(d.kind==='web'){await step(()=>this.cleanSession(d,now));continue;}
   await step(()=>this.followPower(d,now));
   await step(()=>d.health==='disconnected'?this.bringBack(d,now):this.careForBattery(d,now,this.healState().thermal));
   await step(()=>this.careForWifi(d,now));await step(()=>this.savePower(d,now));
   await step(()=>this.coverFor(d));
  }
  await step(()=>this.holdCollectors(now));
 },
 healState(){return this.state.heal??={thermal:{},covered:{}};},
 // A phone's last telemetry while it still counts, or null.
 phoneTelemetry(serial){
  if(!this.dir)return null;
  const t=readTelemetry(path.join(this.dir,'device-telemetry.json'),{now:this.now()})[serial];
  return t&&!t.stale&&t.connection!=='absent'?t:null;
 },
 // How often this phone's USB link dropped in the last half hour and in the last day, by the service's events.
 // `dayStart` is the first event of that day: it only moves forward, so no look reads older events twice.
 usbDrops(id,now){
  const s=(this.state.usbDrops??={dayStart:0});
  s.dayStart=this.db.prepare('SELECT seq FROM events WHERE seq>=? AND created>? ORDER BY seq LIMIT 1').get(s.dayStart,now-DAY)?.seq??0;
  const at=this.db.prepare(`SELECT created FROM events WHERE json_extract(payload,'$.device_id')=? AND seq>=? AND type='device.presence'
   AND json_extract(payload,'$.present')=0 AND created>?`).all(id,s.dayStart,now-DAY).map(e=>e.created);
  return {presenceDrops30m:at.filter(t=>t>now-POWER_RULES.flap_window_ms).length,disconnects24h:at.length};
 },
 // Its power state (phone_power_fsm.js), kept in state.json; what others need of it goes to power-state.json.
 async followPower(d,now){
  const {ctx}=this.healer,entry=updatePhonePowerState(this.state.power??={},d.id,{telemetry:this.phoneTelemetry(d.serial),...this.usbDrops(d.id,now),now});
  // "battery" keeps work from the phone and goes at once when it is over; "cover" keeps its standby half an hour more.
  if(shouldShedNonCampaign(entry))for(const field of ['battery','cover'])markPower(ctx,field,d.id,{serial:d.serial,state:entry.state,level_pct:entry.level_pct});
  else clearPower(ctx,'battery',d.id);
  await this.tellCriticalBattery(d,entry,now);
  if(isFlapping(entry)&&!(readPower(ctx,'flapping')[d.id]?.expires_at-now>15*MIN))
   await this.playbook('phone.degrade_flapping_usb',{serial:d.serial},{code:'USB_FLAPPING'});
 },
 // A phone parked for its battery needs a person with a charger: one message for each time. Overnight it is held like the
 // others and sent in the morning if it is still true. The case ends at 25%, or half an hour after the battery was last
 // low: on a loose plug the phone "charges" every few minutes, and each time would be a message.
 async tellCriticalBattery(d,entry,now){
  const told=(this.state.powerAlerted??={}),was=told[d.id];
  if(!shouldParkAll(entry)){
   if(was&&(entry.level_pct>=POWER_RULES.critical_resume_pct||!readPower(this.healer.ctx,'cover')[d.id]))delete told[d.id];
   return;
  }
  if(was&&(!was.held||isQuietHours(now,this.env())))return;
  const rate=entry.discharge_pct_per_h>0?`, losing ${entry.discharge_pct_per_h}% an hour`:'';
  const text=`Crawler watcher alert (person needed): phone battery nearly empty\n- ${nameOf(d.id)}: ${entry.level_pct}%${rate}. [CRITICAL_BATTERY_PARK]\n`+
   `  Done so far: ${entry.degraded?'its charger is plugged in and gives no power, so ':''}no work goes to it until it charges or is back at ${POWER_RULES.critical_resume_pct}%.\n`+
   '  Please: charge it with its own charger, and check its cable and plug.';
  this.lastFeishuResult=null;
  if(!await this.feishu(text,{tier:'action',key:'critical_battery:'+d.id,source:'crawler-watcher'}))return;
  const held=!!this.lastFeishuResult?.held;
  told[d.id]={at:now,held};
  if(!held)this.journal('Battery alert',text);
  if(!was)this.rememberEscalation({device:d.id,code:'CRITICAL_BATTERY_PARK',why:`${entry.level_pct}%${rate}`},now);
 },
 // At most every half hour for one phone, whatever comes of it: a refusal at each round only fills the log.
 async askPlaybook(tool,d,code,now,args={serial:d.serial}){
  const asked=(this.healState().asked??={}),key=d.id+'|'+tool;
  if(now-(asked[key]??-Infinity)<ASK_AGAIN_MS)return;
  asked[key]=now;
  await this.playbook(tool,args,{code});
 },
 // Wi-Fi that went off by itself (the Redmi at 24% battery) leaves the phone without a network. Ten minutes off, and
 // not in airplane mode, is nobody's wish.
 async careForWifi(d,now){
  const off=(this.state.wifiOff??={}),seen=d.health==='disconnected'?null:this.phoneTelemetry(d.serial);
  if(!seen?.network||seen.network.wifi_enabled===null)return;
  if(seen.network.wifi_enabled||seen.network.airplane_mode!==0){delete off[d.id];return;}
  off[d.id]??=Date.parse(seen.collected_at);
  // Not under a running item: the phone would change its network in the middle of it.
  if(now-off[d.id]>=WIFI_OFF_MS&&!inUse(this.healer.ctx,d.id))await this.askPlaybook('phone.wifi_enable_single',d,'WIFI_DISABLED',now);
 },
 // A phone that empties while it rests: a dark screen, and no XHS at work behind it. Asked only when the telemetry
 // shows one of the two; the playbook looks again itself.
 async savePower(d,now){
  const {ctx}=this.healer,seen=d.health==='disconnected'?null:this.phoneTelemetry(d.serial),b=seen?.battery,power=phonePower(ctx,d.id);
  if(!b||['charging','full'].includes(b.status)||!(b.powered===false||b.status==='discharging'||shouldShedNonCampaign(power)||power?.degraded===true))return;
  const bright=seen.display?.brightness>DIMMED,busy=seen.display?.xhs_foreground===false&&seen.runtime?.xhs_bg_cpu_pct>=BUSY_CPU_PCT;
  if((bright||busy)&&!inUse(ctx,d.id)&&isRestingOrParked(ctx,d,seen))await this.askPlaybook('phone.idle_power_save',d,'POWER_DISCHARGING',now);
 },
 async bringBack(d,now){
  const since=this.state.disconnected?.[d.id];
  if(since===undefined||now-since<=OFFLINE_MS)return;
  const r=await this.playbook('phone.adb_reconnect_single',{serial:d.serial},{code:'PHONE_DISCONNECTED'});
  // Without a port map or uhubctl there is no port to switch, and on a loose plug one more drop mends nothing.
  const {ctx}=this.healer;
  if(r.ok||!ctx.env.UHUBCTL_MAP_FILE||!ctx.findUhubctl(ctx.env)||isFlapping(phonePower(ctx,d.id)))return;
  await this.playbook('phone.usb_port_power_cycle',{serial:d.serial},{code:'PHONE_DISCONNECTED'});
 },
 // Once when a phone goes out; undone when it is back. One that is only off USB or low on battery keeps its follows,
 // and a standby comes and goes for it no faster than coverReason allows (10 minutes away, 30 minutes back).
 async coverFor(d){
  if(!serves(d,XHS))return;
  const {covered}=this.healState(),{ctx}=this.healer,stopped=outReason(ctx,d),out=stopped||(ctx.standbys().includes(d.id)?null:coverReason(ctx,d));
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
 },
 // A web session that is down, with the lock of a dead browser in its profile. One in service is left alone: its next
 // browser takes over such a lock by itself.
 async cleanSession(d,now){
  if(d.health==='ready')return;
  const left=leftovers(this.healer.ctx,d.id);
  if(left.alive||!isStale(left))return;
  let code=null;try{code=JSON.parse(this.db.prepare("SELECT error FROM attempts WHERE device_id=? AND state='failed' ORDER BY rowid DESC LIMIT 1").get(d.id)?.error).code;}catch{/* it never failed a read */}
  await this.askPlaybook('web.clean_stale_session',d,code||'WEB_SESSION_STALE',now,{device_id:d.id});
 },
 // Collectors wait while nothing serves a platform ('all'), or no phone serves XHS while its web session still does
 // ('android_only'). The wait ends with the first device that is back, not when it runs out.
 async holdCollectors(now){
  const {ctx}=this.healer,held=readDirective(ctx,'backpressure','platforms'),platforms=new Set();
  for(const d of this.db.prepare('SELECT capabilities FROM devices').all())try{for(const c of JSON.parse(d.capabilities))platforms.add(c.platform);}catch{/* no capabilities */}
  // A phone whose plug only blinks is not gone: a wait would come and go with it all day.
  const gone=d=>d.health==='disconnected'&&!outReason(ctx,d)?settledAway(ctx.db,d,now):!!notReady(ctx,d);
  for(const platform of platforms){
   const phones=platform===XHS?heldTier(ctx,platform,'android_only'):[],entry=held[platform];
   const scope=heldTier(ctx,platform,'all').every(gone)?'all':phones.length&&phones.every(gone)?'android_only':null;
   if(!scope){
    if(entry&&anyReady(ctx,heldTier(ctx,platform,scopeOf(entry))))await this.playbook('fleet.clear_backpressure',{platform},{code:'DEVICE_READY_AGAIN'});
    continue;
   }
   if(entry&&scopeOf(entry)===scope&&entry.expires_at-now>5*MIN)continue;
   const reason=scope==='all'?'NO_READY_DEVICE':'ALL_XHS_PHONES_BRAKED';
   await this.playbook('fleet.apply_collector_backpressure',{platform,pause_min:BACKPRESSURE_MIN,reason,scope},{code:reason});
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

 // ---- the service's own guarded repairs, after a transient failure ----
 async repair(id){
  const r=await this.serviceCall('/v1/devices/repair-connection',{device_id:id},{timeoutMs:120000});
  return repaired(r,r.body.health==='ready');
 },
 // Never clears a platform fault or a quarantine: one that came up meanwhile stays for a person.
 async recoverWeb(id,code){
  const r=await this.serviceCall('/v1/devices/'+encodeURIComponent(id)+'/recover',{clear_faults:false,unquarantine:false,by:'crawler-watcher',reason:'transient_'+String(code||'socket').toLowerCase()});
  return repaired(r,r.body.recovered||r.body.device?.health==='ready');
 },
};
module.exports={methods,createHealer,configuredStandbys};
