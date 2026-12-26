'use strict';
// Per-device pacing between collection items: variable gaps, short breaks
// after a run of items, a daily cap, a daily sleep window per device and an
// automatic brake after platform detection signals. State lives in SQLite so a
// restart cannot reset caps or brakes. The queue still owns ordering/leases;
// the pacer only decides which devices may receive their next item now.
const fs=require('node:fs'),path=require('node:path');
const {problem}=require('./contract');
const {isAuthCode}=require('./auth_risk');
const {classifyBrakeSignal,readOverflowGrant}=require('./brake_policy');
const {UNLISTED,resolveRoleStatus,scaleCap,defaultStandbyFile,readPowerBattery}=require('./fleet_roles');
const {shouldParkAll,shouldShedNonCampaign}=require('../tools/brain/phone_power_fsm');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,OFFSET=8*HOUR;
const localDay=now=>Math.floor((now+OFFSET)/DAY)*DAY-OFFSET;
const clock=text=>{const [h,m]=String(text).split(':').map(Number);return (h*60+m)*MIN;};
// Stable pseudo-random value per (device, day, salt): sleep windows must not
// move between calls on the same day.
function seeded(key){
 let h=2166136261;for(const c of key){h^=c.charCodeAt(0);h=Math.imul(h,16777619);}
 h+=0x6D2B79F5;h=Math.imul(h^h>>>15,h|1);h^=h+Math.imul(h^h>>>7,h|61);return ((h^h>>>14)>>>0)/4294967296;
}

function loadProfile(name,file=path.join(__dirname,'..','config','pacing.json')){
 const all=JSON.parse(fs.readFileSync(file,'utf8'));
 if(!all[name])throw Object.assign(Error('PACING_PROFILE_UNKNOWN'),{code:'PACING_PROFILE_UNKNOWN'});
 return all[name];
}

