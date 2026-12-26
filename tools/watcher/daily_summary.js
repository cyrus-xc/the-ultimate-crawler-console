'use strict';
// Watcher part: day statistics, daily-summary-latest.json, and the daily and checkpoint reports.
const fs=require('node:fs'),path=require('node:path');
const {brakeReport}=require('./brake_report');
const {collectFleetShare,FLEET_TARGET_SHARE,devicePlatform}=require('./behavior_planner');
const {readOvernightHeld}=require('./feishu_policy');
const {meaningOf}=require('./facts');
const {MIN,HOUR,DAY,localDay,stamp,NAMES,nameOf,BAD_ACCOUNT_AUTH}=require('./common');

const methods={
 dayStats(from,to){
  const rows=this.db.prepare(`SELECT a.device_id,a.state,a.error FROM attempts a WHERE a.finished BETWEEN ? AND ?`).all(from,to);
  const by={};for(const r of rows){const d=by[r.device_id]||(by[r.device_id]={items:0,ok:0,codes:{}});d.items++;if(r.state==='succeeded')d.ok++;const c=r.error?JSON.parse(r.error).code:null;if(c)d.codes[c]=(d.codes[c]||0)+1;}
  const brakes=this.db.prepare("SELECT count(*) n FROM events WHERE type='device.pacing_brake' AND created BETWEEN ? AND ?").get(from,to).n;
  let incidents=[];try{incidents=fs.readFileSync(path.join(this.dir,'incidents.jsonl'),'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(i=>i.at>=from&&i.at<=to);}catch{}
  return {devices:by,brakes,incidents:incidents.map(i=>({at:stamp(i.at),device:i.device,code:i.code,analysis:i.analysis}))};
 },
 webFaultSummary(from,to){
  const autoRecovered=[];
  try{
   for(const line of fs.readFileSync(path.join(this.dir,'digests.jsonl'),'utf8').split('\n').filter(Boolean)){
    const r=JSON.parse(line);
    if(r.action==='recover_web'&&r.at>=from&&r.at<=to)autoRecovered.push({device:r.device,code:r.self_fix,ok:!!r.ok});
   }
  }catch{}
  const rateLimitBackoffs=[];
  if(this.has('events')){
   try{
    for(const e of this.db.prepare("SELECT payload,created FROM events WHERE type='device.rate_limit_backoff' AND created BETWEEN ? AND ?").all(from,to)){
     const pl=JSON.parse(e.payload||'{}');
     rateLimitBackoffs.push({device:pl.device_id,code:pl.code||'RATE_LIMITED',repeat:!!pl.repeat});
    }
   }catch{}
  }
  return {auto_recovered:autoRecovered,rate_limit_backoffs:rateLimitBackoffs};
 },
 warmupStatus(day){
  const env=this.env();
  const phoneOff=env.CRAWLER_PHONE_WARMUP==='0'||env.CRAWLER_PHONE_WARMUP==='false';
  const webBrowseOff=String(env.CRAWLER_WEB_BROWSE_MINUTES||'')==='0';
  let phoneMin=0,webMin=0;
  try{if(this.has('phone_warmup'))phoneMin=Math.round((this.db.prepare('SELECT coalesce(sum(elapsed_ms),0) ms FROM phone_warmup WHERE day=?').get(day)?.ms||0)/MIN);}catch{}
  try{if(this.has('web_browse'))webMin=Math.round((this.db.prepare('SELECT coalesce(sum(ms),0) ms FROM web_browse WHERE day=?').get(day)?.ms||0)/MIN);}catch{}
  return {phone_warmup_off:phoneOff,web_browse_off:webBrowseOff,phone_warmup_min:phoneMin,web_browse_min:webMin};
 },
 buildDailySummarySnapshot(now=this.now(),{facts=null}={}){
  const from=now-DAY;
  const byPlatform={
   xiaohongshu:{total:0,succeeded:0,failed:0},
   douyin:{total:0,succeeded:0,failed:0},
   bili:{total:0,succeeded:0,failed:0},
   youtube:{total:0,succeeded:0,failed:0},
  };
  const byDevice={};
  let totalReads=0,totalSucceeded=0,totalFailed=0;
  let allDevices=[];
  try{allDevices=this.db.prepare('SELECT id,kind,health,quarantined,faults FROM devices ORDER BY id').all();}catch{}
  const devMap=new Map(allDevices.map(d=>[d.id,d]));
  for(const d of allDevices){
   const plat=devicePlatform(d.id);
   byDevice[d.id]={name:NAMES[d.id]||nameOf(d.id),platform:plat,health:d.quarantined?'quarantined':d.health,total:0,succeeded:0,failed:0};
  }
  let attRows=[];
  try{attRows=this.db.prepare('SELECT device_id,state FROM attempts WHERE finished>? AND finished<=?').all(from,now);}catch{}
  for(const r of attRows){
   const plat=devicePlatform(r.device_id);
   const ok=r.state==='succeeded';
   totalReads++;
   if(ok)totalSucceeded++;else totalFailed++;
   if(!byPlatform[plat])byPlatform[plat]={total:0,succeeded:0,failed:0};
   byPlatform[plat].total++;
   if(ok)byPlatform[plat].succeeded++;else byPlatform[plat].failed++;
   if(!byDevice[r.device_id]){
    const d=devMap.get(r.device_id);
    byDevice[r.device_id]={name:NAMES[r.device_id]||nameOf(r.device_id),platform:plat,health:d?(d.quarantined?'quarantined':d.health):'unknown',total:0,succeeded:0,failed:0};
   }
   byDevice[r.device_id].total++;
   if(ok)byDevice[r.device_id].succeeded++;else byDevice[r.device_id].failed++;
  }
  const fleetShare=facts?.fleet_share||collectFleetShare(this.db,now);
  const platform_share={
   target_pct:fleetShare.target_pct||{...FLEET_TARGET_SHARE},
   effective_target_pct:fleetShare.effective_target_pct||{...FLEET_TARGET_SHARE},
   excluded_platforms:Array.isArray(fleetShare.excluded_platforms)?fleetShare.excluded_platforms:[],
   actual_24h_pct:fleetShare.actual_24h?.pct||{xiaohongshu:null,douyin:null,bili:null},
   actual_7d_pct:fleetShare.actual_7d?.pct||{xiaohongshu:null,douyin:null,bili:null},
  };
  const auto_follows_24h={completed:0,failed:0,expired:0,pending_approved:0,by_device:{}};
  if(this.has('activities')){
   try{
    const fRows=this.db.prepare("SELECT device_id,state,count(*) n FROM activities WHERE kind='follow' AND state IN ('done','failed','expired') AND done_at>? AND done_at<=? GROUP BY device_id,state").all(from,now);
    for(const r of fRows){
     const n=Number(r.n||0);
     const dev=auto_follows_24h.by_device[r.device_id]||(auto_follows_24h.by_device[r.device_id]={completed:0,failed:0,expired:0});
     if(r.state==='done'){auto_follows_24h.completed+=n;dev.completed+=n;}
     else if(r.state==='failed'){auto_follows_24h.failed+=n;dev.failed+=n;}
     else if(r.state==='expired'){auto_follows_24h.expired+=n;dev.expired+=n;}
    }
    const pend=this.db.prepare("SELECT count(*) n FROM activities WHERE kind='follow' AND state='approved'").get();
    auto_follows_24h.pending_approved=Number(pend?.n||0);
   }catch{}
  }
  const auto_fixes_24h={total:0,succeeded:0,failed:0,phone:0,web:0,rate_limit_backoffs:0};
  try{
   for(const line of fs.readFileSync(path.join(this.dir,'digests.jsonl'),'utf8').split('\n').filter(Boolean)){
    let r;try{r=JSON.parse(line);}catch{continue;}
    if(!r.self_fix||!(r.at>from&&r.at<=now))continue;
    auto_fixes_24h.total++;
    if(r.ok)auto_fixes_24h.succeeded++;else auto_fixes_24h.failed++;
    if(r.action==='recover_web')auto_fixes_24h.web++;else auto_fixes_24h.phone++;
   }
  }catch{}
  if(this.has('events')){
   try{
    auto_fixes_24h.rate_limit_backoffs=Number(this.db.prepare("SELECT count(*) n FROM events WHERE type='device.rate_limit_backoff' AND created>? AND created<=?").get(from,now)?.n||0);
   }catch{}
  }
  const faultByDev=new Map();
  for(const d of allDevices){
   let df={};try{df=JSON.parse(d.faults||'{}');}catch{}
   for(const [plat,fcode] of Object.entries(df)){
    if(!fcode||faultByDev.has(d.id))continue;
    faultByDev.set(d.id,{device_id:d.id,name:NAMES[d.id]||nameOf(d.id),platform:plat,code:String(fcode),source:'device_fault'});
   }
  }
  if(this.has('accounts')){
   try{
    for(const acc of this.db.prepare('SELECT id,platform,device_id,auth_state FROM accounts').all()){
     if(!BAD_ACCOUNT_AUTH.has(acc.auth_state))continue;
     const devId=acc.device_id||acc.id;
     if(!faultByDev.has(devId))faultByDev.set(devId,{device_id:devId,name:NAMES[devId]||nameOf(devId),platform:acc.platform||devicePlatform(devId),code:`ACCOUNT_AUTH:${acc.auth_state}`,source:'account_auth'});
    }
   }catch{}
  }
  for(const [devId,val] of Object.entries({...(this.state.heldAlerts||{}),...(this.state.alerts||{})})){
   if(!faultByDev.has(devId))faultByDev.set(devId,{device_id:devId,name:NAMES[devId]||nameOf(devId),platform:devicePlatform(devId),code:String(val),source:'watcher_alert'});
  }
  const heldData=readOvernightHeld(this.overnightHeldFile);
  const notes=this.checkup?this.checkup.noteGroups(from,now):{active:[],resolved:[]};
  return {
   schema:'crawler_daily_summary_v1',
   generated_at:new Date(now).toISOString(),
   window_hours:24,
   reads_24h:{total:totalReads,succeeded:totalSucceeded,failed:totalFailed,by_platform:byPlatform,by_device:byDevice},
   platform_share,
   auto_follows_24h,
   auto_fixes_24h,
   auto_heal_scorecard:this.healScorecard(now),
   active_device_faults:[...faultByDev.values()],
   ...brakeReport(this.db,now,{devices:allDevices,faulted:new Set([...faultByDev.values()].filter(f=>f.source!=='watcher_alert').map(f=>f.device_id)),nameOf:id=>NAMES[id]||nameOf(id)}),
   overnight_held_count:heldData.unreported.length,
   overnight_held_file:'overnight-held.json',
   // Current or a plain record; what is already over is listed apart.
   notes_24h:notes.active.slice(-20),
   resolved_notes_24h:notes.resolved.slice(-20).map(n=>`Resolved: ${n}`),
  };
 },
 writeDailySummarySnapshot(now=this.now(),opts={}){
  const snap=this.buildDailySummarySnapshot(now,opts);
  const tmp=`${this.dailySummaryFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp,JSON.stringify(snap,null,2)+'\n',{mode:0o600});
  fs.renameSync(tmp,this.dailySummaryFile);
  this.state.lastSummarySnapshotAt=now;
  return snap;
 },
 async summaries(now){
  const day=localDay(now),key=String(day);
  const local=now-day;
  if(local>=23.5*HOUR&&!this.state.summaries[key]){
   const stats=this.dayStats(day,now);
   const fleetShare=collectFleetShare(this.db,now);
   const webFaults=this.webFaultSummary(day,now);
   const warmup=this.warmupStatus(day);
   // The model gets yesterday's numbers, 65/25/10 platform share, zero-warmup state, and auto-recovered web faults.
   const codes=new Set(Object.values(stats.devices).flatMap(d=>Object.keys(d.codes)));
   const input={today:stats,yesterday:this.dayStats(day-DAY,day).devices,fleet_share:fleetShare,warmup_status:warmup,web_faults_recovered:webFaults,
    code_meanings:Object.fromEntries([...codes].map(c=>[c,[...new Set(Object.entries(stats.devices).filter(([,d])=>c in d.codes).map(([id])=>meaningOf(c,id)))].filter(Boolean).join(' / ')||'no description'])),device_names:NAMES};
   const noted=this.checkup?this.checkup.noteGroups(day,now):{active:[],resolved:[]};
   // Feishu is read by partners: summaries and reports go out in English.
   const pb=this.playbookContext();
   const answer=await this.ask('You review a multi-platform pure-crawl day (XHS phones/web, Douyin web, Bilibili web, YouTube) for partners, in English, at most 6 short lines: throughput per device against yesterday under independent per-platform safe ceilings, actual XHS/Douyin/Bilibili platform split, pure-crawl status (putDown HOME-key idle guard active), auto-recovered Douyin/Bili/XHS web faults or rate-limit backoffs, and anything to check tomorrow. '+
    'Platforms or devices with 0 items and 0 errors (no queued tasks, e.g. YouTube) are normal idle capacity — do not flag them as missing data or anomalies. '+
    'Use only the numbers given; do not invent causes. If nothing stands out, say so in one line.'+(pb?'\n\n'+pb:''),JSON.stringify(input),{lane:'batch'});
   const pctStr=v=>v===null||v===undefined?'0%':`${v}%`;
   const p24=fleetShare.actual_24h.pct,p7=fleetShare.actual_7d.pct;
   const shareLine=`- Platform share (24h / 7d vs ${FLEET_TARGET_SHARE.xiaohongshu}/${FLEET_TARGET_SHARE.douyin}/${FLEET_TARGET_SHARE.bili} target): XHS ${pctStr(p24.xiaohongshu)} / ${pctStr(p7.xiaohongshu)}, Douyin ${pctStr(p24.douyin)} / ${pctStr(p7.douyin)}, Bilibili ${pctStr(p24.bili)} / ${pctStr(p7.bili)}`;
   const warmupLine=warmup.phone_warmup_off&&warmup.web_browse_off
    ?`- Warmup: OFF (pure-crawl mode; phone=0m, web_browse=0m; putDown HOME-key guard active)`
    :`- Warmup: phone=${warmup.phone_warmup_off?'OFF':warmup.phone_warmup_min+'m'}, web_browse=${warmup.web_browse_off?'OFF':warmup.web_browse_min+'m'}`;
   const recText=webFaults.auto_recovered.length
    ?webFaults.auto_recovered.map(r=>`${r.device}:${r.code}(${r.ok?'ok':'fail'})`).join(', ')
    :'none';
   const rlText=webFaults.rate_limit_backoffs.length
    ?webFaults.rate_limit_backoffs.map(r=>`${r.device}:${r.code}${r.repeat?'(repeat)':''}`).join(', ')
    :'none';
   const heal=this.healScorecard(now);
   const healLine=`- Auto-heal (24h): ${heal.healed_count} healed${heal.healed_without_reads?` (${heal.healed_without_reads} without a read since)`:''}, ${heal.breaker_trips} breaker trip(s), ${heal.escalations} escalation(s) to a person`;
   const faultLine=`- Web auto-recoveries: ${recText}; rate-limit backoffs: ${rlText}`;
   const text=`Crawler watcher daily summary (${stamp(now).slice(0,10)})\n`+Object.entries(stats.devices).map(([d,s])=>`- ${d}: ${s.items} items, ${s.ok} succeeded, errors ${JSON.stringify(s.codes)}`).join('\n')+`\n${shareLine}\n${warmupLine}\n${faultLine}\n${healLine}\n- Brakes ${stats.brakes}, detections ${stats.incidents.length}`+noted.active.map(n=>`\n- Noted: ${n}`).join('')+noted.resolved.map(n=>`\n- Resolved: ${n}`).join('')+`\n\n${answer||''}`;
   this.writeDailySummarySnapshot(now);
   this.journal('Daily summary',text);
   if(this.env().WATCHER_DAILY_FEISHU==='1')await this.feishu(text,{tier:'action',key:`daily-summary:${key}`,source:'crawler-watcher',alreadyJournaled:true});
   this.state.summaries[key]=true;
  }
  for(const checkpoint of [2,7]){
   const due=this.state.startedAt+checkpoint*DAY,flag='report'+checkpoint;
   if(now>=due&&!this.state.summaries[flag]){
    const stats=this.dayStats(this.state.startedAt,now);
    const answer=await this.ask('You review Xiaohongshu crawler pacing. Write a report in English: which sequence/number combinations preceded detections, the ranges that stayed safe, and up to 5 values in config/pacing.json human_v1 to change, with reasons. Make no claim without evidence.',JSON.stringify(stats),{lane:'batch'});
    const text=`Crawler watcher day-${checkpoint} report\n- Items in period: ${Object.entries(stats.devices).map(([d,s])=>`${d} ${s.items}`).join(', ')}\n- Brakes ${stats.brakes}, detections ${stats.incidents.length}\n\n${answer||'(no local model answer)'}`;
    this.journal(`Day-${checkpoint} report`,text);
    if(this.env().WATCHER_DAILY_FEISHU==='1')await this.feishu(text,{tier:'action',key:`checkpoint:${checkpoint}`,source:'crawler-watcher',alreadyJournaled:true});
    this.state.summaries[flag]=true;
   }
  }
 },
};
module.exports={methods};