// No two items on a phone closer than this, whatever the priority, pace or rhythm
// plan: gap_s.min 5 s x a 0.85 multiplier let campaign reads follow one another
// about every 5 s (Redmi 12-18 09:46-12:57).
const PHONE_GAP_FLOOR_S=[8,15];
const HEADLESS_DEFAULT={gap_s:{median:1,sigma:0.3,min:0.5,max:3},burst:[50,100],break_s:[5,15],daily_cap:5000,start_stagger_s:[0,1]};
class Pacer {
 constructor(store,profile,{random=Math.random,now=()=>store.now(),rhythmPlanFile=null,standbyFile=undefined,overflowFile=undefined,sharedExits=undefined}={}){
  const resolvedStandby=standbyFile===undefined?defaultStandbyFile(store):standbyFile;
  const resolvedOverflow=overflowFile!==undefined?overflowFile:(resolvedStandby?path.join(path.dirname(resolvedStandby),'overflow.json'):null);
  Object.assign(this,{store,profile,random,now,sharedExits,rhythmPlanFile:rhythmPlanFile===undefined?null:rhythmPlanFile,
   standbyFile:resolvedStandby,overflowFile:resolvedOverflow,_rhythmCache:{at:0,data:null}});
  this.brakeCodes=new Set(profile.brake.codes);
  this.rateLimitCodes=new Set(profile.rate_limit_backoff?.codes||['RATE_LIMITED']);
  store.db.exec(`CREATE TABLE IF NOT EXISTS device_pacing (
    device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
    day INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0, burst_left INTEGER NOT NULL,
    next_at INTEGER NOT NULL DEFAULT 0, break_until INTEGER NOT NULL DEFAULT 0,
    brake_until INTEGER NOT NULL DEFAULT 0, slow_until INTEGER NOT NULL DEFAULT 0,
    last_brake_at INTEGER, stopped_day INTEGER, reason TEXT)`);
  for(const [name,type] of [['run_op','TEXT'],['run_left','INTEGER'],['session_end','INTEGER'],['rest_until','INTEGER'],['hour_start','INTEGER'],['hour_count','INTEGER'],
   ['pace','REAL'],['pace_prev','REAL'],['pace_since','INTEGER'],['pace_ceiling','REAL'],['ceiling_until','INTEGER'],['pace_freeze','INTEGER'],['rate_times','TEXT'],['op_times','TEXT'],['op_next','TEXT'],['hour_times','TEXT'],['last_rate_limit_at','INTEGER'],['warm_in_started_at','INTEGER'],['last_brake_reason','TEXT'],['last_hard_brake_at','INTEGER'],['last_soft_brake_at','INTEGER'],['brake_class','TEXT'],['cooldown_until','INTEGER'],['gap_until','INTEGER']])
   if(!store.db.pragma('table_info(device_pacing)').some(c=>c.name===name))store.db.exec(`ALTER TABLE device_pacing ADD COLUMN ${name} ${type}`);
 }
 // The part of the profile written for this kind of device.
 section(id){
  const kind=this.store.db.prepare('SELECT kind FROM devices WHERE id=?').get(id)?.kind;
  return kind==='android'?this.profile.android:kind==='headless'?this.profile.headless||HEADLESS_DEFAULT:this.profile.web;
 }
 roleStatus(id,now=this.now()){
  const kind=this.store.db.prepare('SELECT kind FROM devices WHERE id=?').get(id)?.kind;
  const pacingRow=this.store.db.prepare('SELECT last_brake_at,brake_until,warm_in_started_at FROM device_pacing WHERE device_id=?').get(id)||null;
  return resolveRoleStatus({db:this.store.db,profile:this.profile,deviceId:id,kind,pacingRow,now,standbyFile:this.standbyFile,sharedExits:this.sharedExits,
   lastNight:(other,at)=>this.lastNight(other,at),asleep:other=>!!this.sleepWindow(other,now)});
 }
 // Optional per-operation runs: e.g. at most 10-16 profile visits in a row,
 // then a short break (filled by warm-up browsing on phones).
 runFor(id,op){return op?this.settings(id).runs?.[op]||null:null;}
 // Rate-limited operations (profile reads): at most per_hour x speed level in
 // any rolling hour, whoever submitted the work.
 rateFor(id,op){const r=this.settings(id).rate;return r&&op&&r.ops.includes(op)?r:null;}
 rateTimes(id,now){
  let times=[];try{times=JSON.parse(this.store.db.prepare('SELECT rate_times FROM device_pacing WHERE device_id=?').get(id)?.rate_times||'[]');}catch{}
  return times.filter(t=>t>now-HOUR);
 }
 // The hourly cap counts starts in any rolling hour. A window anchored at its
 // first item let web read 23 profiles in 43 minutes across two windows
 // (12-04 00:00-00:43). Rows from before keep their last window's count.
 hourTimes(id,now){
  const row=this.store.db.prepare('SELECT hour_times,hour_start,hour_count FROM device_pacing WHERE device_id=?').get(id);
  let times=[];
  if(row?.hour_times==null){if(row?.hour_start>now-HOUR)times=Array(row.hour_count||0).fill(row.hour_start);}
  else try{times=JSON.parse(row.hour_times)||[];}catch{}
  return times.filter(t=>t>now-HOUR);
 }
 // The rolling hour behind state 'hourly_cap', published so a client sees the
 // quota before it queues work (12-23: Loop 1 queued a Bilibili item's 14th read
 // of the hour and it waited 30 min for QUEUE_DEADLINE). remaining is null where
 // nothing is capped; reset_at is when the next slot opens (null: hour unused).
 campaignHourlyBurst(){
  const n=Number(this.profile?.campaign_hourly_burst);
  return Number.isInteger(n)&&n>=0?n:4;
 }
 hasHardAuthFault(id,platform=null){
  try{
   const row=this.store.db.prepare('SELECT faults FROM devices WHERE id=?').get(id);
   if(!row?.faults)return false;
   const faults=JSON.parse(row.faults);
   if(platform)return isAuthCode(faults?.[platform]);
   return Object.values(faults||{}).some(code=>isAuthCode(code));
  }catch{return false;}
 }
 overflowGrant(id,now=this.now()){return readOverflowGrant(this.overflowFile,id,now);}
 hourly(id,now=this.now(),{priority='normal'}={}){
  const base=this.effectiveHourlyCap(id,now),burst=base&&priority==='campaign'?this.campaignHourlyBurst():0;
  const cap=base?base+burst:0,times=this.hourTimes(id,now),used=times.length;
  return {cap,used,remaining:cap?Math.max(0,cap-used):null,reset_at:cap&&used?times[Math.max(0,used-cap)]+HOUR:null};
 }
 rateCap(id,now=this.now(),{priority='normal'}={}){
  const r=this.settings(id,now).rate;if(!r)return null;
  const rs=this.roleStatus(id,now);const f=rs.effective_role==='warm_in'?rs.ramp_factor:1;
  const base=Math.max(1,Math.floor(r.per_hour*this.pace(id,now)*f));
  return priority==='campaign'?base+this.campaignHourlyBurst():base;
 }
 between([min,max]){return min+this.random()*(max-min);}
 gap(settings){
  // Log-normal around the median, bounded; Box-Muller from the random source.
  const u=Math.max(1e-9,this.random()),v=this.random();
  const z=Math.sqrt(-2*Math.log(u))*Math.cos(2*Math.PI*v);
  const s=settings.median*Math.exp(settings.sigma*z);
  return Math.min(settings.max,Math.max(settings.min,s))*1000;
 }
 inRecoveryTier(id,now=this.now()){
  const rec=this.section(id)?.devices?.[id]?.recovery_tier;
  if(!rec||!rec.clean_hours)return null;
  const row=this.store.db.prepare('SELECT last_brake_at,last_hard_brake_at,brake_until,brake_class FROM device_pacing WHERE device_id=?').get(id);
  if(!row)return null;
  // First-hit Class B soft rest never writes last_brake_at/last_hard_brake_at; pre-V2 rows keep active recovery tier.
  const hardRef=Math.max(row.last_hard_brake_at||0,row.last_brake_at||0);
  if(!hardRef)return null;
  const ref=row.brake_class==='B'?hardRef:Math.max(hardRef,row.brake_until||0);
  if(ref>0&&now-ref<rec.clean_hours*HOUR)return rec;
  return null;
 }
 settings(id,now=this.now()){
  const profile=this.section(id);
  const ops=(base,extra)=>{const out={...(base||{})};for(const [op,c] of Object.entries(extra))out[op]={...(out[op]||{}),...c};return out;};
  const caps=(o,base)=>o?{
   ...(o.daily_cap?{daily_cap:o.daily_cap}:{}),
   ...(Array.isArray(o.daily_cap_range)?{daily_cap_range:o.daily_cap_range}:{}),
   ...(o.hourly_cap?{hourly_cap:o.hourly_cap}:{}),
   ...(Array.isArray(o.hourly_cap_range)?{hourly_cap_range:o.hourly_cap_range}:{}),
   ...(o.rate?{rate:o.rate}:{}),
   ...(o.runs?{runs:o.runs}:{}),
   ...(o.speed?{speed:{...(profile?.speed||{}),...o.speed}}:{}),
   ...(o.op_caps?{op_caps:ops(base,o.op_caps)}:{}),
   ...(o.night_exclude_ops?{night_exclude_ops:o.night_exclude_ops}:{})
  }:{};
  const own={...profile,...caps(profile?.devices?.[id],profile?.op_caps)};
  const prob=this.probation(id,now);
  const withProb={...own,...caps(prob,own.op_caps)};
  const rec=this.inRecoveryTier(id,now);
  const merged={...withProb,...caps(rec,withProb.op_caps)};
  const isRec=Boolean(rec||(prob&&(prob.daily_cap||prob.daily_cap_range)));
  return {...merged,_tier:isRec?'recovery':'steady'};
 }
 loadRhythmPlan(now=this.now()){
  if(!this.rhythmPlanFile)return null;
  if(this._rhythmCache&&now-this._rhythmCache.at<60000)return this._rhythmCache.data;
  let data=null;
  try{data=JSON.parse(fs.readFileSync(this.rhythmPlanFile,'utf8'));}catch{data=null;}
  this._rhythmCache={at:now,data};
  return data;
 }
 deviceRhythm(id,now=this.now()){
  const plan=this.loadRhythmPlan(now);
  const d=plan?.devices?.[id];
  if(!d||Number(d.day)!==localDay(now))return null;
  return d;
 }
 effectiveDailyCap(id,now=this.now()){
  const s=this.settings(id,now);
  const range=Array.isArray(s.daily_cap_range)&&s.daily_cap_range.length===2?s.daily_cap_range:null;
  let base;
  if(!range)base={cap:s.daily_cap,source:'fixed',tier:s._tier||'steady',reason:null};
  else{
   const lo=Math.min(range[0],range[1]),hi=Math.max(range[0],range[1]);
   const day=localDay(now);
   const q=this.deviceRhythm(id,now);
   if(q&&Number.isFinite(q.daily_cap)){
    const clamped=Math.max(lo,Math.min(hi,Math.round(q.daily_cap)));
    base={cap:clamped,source:'qwen',tier:s._tier||'steady',reason:q.reason||null};
   }else{
    // Seeded triangular distribution centered inside [lo, hi] so every calendar day gets a distinct human cap.
    const u=(seeded(id+':dcap:'+day)+seeded(id+':dcap:'+day+':b'))/2;
    base={cap:Math.max(lo,Math.min(hi,Math.round(lo+u*(hi-lo)))),source:'rng',tier:s._tier||'steady',reason:null};
   }
  }
  const rs=this.roleStatus(id,now);
  if(rs.effective_role==='warm_in'&&rs.ramp_factor<1){
   return {...base,cap:scaleCap(base.cap,rs.ramp_factor,{min:1}),steady_cap:base.cap,tier:'warm_in',ramp_factor:rs.ramp_factor};
  }
  if(base.tier==='steady'&&range&&this.overflowGrant(id,now)){
   const hi=Math.max(range[0],range[1]),lifted=Math.min(hi,Math.round(base.cap*1.10));
   if(lifted>base.cap)return {...base,cap:lifted,overflow_active:true};
  }
  return base;
 }
 effectiveHourlyCap(id,now=this.now()){
  const s=this.settings(id,now);
  const range=Array.isArray(s.hourly_cap_range)&&s.hourly_cap_range.length===2?s.hourly_cap_range:null;
  let base;
  if(!range)base=s.hourly_cap||0;
  else{
   const lo=Math.min(range[0],range[1]),hi=Math.max(range[0],range[1]);
   const day=localDay(now),hour=Math.floor((now-day)/HOUR)%24;
   const q=this.deviceRhythm(id,now);
   if(q&&Array.isArray(q.hourly_weights)&&q.hourly_weights.length===24&&Number.isFinite(q.hourly_weights[hour])){
    const w=Math.max(0.5,Math.min(1.4,q.hourly_weights[hour]));
    const norm=(w-0.5)/0.9;
    const jitter=(seeded(id+':hcap:'+day+':'+hour)-0.5)*2;
    base=Math.max(lo,Math.min(hi,Math.round(lo+norm*(hi-lo)+jitter)));
   }else{
    const u=seeded(id+':hcap:'+day+':'+hour);
    base=Math.max(lo,Math.min(hi,Math.round(lo+u*(hi-lo))));
   }
  }
  if(!base)return 0;
  const rs=this.roleStatus(id,now);
  if(rs.effective_role==='warm_in'&&rs.ramp_factor<1)return scaleCap(base,rs.ramp_factor,{min:1});
  if(s._tier==='steady'&&this.overflowGrant(id,now))base+=2;
  return base;
 }
 effectiveGapMultiplier(id,now=this.now()){
  const q=this.deviceRhythm(id,now);
  if(!q||!Number.isFinite(q.gap_multiplier))return 1;
  return Math.max(0.85,Math.min(1.35,q.gap_multiplier));
 }
 effectiveBurstFactors(id,now=this.now()){
  const st=this.deviceRhythm(id,now)?.burst_style;
  if(st==='cautious_slow')return {burst:0.7,brk:1.25};
  if(st==='short_snappy')return {burst:0.75,brk:0.85};
  return {burst:1,brk:1};
 }
 // Operations a device does not take until its adapter is fixed there
 // (devices.<id>.exclude_ops; OPPO's search misses its 重置 control, 12-05).
 deviceExcludes(id,op){
  return !!this.section(id)?.devices?.[id]?.exclude_ops?.includes(op);
 }
 // Time-of-day CST guard for specific operations (e.g. Douyin blocks search.posts
 // during 02:00-07:00 CST while allowing 24/7 profile.posts refreshes).
 nightExcludes(id,op,now=this.now()){
  const rule=this.settings(id,now).night_exclude_ops;
  if(!rule||!Array.isArray(rule.hours)||rule.hours.length!==2||!Array.isArray(rule.ops)||!rule.ops.includes(op))return false;
  const hour=Math.floor((now-localDay(now))/HOUR)%24;
  const [start,end]=rule.hours;
  return start<end?(hour>=start&&hour<end):(hour>=start||hour<end);
 }
 // The last parts of a device's day kept for higher-ranked work
 // (devices.<id>.reserve.<rank>.daily). Campaign work may use the whole day;
 // normal work stops at daily_cap minus the campaign reserve; background work
 // (catalog refresh, backfill) also leaves the normal reserve. Web only
 // resolves xhslink short links, so a campaign read must still find it with
 // room late in the day (12-06). 12-06 pm: the night's and morning's
 // background reads had the web at 90 of 100 by 14:46, and the food session's
 // search waited 6 h for a phone.
 reserveSpec(id,now=this.now()){
  const prof=this.section(id),r=prof?.devices?.[id]?.reserve||prof?.reserve||{};
  const daily=v=>Number.isFinite(v)?v:(Number.isFinite(v?.daily)?v.daily:0);
  const rs=this.roleStatus(id,now),scale=v=>rs.effective_role==='warm_in'&&rs.ramp_factor<1?Math.floor(v*rs.ramp_factor):v;
  return {campaign:scale(daily(r.campaign)),normal:scale(daily(r.normal))};
 }
 kept(id,priority='normal',now=this.now()){
  if(priority==='campaign')return 0;
  const r=this.reserveSpec(id,now);
  return r.campaign+(priority==='background'?r.normal:0);
 }
 reserved(id,now=this.now(),priority='normal'){const n=this.kept(id,priority,now);return n>0&&this.row(id,now).count>=this.effectiveDailyCap(id,now).cap-n;}
 probation(id,now=this.now()){
  const p=this.section(id)?.probation?.[id];
  return p&&now<Date.parse(p.until)?p:null;
 }
 // LOW_BATTERY_SHED or CRITICAL_BATTERY_PARK while the watcher says so of this phone (runtime/brain/power-state.json),
 // else null. What is left in such a battery is for campaign work, and below 15% for nobody. A phone that only has a bad
 // charger or a loose plug is not in there and works as ever.
 batteryState(id,now=this.now()){
  const entry=readPowerBattery(this.standbyFile,now)[id];
  return shouldShedNonCampaign(entry)?entry.state:null;
 }
 // Nobody gets work out of this phone until it charges: no item, no follow, no browsing.
 parked(id,now=this.now()){return shouldParkAll({state:this.batteryState(id,now)});}
 // An operation a device on probation may not take yet (search: both phone
 // verifications came during searches).
 // A request routed to this one device (an operator's test of the fix) is
 // not held back by the device's exclude_ops; probation still applies.
 excludes(id,op,now=this.now(),{pinned=false,priority='normal'}={}){
  const rs=this.roleStatus(id,now);
  if(rs.role===UNLISTED)return true;
  const battery=this.batteryState(id,now);
  if(battery&&(priority!=='campaign'||shouldParkAll({state:battery})))return true;
  if(rs.role==='hot_standby'){
   const allowed=rs.standby_promoted?rs.standby_promoted_priorities:rs.standby_allow_idle_priorities;
   if(!allowed.includes(priority))return true;
  }
  if(rs.effective_role==='warm_in'&&rs.warm_in_exclude_ops.includes(op))return true;
  if(this.reserved(id,now,priority))return true;
  // Stagger phone campaign reads 45s after a web campaign read to avoid same-IP burst correlation.
  if(priority==='campaign'&&String(id).startsWith('android:')){
   try{
    // A read lasts a day at most (contract.js), so an older one cannot have ended just now. Asking all of them took 10 ms.
    const w=this.store.db.prepare("SELECT max(a.finished) t FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.started>? AND a.device_id LIKE 'web:xhs:%' AND json_extract(r.payload,'$.priority')='campaign' AND a.finished IS NOT NULL").get(now-DAY-MIN);
    if(w?.t&&now-w.t>=0&&now-w.t<45000)return true;
   }catch{}
  }
  // Shared-IP cross-phone stagger (No-LTE guard): prevent two Android phones on the same
  // office Wi-Fi from hitting XHS simultaneously or within phone_cross_stagger_s seconds.
  const crossStaggerS=Number(this.profile?.android?.phone_cross_stagger_s||0);
  if(crossStaggerS>0&&String(id).startsWith('android:')&&op!=='place.posts'){
   try{
    const busy=this.store.db.prepare(
     "SELECT 1 FROM attempts a JOIN devices d ON d.id=a.device_id JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id "+
     "WHERE d.kind='android' AND a.device_id<>? AND json_extract(r.payload,'$.platform')='xiaohongshu' "+
     "AND ((a.finished IS NULL AND a.started>? AND a.started<=?) OR (a.finished IS NOT NULL AND a.finished>? AND a.finished<=?)) LIMIT 1"
    ).get(id,now-10*MIN,now,now-crossStaggerS*1000,now);
    if(busy)return true;
   }catch{}
  }
  if(this.nightExcludes(id,op,now))return true;
  if(this.probation(id,now)?.exclude_ops?.includes(op)||(!pinned&&this.deviceExcludes(id,op)))return true;
  const cap=this.opCap(id,op,now);if(!cap)return false;
  if(now<(this.opNext(id)[op]||0))return true;
  const times=this.opTimes(id,now)[op]||[];
  return (cap.daily!=null&&times.filter(t=>t>=localDay(now)).length>=cap.daily)||(cap.hourly!=null&&times.filter(t=>t>now-HOUR).length>=cap.hourly);
 }
 // Per-operation day/hour caps (op_caps). Web search went back on 12-05 as a
 // fallback for resting phones, kept small: 653 web searches on 11-19 drew
 // 348 verification challenges.
 // gap_min spaces one device's runs of the operation (the device takes other
 // work meanwhile); rest_after rests it longer after a listed failure. Phone
 // search, 12-02 and 12-05: after 2-3 deep searches back to back the next
 // search's page 2 never came, and the next search went out 4-13 s later.
 opCap(id,op,now=this.now()){
  const cap=op?this.settings(id,now).op_caps?.[op]||null:null;
  if(!cap)return null;
  const rs=this.roleStatus(id,now);
  if(rs.effective_role!=='warm_in')return cap;
  if(rs.warm_in_exclude_ops.includes(op))return {...cap,daily:0,hourly:0,excluded_by_role:'warm_in'};
  if(rs.ramp_factor>=1)return cap;
  return {...cap,...(cap.daily!=null?{daily:scaleCap(cap.daily,rs.ramp_factor,{min:1})}:{}),...(cap.hourly!=null?{hourly:scaleCap(cap.hourly,rs.ramp_factor,{min:1})}:{})};
 }
 opNext(id){
  try{return JSON.parse(this.store.db.prepare('SELECT op_next FROM device_pacing WHERE device_id=?').get(id)?.op_next||'{}')||{};}catch{return {};}
 }
 spaceOp(id,op,code,now){
  const cap=this.opCap(id,op,now);if(!cap)return;
  const rest=!!(code&&cap.rest_after?.codes?.includes(code)),span=rest?cap.rest_after.min:cap.gap_min;
  if(!Array.isArray(span))return;
  const next=this.opNext(id),until=Math.round(now+this.between(span)*MIN);
  next[op]=Math.max(next[op]||0,until);
  this.store.db.prepare('UPDATE device_pacing SET op_next=? WHERE device_id=?').run(JSON.stringify(next),id);
  if(rest)this.store.event(null,'device.op_rest',{device_id:id,operation:op,code,until:next[op]});
 }
 opTimes(id,now){
  let all={};try{all=JSON.parse(this.store.db.prepare('SELECT op_times FROM device_pacing WHERE device_id=?').get(id)?.op_times||'{}');}catch{}
  const keep=Math.min(localDay(now),now-HOUR);
  return Object.fromEntries(Object.entries(all).map(([op,times])=>[op,(Array.isArray(times)?times:[]).filter(t=>t>=keep)]));
 }
 // Read-only headroom of every capped operation, for clients that plan work
 // (a search submitted with no quota left only waits until its queue deadline).
 // Same windows as excludes(): a day from local midnight, a rolling hour.
 opHeadroom(id,now=this.now()){
  const times=this.opTimes(id,now),next=this.opNext(id),out={};
  for(const op of Object.keys(this.settings(id,now).op_caps||{})){
   const cap=this.opCap(id,op,now);
   if(!cap)continue;
   const runs=[...(times[op]||[])].sort((a,b)=>a-b),hour=runs.filter(t=>t>now-HOUR),day=runs.filter(t=>t>=localDay(now));
   const h=cap.hourly??null,d=cap.daily??null;
   const waits=[next[op]||0];
   if(h!==null&&hour.length>=h)waits.push((h>0?hour[hour.length-h]:now)+HOUR);
   if(d!==null&&day.length>=d)waits.push(localDay(now)+DAY);
   const until=Math.max(...waits);
   out[op]={hourly_used:hour.length,hourly_cap:h,hourly_remaining:h===null?null:Math.max(0,h-hour.length),
    daily_used:day.length,daily_cap:d,daily_remaining:d===null?null:Math.max(0,d-day.length),
    next_allowed_at:until>now?until:null,...(cap.excluded_by_role?{excluded_by_role:cap.excluded_by_role}:{})};
  }
  return out;
 }
 row(id,now=this.now()){
  const settings=this.settings(id),day=localDay(now);
  let row=this.store.db.prepare('SELECT * FROM device_pacing WHERE device_id=?').get(id);
  if(!row){
   row={device_id:id,day,count:0,burst_left:Math.round(this.between(settings.burst)),next_at:now+this.between(settings.start_stagger_s)*1000,
    break_until:0,brake_until:0,slow_until:0,last_brake_at:null,stopped_day:null,reason:null};
   this.store.db.prepare(`INSERT INTO device_pacing(device_id,day,count,burst_left,next_at) VALUES (?,?,?,?,?)`).run(id,day,0,row.burst_left,row.next_at);
  }else if(row.day!==day){
   row.day=day;row.count=0;
   this.store.db.prepare('UPDATE device_pacing SET day=?,count=0 WHERE device_id=?').run(day,id);
  }
  // `reason` says why the device is stopped now; once the brake is over only
  // last_brake_reason keeps it, as history.
  if(row.reason&&now>=row.brake_until&&row.stopped_day!==day){
   row.last_brake_reason??=row.reason;row.reason=null;
   this.store.db.prepare('UPDATE device_pacing SET reason=NULL,last_brake_reason=? WHERE device_id=?').run(row.last_brake_reason,id);
  }
  return row;
 }
 // [from,to) sleep windows that may contain `now` (yesterday's can run past midnight).
 // The night planned for `day`: the whole night shifts by up to
 // sleep_shift_min (bed time and wake time move together, like a person who
 // stays up late), and each edge moves a little more on its own.
 night(id,day,waiting=[]){
  // The hours are the same in every tier: no need for settings(), which reads the tiers.
  const settings=this.section(id),spec=settings?.sleep?.[id];
  if(!spec)return null;
  const j=(salt,span)=>Math.round((seeded(id+':'+day+':'+salt)*2-1)*span*MIN);
  const shift=j('shift',settings.sleep_shift_min||0),edge=settings.sleep_jitter_min||0;
  let from=day+clock(spec[0])+shift+j('from',edge),to=day+clock(spec[1])+shift+j('to',edge);
  if(clock(spec[1])<=clock(spec[0]))to+=DAY;
  // A device that sleeps after a partner never falls asleep before the
  // partner wakes, so one of the two is always awake.
  // Devices that wait for each other in a circle (one wrong line in the profile stopped the whole
  // scheduler): the one already waiting is taken with its own hours.
  const partner=settings.sleep_after?.[id],chain=[...waiting,id];
  if(partner&&!chain.includes(partner))for(const d of [day,day-DAY]){
   const p=this.night(partner,d,chain);
   if(p&&p[0]<to&&p[1]>from)from=Math.max(from,p[1]);
  }
  return from<to?[from,to]:null;
 }
 sleepWindow(id,now=this.now()){
  for(const day of [localDay(now),localDay(now)-DAY]){
   const w=this.night(id,day);
   if(w&&now>=w[0]&&now<w[1])return w;
  }
  return null;
 }
 lastNight(id,now=this.now()){
  return [0,1,2].map(n=>this.night(id,localDay(now)-n*DAY)).filter(w=>w&&w[1]<=now).sort((a,b)=>b[1]-a[1])[0]||null;
 }
 // The waking period around `now`: from the last wake-up to the next bed time.
 awake(id,now=this.now()){
  const nights=[];
  for(let d=localDay(now)-2*DAY;d<=localDay(now)+DAY;d+=DAY){const w=this.night(id,d);if(w)nights.push(w);}
  if(!nights.length)return null;
  nights.sort((a,b)=>a[0]-b[0]);
  const prev=nights.filter(w=>w[1]<=now).pop(),next=nights.find(w=>w[0]>now);
  return prev&&next?[prev[1],next[0]]:null;
 }
 // Phone use during one waking period: 8 h +- 1 h in blocks of 30-120 min
 // with uneven gaps. When anti_correlate_with names a partner phone (Redmi <-> OPPO),
 // active blocks cover the partner's cool-off gaps first so both phones rotate cleanly.
 usage(id,now=this.now(),waiting=[]){
  const settings=this.settings(id),spec=settings.usage;
  const awake=spec&&this.awake(id,now);
  if(!awake)return null;
  const [wake,bed]=awake,key=id+':'+wake;let i=0;
  const r=()=>seeded(key+':'+(i++));
  const span=bed-wake,target=Math.min(span*.9,(spec.hours+(r()*2-1)*spec.jitter_h)*HOUR);
  const partner=this.section(id)?.devices?.[id]?.anti_correlate_with;
  if(partner&&!waiting.includes(partner)){
   const pUse=this.usage(partner,now,[...waiting,id]);
   if(pUse?.blocks?.length){
    const cooloffs=[];let cursor=wake;
    for(const [pf,pt] of pUse.blocks){
     if(pt<=wake)continue;if(pf>=bed)break;
     const cs=Math.max(wake,cursor),ce=Math.min(bed,pf);
     if(ce-cs>=spec.block_min[0]*MIN)cooloffs.push([cs,ce]);
     cursor=Math.max(cursor,pt);
    }
    if(bed-cursor>=spec.block_min[0]*MIN)cooloffs.push([Math.max(wake,cursor),bed]);
    const blocks=[];let total=0;
    for(const [cs,ce] of cooloffs){
     if(total>=target)break;
     const avail=ce-cs,want=Math.min(avail,spec.block_min[1]*MIN,target-total);
     if(want<spec.block_min[0]*MIN)continue;
     const start=Math.round(cs+r()*Math.max(0,avail-want));
     blocks.push([start,Math.round(start+want)]);total+=want;
    }
    if(blocks.length)return {wake,bed,target:total,blocks,anti_correlated_with:partner};
   }
  }
  const lengths=[];
  for(let total=0;total<target;){
   let len=(spec.block_min[0]+r()*(spec.block_min[1]-spec.block_min[0]))*MIN;
   if(target-total-len<spec.block_min[0]*MIN)len=target-total;
   lengths.push(len);total+=len;
  }
  const free=span-lengths.reduce((a,b)=>a+b,0),weights=lengths.map(()=>.3+r()).concat([.3+r()]);
  const sum=weights.reduce((a,b)=>a+b,0);
  const gaps=weights.map((w,k)=>k===0?Math.min(free*w/sum,(5+r()*40)*MIN):free*w/sum);
  const spare=free-gaps.reduce((a,b)=>a+b,0);gaps[gaps.length-1]+=spare;
  const blocks=[];let at=wake;
  lengths.forEach((len,k)=>{at+=gaps[k];blocks.push([Math.round(at),Math.round(at+len)]);at+=len;});
  return {wake,bed,target:lengths.reduce((a,b)=>a+b,0),blocks};
 }
 // Speed level: >1 is faster. Clean days raise it a step; a brake returns to
 // the last level that was clean and caps the failed one for a while.
 pace(id,now=this.now()){
  const sp=this.settings(id).speed;
  if(!sp)return 1;
  const row=this.store.db.prepare('SELECT pace,pace_prev,pace_since,pace_ceiling,ceiling_until,pace_freeze,last_brake_at FROM device_pacing WHERE device_id=?').get(id);
  if(!row)return 1;
  let pace=Math.min(sp.max,row.pace||1);
  if(row.pace&&row.pace>sp.max+1e-9){this.store.db.prepare('UPDATE device_pacing SET pace=? WHERE device_id=?').run(pace,id);}
  if(!row.pace_since){this.store.db.prepare('UPDATE device_pacing SET pace=?,pace_since=? WHERE device_id=?').run(pace,now,id);return pace;}
  if(now-row.pace_since>=sp.clean_h*HOUR&&now>=(row.pace_freeze||0)){
   const cap=row.ceiling_until>now?row.pace_ceiling/(1+sp.step):sp.max;
   const next=Math.min(sp.max,cap,pace*(1+sp.step));
   if(next>pace+1e-9){
    this.store.db.prepare('UPDATE device_pacing SET pace_prev=?,pace=?,pace_since=? WHERE device_id=?').run(pace,next,now,id);
    this.store.event(null,'device.pace_changed',{device_id:id,from:pace,to:next,reason:'clean'});
    pace=next;
   }else this.store.db.prepare('UPDATE device_pacing SET pace_since=? WHERE device_id=?').run(now,id);
  }
  return pace;
 }
 paceBrake(id,now){
  const sp=this.settings(id).speed;
  if(!sp)return;
  const row=this.store.db.prepare('SELECT pace,pace_prev FROM device_pacing WHERE device_id=?').get(id);
  const pace=row?.pace||1,back=Math.max(sp.min,Math.min(pace,row?.pace_prev||pace/(1+sp.step)));
  this.store.db.prepare('UPDATE device_pacing SET pace=?,pace_prev=NULL,pace_since=?,pace_ceiling=?,ceiling_until=?,pace_freeze=? WHERE device_id=?')
   .run(back,now,pace,now+sp.ceiling_days*DAY,now+sp.freeze_h*HOUR,id);
  this.store.event(null,'device.pace_changed',{device_id:id,from:pace,to:back,reason:'brake'});
 }
 state(id,now=this.now(),{priority='normal',platform=null,anonymous=false,checkFault=true}={}){
  const row=this.row(id,now);
  if(checkFault&&!anonymous&&priority==='campaign'&&this.hasHardAuthFault(id,platform))return {state:'fault',until:null,reason:'CLASS_C_FAULT'};
  if(row.stopped_day===localDay(now)||now<row.brake_until)return {state:'brake',until:row.brake_until,reason:row.reason};
  const sleep=this.sleepWindow(id,now);
  if(sleep)return {state:'sleep',until:sleep[1]};
  const rs=this.roleStatus(id,now);
  if(rs.role===UNLISTED)return {state:'standby',until:null,reason:this.section(id).devices?.[id]?'PACING_SLEEP_MISSING':'PACING_ENTRY_MISSING'};
  if(rs.effective_role==='hot_standby'&&!rs.standby_promoted&&!rs.standby_allow_idle_priorities.length)return {state:'standby',until:null};
  if(this.parked(id,now))return {state:'rest',until:null,reason:'CRITICAL_BATTERY_PARK'};
  // Outside today's usage blocks the phone is put down.
  const use=this.usage(id,now);
  if(use){
   const block=use.blocks.find(([from,to])=>now>=from&&now<to);
   if(!block)return {state:'rest',until:use.blocks.find(([from])=>from>now)?.[0]||use.bed};
  }
  // Between usage sessions the App is closed: no collection, no browsing.
  if(row.rest_until&&now<row.rest_until)return {state:'rest',until:row.rest_until};
  const dcap=this.effectiveDailyCap(id,now).cap;
  if(row.count>=dcap)return {state:'daily_cap',until:localDay(now)+DAY};
  // Spread the day's items over the waking hours instead of spending them all
  // right after midnight. Campaign express receives +4/h dedicated burst headroom.
  const hour=this.hourly(id,now,{priority});
  if(hour.remaining===0)return {state:'hourly_cap',until:hour.reset_at};
  const cap=this.rateCap(id,now,{priority});
  if(cap){const times=this.rateTimes(id,now);if(times.length>=cap)return {state:'rate_cap',until:times[times.length-cap]+HOUR};}
  // Platform safety cooldowns (Class A transient / Class B rate-limit) NEVER allow Campaign Express bypass.
  if(row.cooldown_until&&now<row.cooldown_until)return {state:'break',until:row.cooldown_until,reason:'safety_cooldown'};
  // Campaign express bypasses human-style break_until while STILL respecting the minimum gap floor (gap_until / next_at).
  if(now<row.break_until){
   if(priority!=='campaign')return {state:'break',until:row.break_until};
   const floor=row.gap_until||0;
   return now<floor?{state:'gap',until:floor}:{state:'ready',until:null};
  }
  if(now<row.next_at){
   if(priority==='campaign'){
    const floor=row.gap_until||row.next_at;
    return now<floor?{state:'gap',until:floor}:{state:'ready',until:null};
   }
   return {state:'gap',until:row.next_at};
  }
  return {state:'ready',until:null};
 }
 ready(id,now=this.now(),opts={}){return this.state(id,now,opts).state==='ready';}
 inBreak(id,now=this.now()){return this.state(id,now).state==='break';}
 coolDown(id,ms,now=this.now()){
  if(!ms||ms<=0)return;
  const row=this.row(id,now),until=Math.round(now+ms);
  this.store.db.prepare('UPDATE device_pacing SET break_until=max(break_until,?),next_at=max(next_at,?) WHERE device_id=?').run(until,until,id);
  this.store.event(null,'device.cooldown',{device_id:id,until,reason:'activity_cooldown'});
 }
 started(id,op=null,now=this.now()){
  const row=this.row(id,now),run=this.runFor(id,op),hour=[...this.hourTimes(id,now),now];
  // A new phone's ramp starts with its first item. It used to start when the phone was first seen, and
  // was over before the person setting it up had finished.
  if(row.warm_in_started_at==null&&this.roleStatus(id,now).role==='warm_in')this.store.db.prepare('UPDATE device_pacing SET warm_in_started_at=? WHERE device_id=?').run(now,id);
  this.store.db.prepare('UPDATE device_pacing SET count=count+1,burst_left=burst_left-1 WHERE device_id=?').run(id);
  if(!row.hour_start||now>=row.hour_start+HOUR)this.store.db.prepare('UPDATE device_pacing SET hour_start=?,hour_count=1 WHERE device_id=?').run(now,id);
  else this.store.db.prepare('UPDATE device_pacing SET hour_count=hour_count+1 WHERE device_id=?').run(id);
  this.store.db.prepare('UPDATE device_pacing SET hour_times=? WHERE device_id=?').run(JSON.stringify(hour),id);
  if(this.rateFor(id,op))this.store.db.prepare('UPDATE device_pacing SET rate_times=? WHERE device_id=?').run(JSON.stringify([...this.rateTimes(id,now),now]),id);
  if(this.opCap(id,op,now)){const times=this.opTimes(id,now);times[op]=[...(times[op]||[]),now];this.store.db.prepare('UPDATE device_pacing SET op_times=? WHERE device_id=?').run(JSON.stringify(times),id);}
  // A usage session starts with the first item; an old one that ended while
  // the device was idle anyway is simply replaced.
  const {session_min:session,session_off_min:off=[0,0]}=this.settings(id);
  if(session&&(!row.session_end||now>=row.session_end+off[1]*MIN))
   this.store.db.prepare('UPDATE device_pacing SET session_end=? WHERE device_id=?').run(Math.round(now+this.between(session)*MIN),id);
  if(run){
   const left=row.run_op===op&&row.run_left!==null?row.run_left:Math.round(this.between(run.run));
   this.store.db.prepare('UPDATE device_pacing SET run_op=?,run_left=? WHERE device_id=?').run(op,left-1,id);
  }
 }
 finished(id,code=null,now=this.now(),op=null){
  const settings=this.settings(id),row=this.row(id,now),brake=this.profile.brake;
  const pace=this.pace(id,now),speed=ms=>Math.round(ms/pace);
  const gMul=this.effectiveGapMultiplier(id,now);
  let gap=Math.max(3000,Math.round(speed(this.gap(settings.gap_s))*gMul));
  // Profile reads are spread over the hour (rate x speed level), unevenly:
  // never a burst of profiles even when the hourly allowance is unused.
  const rate=this.rateFor(id,op);
  const rs=this.roleStatus(id,now);
  const rateFactor=rs.effective_role==='warm_in'&&rs.ramp_factor>0?rs.ramp_factor:1;
  if(rate)gap=Math.max(gap,Math.round(speed(HOUR/(rate.per_hour*rateFactor)*this.between(rate.spread||[0.4,1.6]))*gMul));
  if(this.store.db.prepare('SELECT kind FROM devices WHERE id=?').get(id)?.kind==='android')gap=Math.max(gap,Math.round(this.between(PHONE_GAP_FLOOR_S)*1000));
  const bf=this.effectiveBurstFactors(id,now);
  const gapUntil=Math.round(now+gap);
  const update={next_at:gapUntil,gap_until:gapUntil,burst_left:row.burst_left,break_until:row.break_until};
  if(row.burst_left<=0){
   update.break_until=Math.round(now+speed(this.between(settings.break_s)*1000*bf.brk));
   update.burst_left=Math.max(2,Math.round(this.between(settings.burst)*bf.burst));
  }
  const run=this.runFor(id,op);
  const runEnded=run&&row.run_op===op&&row.run_left!==null&&row.run_left<=0;
  if(runEnded)update.break_until=Math.max(update.break_until,Math.round(now+speed(this.between(run.break_s)*1000)));
  // Any break, from a run or the general burst, starts the next run afresh.
  if(update.break_until>now&&update.break_until!==row.break_until){
   this.store.db.prepare('UPDATE device_pacing SET run_left=NULL WHERE device_id=?').run(id);
   // Back from a break, a person looks around before opening the next thing.
   update.next_at=Math.max(update.next_at,Math.round(update.break_until+speed(this.between(settings.resume_s||[0,0])*1000)));
  }
  this.store.db.prepare('UPDATE device_pacing SET next_at=?,gap_until=?,burst_left=?,break_until=? WHERE device_id=?').run(update.next_at,update.gap_until,update.burst_left,update.break_until,id);
  // Session over: put the phone down for a while, then a new session.
  const fresh=this.store.db.prepare('SELECT session_end FROM device_pacing WHERE device_id=?').get(id);
  if(settings.session_off_min&&fresh?.session_end&&now>=fresh.session_end)
  {
   const rest=Math.round(now+this.between(settings.session_off_min)*MIN);
   this.store.db.prepare('UPDATE device_pacing SET rest_until=?,session_end=NULL,run_left=NULL,next_at=? WHERE device_id=?')
    .run(rest,Math.round(rest+this.between(settings.resume_s||[0,0])*1000),id);
  }
  this.spaceOp(id,op,code,now);
  if(code){
   const cls=classifyBrakeSignal({profile:this.profile,deviceId:id,op,code});
   if(cls?.kind==='class_a')this.transientCooldown(id,code,cls.cooldown_min,row,now);
   else if(cls?.kind==='class_b_rate_limit')this.rateLimitBackoff(id,code,row,now,cls.cfg);
   else if(cls?.kind==='class_b_op_cooldown')this.opCooldown(id,cls.op,code,cls.cooldown_min,row,now);
   else if(cls?.kind==='class_b_soft_brake')this.softBrake(id,code,cls,row,now);
   else if(cls?.kind==='class_c')this.brake(id,code,row,now,cls);
  }
 }
 // Class A transient UI/Frida/app cooldown (0h brake, 2-5m safety cooldown, NEVER bypassed by campaign or 48h recovery_tier).
 transientCooldown(id,code,span,row,now){
  const until=Math.round(now+this.between(span||[2,5])*MIN);
  const curCool=Math.max(row.cooldown_until||0,until),curNext=Math.max(row.next_at||0,curCool);
  this.store.db.prepare('UPDATE device_pacing SET cooldown_until=?,next_at=? WHERE device_id=?').run(curCool,curNext,id);
  this.store.event(null,'device.transient_cooldown',{device_id:id,code,until:curCool,brake_class:'A'});
 }
 // Class B op-specific cooldown (e.g. Douyin search.posts verification: 30-90m op rest; repeat <12h escalates to Class C).
 opCooldown(id,op,code,span,row,now){
  const prior=this.store.db.prepare("SELECT 1 FROM events WHERE type='device.op_cooldown' AND json_extract(payload,'$.device_id')=? AND json_extract(payload,'$.operation')=? AND created>=? LIMIT 1").get(id,op,now-12*HOUR);
  if(prior){this.brake(id,code,row,now);return;}
  const next=this.opNext(id),until=Math.round(now+this.between(span||[30,90])*MIN);
  next[op]=Math.max(next[op]||0,until);
  this.store.db.prepare('UPDATE device_pacing SET op_next=? WHERE device_id=?').run(JSON.stringify(next),id);
  this.store.event(null,'device.op_cooldown',{device_id:id,operation:op,code,until:next[op],brake_class:'B'});
 }
 // Class B soft phone rest (XHS_NOTE_IDS_ALTERED: 2-4h first w/o 48h recovery_tier, 6-10h repeat <12h).
 softBrake(id,code,cls,row,now){
  const lastSoft=row.last_soft_brake_at??null;
  const repeat=lastSoft!==null&&now-lastSoft<(cls.repeat_window_h||12)*HOUR;
  const span=repeat?(cls.repeat_hours||[6,10]):(cls.first_hours||[2,4]);
  const until=Math.max(row.brake_until||0,Math.round(now+this.between(span)*HOUR));
  if(repeat||cls.recovery_tier_on_first){
   this.store.db.prepare("UPDATE device_pacing SET brake_until=?,slow_until=0,last_brake_at=?,last_hard_brake_at=?,last_soft_brake_at=?,brake_class='B_REPEAT',stopped_day=NULL,reason=?,last_brake_reason=? WHERE device_id=?")
    .run(until,now,now,now,code,code,id);
   this.store.event(null,'device.pacing_brake',{device_id:id,code,until,repeat:true,brake_class:'B'});
   this.paceBrake(id,now);
  }else{
   this.store.db.prepare("UPDATE device_pacing SET brake_until=?,slow_until=0,last_soft_brake_at=?,brake_class='B',stopped_day=NULL,reason=?,last_brake_reason=? WHERE device_id=?")
    .run(until,now,code,code,id);
   this.store.event(null,'device.pacing_brake',{device_id:id,code,until,repeat:false,brake_class:'B'});
  }
 }
 // Escalating cooldown on platform rate-limits (e.g. Bilibili -412/-799/429):
 // backs off cleanly instead of permanently faulting the device or triggering 48h recovery_tier.
 rateLimitBackoff(id,code,row,now,cfgOverride=null){
  const cfg=cfgOverride||this.profile.rate_limit_backoff||{cooldown_min:[15,30],repeat_window_h:2,repeat_cooldown_min:[60,120]};
  const last=row.last_rate_limit_at??null;
  const repeat=last!==null&&now-last<(cfg.repeat_window_h||2)*HOUR;
  const span=repeat?(cfg.repeat_cooldown_min||[60,120]):(cfg.cooldown_min||[15,30]);
  const until=Math.round(now+this.between(span)*MIN);
  const curCool=Math.max(row.cooldown_until||0,until),curNext=Math.max(row.next_at||0,curCool);
  this.store.db.prepare('UPDATE device_pacing SET cooldown_until=?,next_at=?,last_rate_limit_at=? WHERE device_id=?').run(curCool,curNext,now,id);
  this.store.event(null,'device.rate_limit_backoff',{device_id:id,code,until:curCool,repeat,brake_class:'B'});
  this.paceBrake(id,now);
 }
 // The next wake-up after `now`: the end of the next sleep window.
 nextWake(id,now=this.now()){
  const ends=[];
  for(let d=localDay(now)-DAY;d<=localDay(now)+2*DAY;d+=DAY){const w=this.night(id,d);if(w&&w[1]>now)ends.push(w[1]);}
  return ends.length?Math.min(...ends):null;
 }
 // Class C hard risk brake: 8-12h clean rest (18-24h repeat within 24h).
 brake(id,code,row,now,cls=null){
  const brake=cls||this.profile.brake;
  const repeatRef=row.last_hard_brake_at??row.last_brake_at??null;
  const repeat=repeatRef!==null&&repeatRef!==undefined&&now-repeatRef<(brake.repeat_window_h??24)*HOUR;
  const hasFirst=Array.isArray(brake.first_hours)&&brake.first_hours.length===2;
  const hasRepeat=Array.isArray(brake.repeat_hours)&&brake.repeat_hours.length===2;
  let until;
  if(hasFirst||hasRepeat){
   const span=repeat?(hasRepeat?brake.repeat_hours:[18,24]):(hasFirst?brake.first_hours:[8,12]);
   const computed=Math.round(now+this.between(span)*HOUR);
   // A later signal never ends an earlier rest sooner.
   until=Math.max(row.brake_until||0,computed);
  }else{
   // Legacy profile fallback (synthetic profiles omitting first_hours/repeat_hours):
   // rest until shortly after the next wake-up (or next waking day on repeat).
   const wake=this.nextWake(id,now);
   let back=wake??localDay(now)+DAY;
   if(repeat)back=this.nextWake(id,back+MIN)??back+DAY;
   until=Math.max(row.brake_until||0,Math.round(back+this.between(brake.after_wake_min||[10,40])*MIN));
  }
  this.store.db.prepare("UPDATE device_pacing SET brake_until=?,slow_until=0,last_brake_at=?,last_hard_brake_at=?,brake_class='C',stopped_day=NULL,reason=?,last_brake_reason=? WHERE device_id=?")
   .run(until,now,now,code,code,id);
  this.store.event(null,'device.pacing_brake',{device_id:id,code,until,repeat,brake_class:'C'});
  this.paceBrake(id,now);
 }
 // Manual unbrake MUST preserve last_brake_at / last_hard_brake_at history so repeat windows & recovery telemetry stay accurate.
 clearBrake(id,{by='operator',reason='manual_unbrake',now=this.now()}={}){
  const device=this.store.db.prepare('SELECT id FROM devices WHERE id=?').get(id);
  if(!device)throw problem('DEVICE_NOT_FOUND',404);
  const row=this.row(id,now);
  const had_active_brake=Boolean(row&&(row.stopped_day===localDay(now)||now<(row.brake_until||0)));
  const previous_brake_until=row?.brake_until>0?row.brake_until:null;
  const previous_reason=row?.reason||null;
  this.store.db.prepare('UPDATE device_pacing SET brake_until=0,slow_until=0,stopped_day=NULL,reason=NULL,pace_ceiling=NULL,ceiling_until=NULL,pace_freeze=NULL WHERE device_id=?').run(id);
  this.store.event(null,'device.brake_cleared',{device_id:id,by,reason,had_active_brake,previous_brake_until,previous_reason,reset_history:false,preserved_last_brake_at:row?.last_brake_at??null});
  return {ok:true,device_id:id,cleared:had_active_brake,previous_brake_until,preserved_last_brake_at:row?.last_brake_at??null,pacing:this.view(id,now)};
 }
 view(id,now=this.now()){
  const row=this.row(id,now),state=this.state(id,now),dc=this.effectiveDailyCap(id,now),hour=this.hourly(id,now),rs=this.roleStatus(id,now);
  const braked=state.state==='brake',battery=this.batteryState(id,now);
  // A rhythm plan written during a brake explains itself with that brake; its
  // numbers stay for the day, the sentence ends with the brake.
  const plannedAt=Number(this.deviceRhythm(id,now)?.planned_at),outdated=!braked&&row.last_brake_at<=plannedAt&&plannedAt<row.brake_until;
  return {...state,count:row.count,cap:dc.cap,cap_source:dc.source,tier:dc.tier,
   hourly_cap:hour.cap,hourly_used:hour.used,hourly_remaining:hour.remaining,hourly_reset_at:hour.reset_at,
   role:rs.role,effective_role:rs.effective_role,warm_in_progress:rs.warm_in_progress,
   ramp_factor:rs.ramp_factor,standby_promoted:rs.standby_promoted,promoted_reason:rs.promoted_reason,
   ...(rs.promoted_for?{promoted_for:rs.promoted_for}:{}),...(battery?{battery_state:battery}:{}),
   ...(rs.warm_in_brake_reset?{warm_in_brake_reset:true}:{}),
   ...(dc.reason&&!outdated?{rhythm_reason:dc.reason}:{}),
   stopped:row.stopped_day===localDay(now),reason:state.reason??null,
   brake_until:row.brake_until>0?row.brake_until:null,last_brake_at:row.last_brake_at??null,
   last_brake:row.last_brake_at?{reason:row.last_brake_reason??row.reason,at:row.last_brake_at}:null,pace:this.pace(id,now),
   reserve:this.reserveSpec(id,now),...(dc.overflow_active||this.overflowGrant(id,now)?{overflow_active:true}:{}),
   op_caps:this.opHeadroom(id,now)};
 }
 // Today's rhythm for one device, for the console and the activity scheduler.
 plan(id,now=this.now()){
  const use=this.usage(id,now),sleep=this.sleepWindow(id,now)||this.awake(id,now)&&[this.awake(id,now)[1],null];
  const resting=Object.fromEntries(Object.entries(this.opNext(id)).filter(([,t])=>t>now));
  return {now,state:this.state(id,now),sleep,wake:use?.wake??null,bed:use?.bed??null,blocks:use?.blocks||[],target_ms:use?.target??null,
   speed_level:this.pace(id,now),count:this.row(id,now).count,...(Object.keys(resting).length?{ops_resting:resting}:{})};
 }
 inUse(id,now=this.now()){const use=this.usage(id,now);return !use||use.blocks.some(([from,to])=>now>=from&&now<to);}
}
function applyWebAccountPacing(profile,webAccountsConfig){
 if(!profile||!webAccountsConfig||!Array.isArray(webAccountsConfig.accounts))return profile;
 const enabled=webAccountsConfig.accounts.filter(a=>a&&a.enabled===true&&typeof a.id==='string');
 if(!enabled.length)return profile;
 const out=JSON.parse(JSON.stringify(profile));
 out.web=out.web||{};out.web.devices=out.web.devices||{};out.web.sleep=out.web.sleep||{};out.web.probation=out.web.probation||{};
 const def=out.web.devices['web:xhs:default']||{};
 const steadyBase={daily_cap:def.daily_cap||160,hourly_cap:def.hourly_cap||20,...(def.rate?{rate:def.rate}:{}),...(def.reserve?{reserve:def.reserve}:{})};
 for(const acct of enabled){
  if(!out.web.devices[acct.id])out.web.devices[acct.id]={...steadyBase,...(acct.pacing||{})};
  if(Array.isArray(acct.sleep)&&acct.sleep.length===2&&!out.web.sleep[acct.id])out.web.sleep[acct.id]=acct.sleep;
  if(acct.warmup_until&&!out.web.probation[acct.id])out.web.probation[acct.id]={until:acct.warmup_until,...(webAccountsConfig.warmup_defaults||{}),...(acct.warmup||{})};
 }
 return out;
}
module.exports={Pacer,loadProfile,applyWebAccountPacing,localDay,seeded};
