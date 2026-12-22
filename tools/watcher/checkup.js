'use strict';
// The overall check, every three hours: what nobody alerts on the moment it
// happens. Until 12-08 a Claude session on a laptop did this; the owner wants
// the local model on hpc to run the crawler. Code collects the findings from
// the queue database and systemd (core services, unified V2 3-loop units, and
// any still-enabled legacy sourcing/backfill/audit timers).
// The model decides which of them people should hear about now, says why, and
// names the step of our code that keeps failing. It cannot drop a finding marked
// `must`, the rest goes into the daily summary, and without a usable answer
// everything is told. Transient non-timeout sourcing failures may auto-retry
// at most once per day per unit; prod schema drift and orchestrator ingest-burn
// loops never auto-retry and alert immediately.
// 12-18: also repeated QUEUE_DEADLINE, the xhs-analysis unified audit (ok:false,
// stale file, stalled Qwen analyzer), campaign/cover/quickshell helper units and
// rulab-fashion-hydrate (only while its timer is enabled). Helper findings that are
// not `must` stay in the daily summary only (summaryOnly), never in Feishu.
const {execFile}=require('node:child_process');
const fs=require('node:fs');
const {uiCode}=require('../../service/store');
const {meaningOf,PLATFORM_SIGNALS}=require('./facts');
const {collectFleetShare}=require('./behavior_planner');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,OFFSET=8*HOUR,EVERY=3*HOUR;
const RETRY=30*MIN;          // how long a check waits for the model before it goes without
const QUEUE_DEADLINE_WINDOW=6*HOUR;
const QUEUE_DEADLINE_MIN=Number(process.env.CHECKUP_QUEUE_DEADLINE_MIN)>0?Number(process.env.CHECKUP_QUEUE_DEADLINE_MIN):6;
const AUDIT_STALE_MS=8*HOUR;
const EXTERNAL_LEASE_STUCK_MS=Number(process.env.CHECKUP_EXTERNAL_LEASE_STUCK_MS)>0?Number(process.env.CHECKUP_EXTERNAL_LEASE_STUCK_MS):30*MIN;
// The crawler knows no other repository (test/repository-boundary): the audit file path
// is operator configuration (UNIFIED_AUDIT_FILE in ~/.config/crawler-watcher.env); unset = off.
const SERVICES={'ultimate-crawler.service':'the crawler itself','local-llm-proxy.service':'the local Qwen LLM proxy'};
const V2_SERVICES={
 'kol-collector-orchestrator.service':'the KOL collector orchestrator',
 'kol-qwen-analyzer.service':'the KOL Qwen analyzer daemon',
 'rockhouse-media-origin.service':'the ROCK-HOUSE media origin',
 'rockhouse-media-tunnel.service':'the ROCK-HOUSE media tunnel',
};
const OPTIONAL_SERVICES={
 'xhs-outreach.service':'the outreach and pipeline alerts service',
 ...V2_SERVICES,
};
const TIMERS={
 'crawler-posts-tick.timer':'post drafting',
 'crawler-fix-draft.timer':'the fix drafts',
 'kol-asset-auditor.timer':'KOL unified asset auditor',
 'food-creator-daily-am.timer':'XHS food daily (am)',
 'food-creator-daily-pm.timer':'XHS food daily (pm)',
 'food-creator-daily-eve.timer':'XHS food daily (eve)',
 'food-catalog-refresh.timer':'XHS catalog refresh',
 'douyin-food-daily-am.timer':'Douyin food daily (am)',
 'douyin-food-daily-pm.timer':'Douyin food daily (pm)',
 'douyin-food-daily-eve.timer':'Douyin food daily (eve)',
 'douyin-catalog-refresh.timer':'Douyin catalog refresh',
 'bili-food-daily-am.timer':'Bilibili food daily (am)',
 'bili-food-daily-pm.timer':'Bilibili food daily (pm)',
 'bili-catalog-refresh.timer':'Bilibili catalog refresh',
 'kol-enrichment-backfill.timer':'KOL enrichment backfill',
 'crawler-data-audit.timer':'daily data quality audit',
 'kol-taxonomy-sync.timer':'KOL multi-vertical taxonomy sync',
 'rulab-fashion-hydrate.timer':'R.u.LAB fashion pool hydrate',
};
const JOBS={
 'crawler-posts-tick.service':'post drafting',
 'crawler-fix-draft.service':'the fix drafts',
 'kol-asset-auditor.service':'KOL unified asset auditor',
 'food-creator-daily@am.service':'XHS food daily (am)',
 'food-creator-daily@pm.service':'XHS food daily (pm)',
 'food-creator-daily@eve.service':'XHS food daily (eve)',
 'food-catalog-refresh.service':'XHS catalog refresh',
 'douyin-food-daily@am.service':'Douyin food daily (am)',
 'douyin-food-daily@pm.service':'Douyin food daily (pm)',
 'douyin-food-daily@eve.service':'Douyin food daily (eve)',
 'douyin-catalog-refresh.service':'Douyin catalog refresh',
 'bili-food-daily@am.service':'Bilibili food daily (am)',
 'bili-food-daily@pm.service':'Bilibili food daily (pm)',
 'bili-catalog-refresh.service':'Bilibili catalog refresh',
 'kol-enrichment-backfill.service':'KOL enrichment backfill',
 'crawler-data-audit.service':'daily data quality audit',
 'kol-taxonomy-sync.service':'KOL multi-vertical taxonomy sync',
 'rulab-fashion-hydrate.service':'R.u.LAB fashion pool hydrate',
};
const LEGACY_JOB_TO_TIMER={
 'food-creator-daily@am.service':'food-creator-daily-am.timer',
 'food-creator-daily@pm.service':'food-creator-daily-pm.timer',
 'food-creator-daily@eve.service':'food-creator-daily-eve.timer',
 'food-catalog-refresh.service':'food-catalog-refresh.timer',
 'douyin-food-daily@am.service':'douyin-food-daily-am.timer',
 'douyin-food-daily@pm.service':'douyin-food-daily-pm.timer',
 'douyin-food-daily@eve.service':'douyin-food-daily-eve.timer',
 'douyin-catalog-refresh.service':'douyin-catalog-refresh.timer',
 'bili-food-daily@am.service':'bili-food-daily-am.timer',
 'bili-food-daily@pm.service':'bili-food-daily-pm.timer',
 'bili-catalog-refresh.service':'bili-catalog-refresh.timer',
 'kol-enrichment-backfill.service':'kol-enrichment-backfill.timer',
 'crawler-data-audit.service':'crawler-data-audit.timer',
 'kol-taxonomy-sync.service':'kol-taxonomy-sync.timer',
 'rulab-fashion-hydrate.service':'rulab-fashion-hydrate.timer',
};
// Helper jobs with their own timers. A failure stays one lasting finding until the
// job succeeds again (they run every 5-30 min, so a per-run key would repeat).
const AUX_JOBS={
 'campaign-posts-check.service':{timer:'campaign-posts-check.timer',what:'the campaign post check',must:true},
 'post-cover-sweep.service':{timer:'post-cover-sweep.timer',what:'the post cover sweep',must:true},
 'qs-watchdog.service':{timer:'qs-watchdog.timer',what:'the quickshell watchdog',must:false},
};
const AUX_TIMERS=Object.fromEntries(Object.values(AUX_JOBS).map(j=>[j.timer,j]));
const LEGACY_TIMERS=new Set(Object.values(LEGACY_JOB_TO_TIMER));
const SOURCING_JOBS=new Set(Object.keys(JOBS).filter(u=>!/^crawler-(?:posts-tick|fix-draft)\.service$/.test(u)));
const ORCHESTRATOR_UNIT='kol-collector-orchestrator.service';
const ORCHESTRATOR_INGEST_ERR_THRESHOLD=3;
const NAMES={'android:7e9c701e':'Redmi','android:c7dee0b3':'OPPO','web:xhs:default':'web','web:douyin:default':'Douyin web','web:bili:default':'Bilibili web','web:youtube:default':'YouTube web','headless:bili':'Bilibili headless','headless:youtube':'YouTube headless'};
const BAD_AUTH=new Set(['expired','verification_required','restricted','banned']);
const ACTIVITY_UI_FIX_CODES=new Set(['FOLLOW_BUTTON_NOT_FOUND','DM_SEND_CONTROL_UNAVAILABLE','PUBLISH_SHEET_UNCONFIRMED','PUBLISH_CONTENT_MISMATCH','PUBLISH_UNCONFIRMED']);
const ACTIVITY_DATA_HINT_CODES=new Set(['INVALID_USER_ID','USER_AMBIGUOUS']);
const MAX_JOB_RETRIES_PER_DAY=1;
const nameOf=id=>{if(NAMES[id])return NAMES[id];const m=String(id||'').match(/^web:xhs:(.+)$/);return m?`XHS web (${m[1]})`:id;};
const parse=text=>{try{return JSON.parse(text);}catch{return null;}};
const parseUnixTs=v=>/^@\d+/.test(v||'')?+v.slice(1)*1000:null;
const times=n=>n===1?'once':`${n} times`;
const dayBucket=ms=>Math.floor((ms+OFFSET)/DAY);
const redactSecrets=text=>String(text||'').replace(/(Bearer\s+|(?:xsec_token|token|password|secret|cookie|authorization)\s*[=:]\s*)[^\s&;,"']+/gi,'$1<redacted>');
const isDisabledOrMissing=u=>!u||u.loadState==='not-found'||u.unitFileState==='disabled'||u.unitFileState==='not-found'||(u.unitFileState==null&&u.enabled===false);
const isInstalledAndEnabled=u=>{if(!u||isDisabledOrMissing(u))return false;return Boolean(u.enabled||(u.loadState==='loaded'&&u.unitFileState==='static'));};

// One block of Key=Value lines per unit, blocks separated by an empty line.
function parseUnits(text){
 return String(text).split(/\n\s*\n/).map(b=>Object.fromEntries(b.split('\n').filter(l=>l.includes('=')).map(l=>[l.slice(0,l.indexOf('=')),l.slice(l.indexOf('=')+1)]))).filter(u=>u.Id)
  .map(u=>{
   const loadState=u.LoadState||null;
   const unitFileState=u.UnitFileState||(loadState==='not-found'?'not-found':null);
   return {
    id:u.Id,
    enabled:u.UnitFileState==='enabled',
    unitFileState,
    loadState,
    active:u.ActiveState,
    result:u.Result||null,
    ended:parseUnixTs(u.ExecMainExitTimestamp),
    activeEnter:parseUnixTs(u.ActiveEnterTimestamp),
   };
  });
}
const readUnits=()=>new Promise(resolve=>execFile('systemctl',['--user','show','--timestamp=unix','-p','Id,LoadState,UnitFileState,ActiveState,Result,ExecMainExitTimestamp,ActiveEnterTimestamp',...Object.keys(SERVICES),...Object.keys(OPTIONAL_SERVICES),...Object.keys(TIMERS),...Object.keys(JOBS),...Object.keys(AUX_JOBS),...Object.keys(AUX_TIMERS)],
 {timeout:15000},(error,stdout)=>resolve(error&&!stdout?null:parseUnits(stdout))));
const readJobJournal=(unit,{lines=60,sinceMs=null}={})=>{
 const args=['--user','-u',String(unit),'-n',String(lines),'--no-pager'];
 if(typeof sinceMs==='number'&&Number.isFinite(sinceMs)&&sinceMs>0)args.push('--since','@'+Math.floor(sinceMs/1000));
 return new Promise(resolve=>execFile('journalctl',args,{timeout:10000,maxBuffer:2<<20},(error,stdout)=>resolve(error&&!stdout?'':String(stdout||''))));
};
const restartSystemdUnit=unit=>new Promise(resolve=>execFile('systemctl',['--user','start','--no-block',String(unit)],
 {timeout:10000},error=>resolve(!error)));

// Inspect bounded kol-collector-orchestrator.service journal for silent crawl-burn
// ingest failure loops (e.g. V2IngestError / API_TOKEN_MISSING with 0 ok).
const ORCHESTRATOR_INGEST_ERR_RE=/(?:V2IngestError|rockhouse_api_token_missing|API_TOKEN_MISSING)/i;
function inspectOrchestratorJournal(logText){
 const lines=String(logText||'').split('\n').map(l=>l.trim()).filter(Boolean);
 let ingestErrors=0,preflightErrors=0,okCount=0,sampleError=null;
 const platforms=new Set();
 for(const line of lines){
  const jIdx=line.indexOf('{');
  const rec=jIdx>=0?parse(line.slice(jIdx)):null;
  if(rec&&typeof rec==='object'&&typeof rec.event==='string'){
   if(rec.event==='work_item_done'||rec.event==='work_item_ok'){
    okCount++;
   }else if(rec.event==='work_item_error'){
    const err=redactSecrets(String(rec.error||''));
    if(ORCHESTRATOR_INGEST_ERR_RE.test(err)){
     ingestErrors++;
     if(rec.platform)platforms.add(String(rec.platform));
     sampleError=err.slice(0,180);
    }
   }else if(rec.event==='ingest_preflight_failed'){
    preflightErrors++;
    sampleError=redactSecrets(String(rec.error||rec.reason||'ingest_preflight_failed')).slice(0,180);
   }
   continue;
  }
  const safeLine=redactSecrets(line);
  if(/"event"\s*:\s*"work_item_(?:done|ok)"|\bwork_item_(?:done|ok)\b/.test(safeLine)){
   okCount++;
  }else if(/(?:"event"\s*:\s*"work_item_error"|\bwork_item_error\b)/.test(safeLine)&&ORCHESTRATOR_INGEST_ERR_RE.test(safeLine)){
   ingestErrors++;
   sampleError=safeLine.slice(-180);
  }else if(/(?:"event"\s*:\s*"ingest_preflight_failed"|\bingest_preflight_failed\b)/.test(safeLine)){
   preflightErrors++;
   sampleError=safeLine.slice(-180);
  }
 }
 const totalErrors=ingestErrors+preflightErrors;
 return {
  ingestErrors,
  preflightErrors,
  okCount,
  platforms:[...platforms],
  sampleError,
  broken:totalErrors>=ORCHESTRATOR_INGEST_ERR_THRESHOLD&&okCount===0,
 };
}

function orchestratorFinding(logText,windowHours){
 if(!logText)return null;
 const insp=inspectOrchestratorJournal(logText);
 if(!insp.broken)return null;
 const detail=insp.ingestErrors>0
  ?`${insp.ingestErrors} work_item_error(s) with V2IngestError/API_TOKEN_MISSING${insp.preflightErrors?` (+${insp.preflightErrors} preflight_failed)`:''}`
  :`${insp.preflightErrors} ingest_preflight_failed event(s)`;
 return {
  key:'orchestrator_ingest_broken',
  must:true,
  lasting:true,
  kind:'orchestrator_ingest_broken',
  unit:ORCHESTRATOR_UNIT,
  what:`${ORCHESTRATOR_UNIT} silent crawl-burn / ingest failure loop: ${detail} and 0 work_item_done/ok in last ${windowHours} h`+(insp.sampleError?` (${insp.sampleError.slice(0,140)})`:''),
  numbers:{
   unit:ORCHESTRATOR_UNIT,
   ingest_errors:insp.ingestErrors,
   preflight_errors:insp.preflightErrors,
   work_item_ok:insp.okCount,
   platforms:insp.platforms,
   sample_error:insp.sampleError,
  },
 };
}

// Classify a failed sourcing/backfill systemd job journal into:
// 1. prod_schema_drift (RockhouseError 400 validation -> must alert, NEVER retry)
// 2. sourcing_code_error (Python Traceback in xhs-analysis -> Tier-2 draft candidate)
// 3. transient_job_failure (non-timeout transient network/lock/5xx -> safe 1/day auto-retry)
// 4. job_failed (timeout or unknown -> escalate directly)
function classifyJobJournal(unitId,logText,result=null){
 const safe=redactSecrets(logText||'');
 const lines=safe.split('\n').map(l=>l.trim()).filter(Boolean);
 const tail=lines.slice(-35).join('\n').slice(-2500);
 const driftLine=lines.slice().reverse().find(l=>/(?:RockhouseError[^\n]*(?:validation|400|Unrecognized key|Invalid enum|invalid_enum_value|Invalid input|unknown_keys)|(?:validation|400)[^\n]*RockhouseError)/i.test(l));
 if(driftLine){
  return {category:'prod_schema_drift',retryable:false,detail:driftLine.slice(0,220),log_tail:tail};
 }
 const hasTraceback=/Traceback \(most recent call last\):/.test(safe);
 if(hasTraceback){
  const excLine=lines.slice().reverse().find(l=>/\b(KeyError|AttributeError|TypeError|NameError|ValueError|ImportError|ModuleNotFoundError|IndexError|ZeroDivisionError|UnboundLocalError):/.test(l));
  const m=excLine&&excLine.match(/\b(KeyError|AttributeError|TypeError|NameError|ValueError|ImportError|ModuleNotFoundError|IndexError|ZeroDivisionError|UnboundLocalError):/);
  if(m){
   const excType=m[1];
   const op='sourcing.'+String(unitId||'job').replace(/\.service$/,'').replace(/[^a-zA-Z0-9_-]/g,'_');
   return {category:'sourcing_code_error',retryable:false,repo:'xhs-analysis',exc_type:excType,code:'SOURCING_'+excType.toUpperCase(),op,detail:excLine.slice(0,220),log_tail:tail};
  }
 }
 const transientLine=result!=='timeout'&&lines.slice().reverse().find(l=>/(?:ReadTimeout|ConnectTimeout|ConnectionError|ConnectionResetError|ECONNRESET|ETIMEDOUT|URLError|RemoteDisconnected|Temporary failure|HTTP Error 50[234]|502 Bad Gateway|503 Service Unavailable|504 Gateway|database is locked|lock held|CRAWLER_UNAVAILABLE)/i.test(l));
 if(transientLine){
  return {category:'transient_job_failure',retryable:true,detail:transientLine.slice(0,220),log_tail:tail};
 }
 const lastLine=lines.slice().reverse().find(l=>/(?:Error|Exception|FAILED|SIGTERM|timeout|killed|abort)/i.test(l))||lines.at(-1)||null;
 return {category:'job_failed',retryable:false,detail:lastLine?lastLine.slice(0,220):null,log_tail:tail};
}

function unitFindings(units,from,now){
 const out=[];
 const byId=new Map((units||[]).map(u=>[u.id,u]));
 for(const u of units||[]){
  if(SERVICES[u.id]&&u.active!=='active')out.push({key:'service:'+u.id,must:true,lasting:true,kind:'service_down',unit:u.id,what:`${SERVICES[u.id]} is not running (${u.id}: ${u.active})`});
  if(OPTIONAL_SERVICES[u.id]){
   const activeReq=V2_SERVICES[u.id]?isInstalledAndEnabled(u):Boolean(u.enabled&&!isDisabledOrMissing(u));
   if(activeReq&&u.active!=='active')out.push({key:'service:'+u.id,must:true,lasting:true,kind:'service_down',unit:u.id,what:`${OPTIONAL_SERVICES[u.id]} is not running (${u.id}: ${u.active})`});
  }
  if(TIMERS[u.id]){
   const retired=LEGACY_TIMERS.has(u.id)&&isDisabledOrMissing(u);
   if(!retired&&u.enabled&&!isDisabledOrMissing(u)&&u.active!=='active')out.push({key:'timer:'+u.id,must:true,lasting:true,kind:'schedule_stopped',unit:u.id,what:`the schedule of ${TIMERS[u.id]} is stopped (${u.id}: ${u.active})`});
  }
  if(JOBS[u.id]){
   const legacyTimerId=LEGACY_JOB_TO_TIMER[u.id];
   const pairedTimer=legacyTimerId?byId.get(legacyTimerId):null;
   const retired=Boolean(legacyTimerId&&(isDisabledOrMissing(u)||(pairedTimer&&isDisabledOrMissing(pairedTimer))));
   if(!retired&&u.result&&u.result!=='success'&&u.ended>from&&u.ended<=now)out.push({key:`job:${u.id}:${u.ended}`,must:true,kind:'job_failed',unit:u.id,result:u.result,ended:u.ended,what:`the last run of ${JOBS[u.id]} failed (${u.id}: ${u.result})`});
  }
  if(AUX_TIMERS[u.id]){
   const j=AUX_TIMERS[u.id];
   if(u.enabled&&!isDisabledOrMissing(u)&&u.active!=='active')out.push({key:'timer:'+u.id,must:j.must,lasting:true,kind:'schedule_stopped',unit:u.id,...(j.must?{}:{summaryOnly:true}),what:`the schedule of ${j.what} is stopped (${u.id}: ${u.active})`});
  }
  if(AUX_JOBS[u.id]){
   const j=AUX_JOBS[u.id],timer=byId.get(j.timer);
   const live=!isDisabledOrMissing(u)||u.loadState==='loaded';
   const scheduled=!timer||(timer.enabled&&!isDisabledOrMissing(timer));
   if(live&&scheduled&&u.result&&u.result!=='success')out.push({key:'aux:'+u.id,must:j.must,lasting:true,kind:'helper_job_failed',unit:u.id,result:u.result,...(j.must?{}:{summaryOnly:true}),what:`the last run of ${j.what} failed (${u.id}: ${u.result})`});
  }
 }
 return out;
}

// External console leases held continuously past warning threshold while queue
// work is blocked with waiting_resources / DEVICES_BUSY.
function stuckExternalLeaseFindings(db,now,thresholdMs=EXTERNAL_LEASE_STUCK_MS){
 if(!(thresholdMs>0))return [];
 let leases=[];
 try{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='leases'").get())return [];
  leases=db.prepare("SELECT device_id,token,owner,generation,expires FROM leases WHERE owner LIKE 'external:%' AND attempt_id IS NULL AND expires>?").all(now);
 }catch{return [];}
 if(!leases.length)return [];
 let waiting=[];
 try{
  waiting=db.prepare("SELECT json_extract(payload,'$.platform') platform,count(*) n FROM requests WHERE state='waiting_resources' AND reason='DEVICES_BUSY' GROUP BY 1").all();
 }catch{return [];}
 const totalBusy=waiting.reduce((s,r)=>s+Number(r.n||0),0);
 if(!totalBusy)return [];
 const hasActivityTable=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lease_activity'").get());
 const hasEventsTable=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get());
 const devRows=new Map();
 try{
  for(const d of db.prepare('SELECT id,capabilities FROM devices').all()){
   const caps=parse(d.capabilities)||[];
   devRows.set(d.id,new Set(caps.map(c=>c?.platform).filter(Boolean)));
  }
 }catch{}
 const out=[];
 for(const l of leases){
  let acquiredAt=null,lastActivityAt=null;
  if(hasActivityTable){
   try{
    const act=db.prepare('SELECT acquired_at,last_activity_at FROM lease_activity WHERE token=?').get(l.token);
    if(act&&Number.isFinite(act.acquired_at))acquiredAt=act.acquired_at;
    if(act&&Number.isFinite(act.last_activity_at))lastActivityAt=act.last_activity_at;
   }catch{}
  }
  if(!acquiredAt&&hasEventsTable){
   try{
    const ev=db.prepare("SELECT max(created) at FROM events WHERE type='lease.acquired' AND json_extract(payload,'$.device_id')=? AND json_extract(payload,'$.generation')=?").get(l.device_id,l.generation)
     ||db.prepare("SELECT max(created) at FROM events WHERE type='lease.acquired' AND json_extract(payload,'$.device_id')=? AND json_extract(payload,'$.owner')=?").get(l.device_id,l.owner);
    if(ev&&Number.isFinite(ev.at))acquiredAt=ev.at;
   }catch{}
  }
  if(!acquiredAt)continue;
  const heldMs=Math.max(0,now-acquiredAt);
  if(heldMs<=thresholdMs)continue;
  const plats=devRows.get(l.device_id);
  const matched=plats&&plats.size?waiting.filter(w=>plats.has(w.platform)):waiting;
  const waitingCount=matched.reduce((s,r)=>s+Number(r.n||0),0);
  if(!waitingCount)continue;
  const heldMin=Math.floor(heldMs/MIN);
  const idleMin=lastActivityAt?Math.floor(Math.max(0,now-lastActivityAt)/MIN):null;
  const idlePart=idleMin!==null?` (idle ${idleMin} min)`:'';
  const matchedPlatforms=matched.map(r=>r.platform).filter(Boolean);
  out.push({
   key:'external_lease:'+l.device_id,
   must:true,
   lasting:true,
   kind:'external_lease_stuck',
   device:l.device_id,
   what:`${nameOf(l.device_id)} has been held continuously by external lease ${l.owner} for ${heldMin} min${idlePart} while ${waitingCount} request(s) are waiting_resources (DEVICES_BUSY) — release the console session if idle`,
   numbers:{
    device_id:l.device_id,
    owner:l.owner,
    held_minutes:heldMin,
    idle_minutes:idleMin,
    threshold_minutes:Math.round(thresholdMs/MIN),
    waiting_busy_requests:waitingCount,
    platforms:matchedPlatforms,
   },
  });
 }
 return out;
}

// Units that waited in the queue past their deadline (no device could take them),
// grouped by platform: a capacity problem no attempt row ever shows.
function queueDeadlineFindings(db,now,min=QUEUE_DEADLINE_MIN){
 let rows=[];
 try{
  rows=db.prepare(`SELECT json_extract(r.payload,'$.platform') platform,json_extract(r.payload,'$.operation') op,json_extract(r.payload,'$.priority') priority,count(*) n
   FROM units u JOIN requests r ON r.id=u.request_id
   WHERE u.state='failed' AND json_extract(u.error,'$.code')='QUEUE_DEADLINE' AND r.updated>? AND r.updated<=? GROUP BY 1,2,3`).all(now-QUEUE_DEADLINE_WINDOW,now);
 }catch{return [];}
 const byPlat=new Map();
 for(const r of rows){const p=r.platform||'unknown';const e=byPlat.get(p)||{n:0,ops:{}};e.n+=Number(r.n||0);const k=`${r.op||'?'}${r.priority?'/'+r.priority:''}`;e.ops[k]=(e.ops[k]||0)+Number(r.n||0);byPlat.set(p,e);}
 const out=[];
 for(const [plat,e] of byPlat){
  if(e.n<min)continue;
  const ops=Object.entries(e.ops).sort((a,b)=>b[1]-a[1]).map(([k,v])=>`${k}×${v}`).join(', ');
  out.push({key:'queue_deadline:'+plat,must:true,lasting:true,tier:'infra',kind:'queue_deadline_repeated',
   what:`${e.n} ${plat} read unit(s) expired in the queue (QUEUE_DEADLINE) in the last ${QUEUE_DEADLINE_WINDOW/HOUR} h — no capable device had room (${ops})`,
   numbers:{platform:plat,queue_deadline_6h:e.n,threshold:min,by_operation:e.ops}});
 }
 return out;
}

// runtime/audit/unified-audit-latest.json written by xhs-analysis kol-asset-auditor
// (every 6 h). Read tolerantly: missing keys add nothing; device faults are already
// findings of their own, so only other alerts count for ok:false.
function auditFindings(audit,now){
 if(!audit||typeof audit!=='object')return [];
 const out=[];
 const checkedAt=Date.parse(audit.checked_at||'')||Number(audit._mtimeMs)||null;
 if(checkedAt&&now-checkedAt>AUDIT_STALE_MS)out.push({key:'audit:stale',must:true,lasting:true,kind:'audit_stale',
  what:`the unified KOL asset audit has not run for ${Math.floor((now-checkedAt)/HOUR)} h (last ${new Date(checkedAt).toISOString()})`,numbers:{hours_since_audit:Math.floor((now-checkedAt)/HOUR)}});
 const alerts=(Array.isArray(audit.alerts)?audit.alerts:[]).map(String).filter(a=>!/^device_fault:/.test(a));
 const hasNotOk=audit.ok===false&&alerts.length>0;
 const q=audit.qwen_and_crawler?.qwen||audit.qwen||null;
 let qwenStalled=false,qInfo=null;
 if(q&&typeof q==='object'){
  const cur=Number(q.pending_v2_upgrade),prev=Number(q.pending_v2_upgrade_prev);
  const notDecreasing=Number.isFinite(cur)&&Number.isFinite(prev)&&q.pending_v2_upgrade!==null&&q.pending_v2_upgrade_prev!==null&&cur>0&&cur>=prev;
  if(q.stalled===true||notDecreasing){
   qwenStalled=true;
   qInfo={pending_v2_upgrade:Number.isFinite(cur)?cur:null,pending_v2_upgrade_prev:Number.isFinite(prev)?prev:null,pending_detail_ready:q.pending_detail_ready??null,stalled:q.stalled===true};
  }
 }
 if(hasNotOk||qwenStalled){
  const nonQwenAlerts=qwenStalled?alerts.filter(a=>!/^qwen_(?:analyzer|v2_upgrade)_stalled(?:\b|:)/i.test(a)):alerts;
  const parts=[];
  if(hasNotOk&&nonQwenAlerts.length)parts.push(`ok:false (${nonQwenAlerts.slice(0,5).join('; ').slice(0,260)})`);
  else if(hasNotOk&&!qwenStalled)parts.push(`ok:false (${alerts.slice(0,5).join('; ').slice(0,260)})`);
  if(qwenStalled)parts.push(`Qwen KOL analyzer is not working through its backlog: pending_v2_upgrade ${qInfo.pending_v2_upgrade??'?'} (previous audit ${qInfo.pending_v2_upgrade_prev??'?'})${Number.isFinite(Number(qInfo.pending_detail_ready))?`, pending_detail_ready ${qInfo.pending_detail_ready}`:''}`);
  out.push({
   key:'audit:health',
   must:true,
   lasting:true,
   kind:qwenStalled&&!nonQwenAlerts.length?'qwen_analyzer_stalled':'audit_issue',
   what:`the unified KOL asset audit reports an issue — ${parts.join('; ')}`,
   numbers:{...(hasNotOk?{alerts:alerts.slice(0,8)}:{}),...(qwenStalled?qInfo:{})},
  });
 }
 return out;
}
const readAuditFile=file=>{
 if(!file)return null;
 try{const st=fs.statSync(file);const j=JSON.parse(fs.readFileSync(file,'utf8'));if(j&&typeof j==='object')j._mtimeMs=st.mtimeMs;return j;}catch{return null;}
};

function gather(db,{now,from,units=null,orchestratorJournal=null,audit=null}){
 const rows=db.prepare(`SELECT a.device_id device,a.state,a.error,a.finished at,json_extract(r.payload,'$.operation') op FROM attempts a
  JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.finished>? AND a.finished<=? ORDER BY a.rowid`).all(now-14*DAY,now)
  .map(r=>{const e=parse(r.error);return {...r,code:r.state==='succeeded'?null:e?uiCode(e):'UNKNOWN'};});
 const windowHours=Math.round((now-from)/HOUR*10)/10;
 const findings=[...unitFindings(units,from,now)],devices={};
 const orchBreak=orchestratorFinding(orchestratorJournal,windowHours);
 if(orchBreak)findings.push(orchBreak);
 findings.push(...queueDeadlineFindings(db,now),...stuckExternalLeaseFindings(db,now),...auditFindings(audit,now));
 const all=db.prepare('SELECT id,kind,health,quarantined,faults FROM devices').all();
 const faultedDevices=new Set();
 for(const d of all){
  const own=rows.filter(r=>r.device===d.id),win=own.filter(r=>r.at>from),last=own.at(-1);
  devices[nameOf(d.id)]={health:d.quarantined?'quarantined':d.health,reads:win.length,worked:win.filter(r=>r.state==='succeeded').length,reads_24h:own.filter(r=>r.at>now-DAY).length};
  const devFaults=parse(d.faults||'{}')||{};
  const authFaults=Object.entries(devFaults).filter(([,fcode])=>/(?:VERIFICATION|CAPTCHA|LOGIN|RELOGIN|RESTRICT|BANNED)/i.test(String(fcode||'')));
  if(authFaults.length){
   faultedDevices.add(d.id);
   const [plat,fcode]=authFaults[0];
   const extra=authFaults.length>1?` (+${authFaults.length-1} more)`:'';
   findings.push({key:`fault:${d.id}:${plat}`,must:true,lasting:true,kind:'device_auth_fault',device:d.id,code:String(fcode),what:`${nameOf(d.id)} (${plat}) has active fault ${fcode}${extra}; human verification & Resume required (assign to Cyrus for Douyin/Redmi/Web XHS)`});
  }
  // The phones have their own real-time alerts; watch web and headless devices too (skip web_down if auth fault already emitted for this device).
  if(d.kind==='web'&&!faultedDevices.has(d.id)&&(d.quarantined||d.health!=='ready')&&!(last?.at>now-HOUR))
   findings.push({key:'web:'+d.id,must:true,lasting:true,kind:'web_down',device:d.id,what:`the ${nameOf(d.id)} account is ${d.quarantined?'stopped':d.health} and has read nothing for over an hour`+(last?.code?` (last error ${last.code})`:'')});
  if(d.kind==='headless'&&!faultedDevices.has(d.id)&&(d.quarantined||d.health!=='ready'))
   findings.push({key:'headless:'+d.id,must:true,lasting:true,kind:'headless_down',device:d.id,what:`${nameOf(d.id)} is ${d.quarantined?'stopped':d.health}`+(last?.code?` (last error ${last.code})`:'')});
  if(d.health==='ready'&&!d.quarantined&&d.kind!=='headless'&&!['web:douyin:default','web:bili:default','web:youtube:default'].includes(d.id)&&own.length&&!own.some(r=>r.at>now-DAY)&&rows.filter(r=>r.at>now-DAY).length>=20)
   findings.push({key:'idle:'+d.id,kind:'no_reads',what:`${nameOf(d.id)} is ready but has read nothing for 24 hours while the others worked`,numbers:{reads_by_others_24h:rows.filter(r=>r.at>now-DAY).length}});
 }
 // v7 accounts table: flag any account whose auth_state needs human action (deduplicated 1 per device against fault:<device>:<platform>).
 const accounts={};
 const accountFaultedDevices=new Set();
 if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounts'").get()){
  for(const acc of db.prepare('SELECT id,platform,device_id,auth_state,last_verified_at FROM accounts ORDER BY id').all()){
   accounts[acc.id]={platform:acc.platform,device:acc.device_id,auth_state:acc.auth_state};
   if(BAD_AUTH.has(acc.auth_state)){
    if(acc.device_id&&(faultedDevices.has(acc.device_id)||accountFaultedDevices.has(acc.device_id)))continue;
    if(acc.device_id)accountFaultedDevices.add(acc.device_id);
    findings.push({key:'account:'+acc.id,must:true,lasting:true,kind:'account_auth',device:acc.device_id,code:acc.auth_state,what:`account ${acc.id} (${nameOf(acc.device_id||acc.platform)}) auth_state is ${acc.auth_state}; human check/re-login needed`});
   }
  }
 }
 // Our own failures that keep coming back. A platform signal has its own alert.
 const groups=new Map();
 for(const r of rows)if(r.code&&!PLATFORM_SIGNALS.has(r.code)){const k=`${r.device}|${r.op}|${r.code}`;if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);}
 for(const [k,g] of groups){
  const now3=g.filter(r=>r.at>from).length,day=g.filter(r=>r.at>now-DAY).length;
  if(!now3||!(now3>=2||day>=3))continue;
  const {device,op,code}=g[0],same=rows.filter(r=>r.device===device&&r.op===op),after=same.filter(r=>r.at>g.at(-1).at);
  findings.push({key:'repeat:'+k,kind:'repeated_failure',device,op,code,count:g.length,
   what:`${nameOf(device)} ${op} failed with ${code} ${times(now3)} since the last check, ${times(day)} in 24 hours`,
   numbers:{meaning:meaningOf(code,device),since_last_check:now3,in_24h:day,in_14_days:g.length,same_operation_worked_24h:same.filter(r=>r.state==='succeeded'&&r.at>now-DAY).length,worked_after_the_last_failure:after.filter(r=>r.state==='succeeded').length}});
 }
 // Approved follows, DMs and posts that did not happen: their card only turns red.
 const acts=!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='activities'").get()?[]:db.prepare("SELECT id,kind,device_id device,payload,state,decided,done_at at,result FROM activities WHERE done_at>? AND done_at<=? AND state IN ('done','failed','expired') AND kind IN ('follow','dm','post') ORDER BY done_at").all(now-30*DAY,now)
  .map(a=>({...a,code:a.state==='failed'?parse(a.result)?.code||'UNKNOWN':null,who:parse(a.payload)?.nickname||parse(a.payload)?.title||null}));
 const missed=acts.filter(a=>a.at>from&&a.state!=='done'&&(a.state==='failed'||a.decided)),seen=new Set();
 for(const a of missed){
  const k=a.kind==='post'?`post:${a.id}`:`${a.kind}:${a.device}:${a.code||'expired'}`;
  if(seen.has(k))continue;seen.add(k);
  const like=acts.filter(b=>b.kind===a.kind&&b.device===a.device),group=a.kind==='post'?[a]:missed.filter(b=>b.kind===a.kind&&b.device===a.device&&b.code===a.code);
  const who=group.map(b=>b.who).filter(Boolean).slice(0,5).join(', ');
  // Sent, but not seen on our own page afterwards: it may be up, so "failed" would invite a second one.
  const unseen=a.kind==='post'&&a.code==='PUBLISH_UNCONFIRMED';
  findings.push({key:'activity:'+k,ref:group.at(-1).id,kind:a.state==='expired'?'approved_but_not_sent':unseen?'post_sent_but_not_seen':a.kind+'_failed',must:a.kind==='post',...(a.kind==='follow'&&a.state==='expired'?{tier:'infra'}:{}),device:a.device,op:a.kind,code:a.code,count:like.filter(b=>b.code===a.code&&b.state===a.state).length,
   what:unseen?`a post on ${nameOf(a.device)} was sent, but the crawler could not see it afterwards${who?': '+who:''}. It may be online: look at the account's own notes before anything is posted again`:a.state==='expired'?`${group.length} approved ${a.kind}(s) on ${nameOf(a.device)} were not sent in time and expired${who?': '+who:''}`:`${group.length} ${a.kind}(s) on ${nameOf(a.device)} failed with ${a.code}${who?': '+who:''}`,
   numbers:{category:ACTIVITY_UI_FIX_CODES.has(a.code)?'ui_locator':ACTIVITY_DATA_HINT_CODES.has(a.code)?'data_or_disambiguation':'activity',same_result_30_days:like.filter(b=>b.code===a.code&&b.state===a.state).length,worked_30_days:like.filter(b=>b.state==='done').length}});
 }
 const waiting=db.prepare("SELECT count(*) n,min(queued_at) oldest FROM requests WHERE state IN ('queued','waiting_resources')").get();
 if(waiting.n&&waiting.oldest<now-4*HOUR)findings.push({key:'queue',lasting:true,kind:'work_waiting',what:`${waiting.n} read request(s) are waiting, the oldest for ${Math.floor((now-waiting.oldest)/HOUR)} hours`,numbers:{waiting:waiting.n}});
 const fleet_share=collectFleetShare(db,now);
 const web_recoveries_24h={recovered:0,rate_limit_backoffs:0,details:[]};
 if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get()){
  for(const e of db.prepare("SELECT type,payload FROM events WHERE type IN ('device.recovered','device.rate_limit_backoff') AND created>? AND created<=?").all(now-DAY,now)){
   const pl=parse(e.payload)||{};
   if(!String(pl.device_id||'').startsWith('web:'))continue;
   if(e.type==='device.recovered')web_recoveries_24h.recovered++;
   else web_recoveries_24h.rate_limit_backoffs++;
   if(web_recoveries_24h.details.length<10)web_recoveries_24h.details.push({device:pl.device_id,type:e.type,code:pl.code||pl.reason||null});
  }
 }
 return {window_hours:windowHours,devices,...(Object.keys(accounts).length?{accounts}:{}),fleet_share,web_recoveries_24h,waiting:waiting.n,findings};
}

function prompt(facts,playbook=''){
 const system='You run the overall check of a multi-platform data crawler (XHS phones & web, Douyin web, Bilibili web/headless, YouTube web/headless) targeting 65% XHS / 25% Douyin / 10% Bilibili in zero-warmup 24/7 web mode. Code found the items below since the last check; they are correct, use only them and invent nothing. '+
  'For each finding decide whether people should be told now.\n'+
  '- tell true: something stays broken or was lost unless a person or a code change deals with it. That is so when the same failure keeps coming back (in_14_days or same_result_30_days is 4 or more), when nothing worked after the last failure, when prod schema drift or orchestrator ingest breakage is detected, or when approved work was not done.\n'+
  '- tell false: a small number beside many that worked, and it worked again afterwards (including auto-recovered transient Douyin/Bilibili web faults or Bilibili rate-limit backoffs). It still goes into the daily summary.\n'+
  'code_change: only for a finding with a failure code that came 4 times or more (or a verified Python sourcing_code_error): one sentence naming the step of our adapter or sourcing script that keeps failing, from the code, its meaning and the operation; do not say how to fix it, and never ask for retries. Otherwise null.\n'+
  'Return only JSON: {"findings":[{"id":1,"tell":true,"why":"one plain English sentence for partners that cites a number from that finding","code_change":null}]} with one entry for every finding.'+(playbook?'\n\n'+playbook:'');
 const user=JSON.stringify({hours_since_last_check:facts.window_hours,devices:facts.devices,...(facts.accounts?{accounts:facts.accounts}:{}),...(facts.fleet_share?{fleet_share:facts.fleet_share}:{}),...(facts.web_recoveries_24h?{web_recoveries_24h:facts.web_recoveries_24h}:{}),findings:facts.findings.map((f,i)=>({id:i+1,kind:f.kind,what:f.what,...(f.must?{always_told:true}:{}),...(f.numbers||{})}))});
 return {system,user};
}
// One decision per finding, or null when the answer is unusable. A finding the
// model left out is told: it may not disappear by omission.
function parseDecision(text,findings){
 const list=(text?parse(String(text).match(/\{[\s\S]*\}/)?.[0]||''):null)?.findings;
 if(!Array.isArray(list)||!list.some(x=>findings[x?.id-1]&&typeof x.tell==='boolean'))return null;
 return findings.map((f,i)=>{
  const x=list.find(y=>y?.id===i+1&&typeof y.tell==='boolean'),say=v=>typeof v==='string'&&v.trim()?v.trim().slice(0,300):null;
  const canPatch=Boolean(f.code&&!ACTIVITY_DATA_HINT_CODES.has(f.code)&&(f.count>=4||(ACTIVITY_UI_FIX_CODES.has(f.code)&&f.count>=3)||(f.repo==='xhs-analysis'&&f.kind==='sourcing_code_error')));
  return {tell:!!f.must||!x||x.tell,why:say(x?.why),code_change:canPatch?say(x?.code_change):null};
 });
}

// Which device a told finding was about: web:<id>, headless:<id>, fault:<id>:<platform>
// and account:<id> (via facts.accounts or the stored text) all resolve to a device id.
function deviceOfKey(key,told={},facts={}){
 const k=String(key||'');
 let m=k.match(/^(?:web|headless):(.+)$/);if(m)return m[1];
 m=k.match(/^fault:(.+):[^:]+$/);if(m)return m[1];
 m=k.match(/^external_lease:(.+)$/);if(m)return m[1];
 m=k.match(/^account:(.+)$/);if(m){const acc=facts.accounts?.[m[1]];if(acc?.device)return acc.device;}
 if(told.device)return told.device;
 return null;
}

function isCoveredByWatcherAlert(f,w){
 if(!f||!f.device||!['device_auth_fault','account_auth','web_down','headless_down'].includes(f.kind))return false;
 const active=w?.state?.alerts?.[f.device]||w?.state?.heldAlerts?.[f.device];
 if(!active)return false;
 return /(?:DEVICE_FAULT|ACCOUNT_AUTH|DEVICE_DOWN|PHONE_NEEDS_REPAIR|PHONE_VISION_CAPTCHA|VERIFICATION|CAPTCHA|LOGIN|RELOGIN|RESTRICT|BANNED)/i.test(String(active));
}

class Checkup {
 constructor(watcher,{units=readUnits,readJournal=readJobJournal,restartUnit=restartSystemdUnit,readAudit=null}={}){
  const env=watcher?.settings||{};
  const auditFile=env.UNIFIED_AUDIT_FILE||process.env.UNIFIED_AUDIT_FILE||null;
  // Under node --test the real hpc audit file must not leak into fixtures.
  const defaultRead=process.env.NODE_TEST_CONTEXT?()=>null:()=>readAuditFile(auditFile);
  Object.assign(this,{w:watcher,units,readJournal,restartUnit,readAudit:readAudit||defaultRead});
 }
 get state(){return this.w.state.checkup??={told:{},notes:{},jobRetries:{}};}
 async inspectSourcingFailures(findings,now){
  const s=this.state;
  s.jobRetries??={};
  const today=dayBucket(now);
  const kept=[];
  const autoRetried=[];
  for(const f of findings){
   if(f.kind!=='job_failed'||!f.unit||!SOURCING_JOBS.has(f.unit)){kept.push(f);continue;}
   let journal='';
   const sinceMs=f.ended?Math.max(0,f.ended-60*MIN):Math.max(0,now-3*HOUR);
   try{journal=await this.readJournal(f.unit,{sinceMs});}catch{journal='';}
   const cls=classifyJobJournal(f.unit,journal,f.result);
   if(cls.category==='prod_schema_drift'){
    kept.push({...f,kind:'prod_schema_drift',must:true,
     what:`Prod schema drift detected (RockhouseError validation on ${f.unit}) — redeploy required; API rejected payload`+(cls.detail?` (${cls.detail.slice(0,140)})`:''),
     numbers:{unit:f.unit,result:f.result,detail:cls.detail}});
    continue;
   }
   if(cls.category==='transient_job_failure'){
    const prev=s.jobRetries[f.unit];
    const used=prev&&prev.day===today?(prev.count||0):0;
    if(used<MAX_JOB_RETRIES_PER_DAY&&await this.restartUnit(f.unit)){
     s.jobRetries[f.unit]={day:today,at:now,count:used+1};
     const note=`Auto-retried transient failure on ${f.unit} (${used+1}/${MAX_JOB_RETRIES_PER_DAY} today): ${cls.detail||f.result}`;
     s.notes[f.key]={at:now,what:note,why:'safe 1/day transient retry triggered'};
     s.told[f.key]={at:now,what:note,auto_retried:true};
     autoRetried.push(note);
     continue;
    }
    kept.push({...f,must:true,what:`${f.what} (transient retry already used today: ${cls.detail||'escalating'})`,numbers:{unit:f.unit,result:f.result,retried_today:used,detail:cls.detail}});
    continue;
   }
   if(cls.category==='sourcing_code_error'){
    kept.push({...f,kind:'sourcing_code_error',must:true,repo:'xhs-analysis',device:`sourcing:${f.unit}`,code:cls.code,op:cls.op,count:1,log_tail:cls.log_tail,
     what:`${f.what} (${cls.exc_type} in xhs-analysis — queued for Tier-2 fix draft)`,
     numbers:{unit:f.unit,result:f.result,exc_type:cls.exc_type,detail:cls.detail}});
    continue;
   }
   kept.push({...f,numbers:{...(f.numbers||{}),unit:f.unit,result:f.result,...(cls.detail?{detail:cls.detail}:{})}});
  }
  for(const [u,v] of Object.entries(s.jobRetries))if(v.day<today-1)delete s.jobRetries[u];
  if(autoRetried.length)this.w.journal('Sourcing auto-retry',autoRetried.join('\n'));
  return kept;
 }
 async cycle(now){
  const s=this.state,slot=Math.floor((now+OFFSET)/EVERY);
  if(s.slot===slot)return;
  // Everything since the last check, so a stopped watcher leaves no hole.
  const from=Math.max(s.at??now-EVERY,now-DAY);
  const units=await this.units();
  let orchestratorJournal=null;
  const orch=(units||[]).find(u=>u.id===ORCHESTRATOR_UNIT);
  if(orch&&orch.active==='active'){
   const sinceMs=Math.max(from,Number.isFinite(orch.activeEnter)&&orch.activeEnter<=now?orch.activeEnter:0);
   try{orchestratorJournal=await this.readJournal(ORCHESTRATOR_UNIT,{lines:2000,sinceMs});}catch{orchestratorJournal='';}
  }
  let audit=null;
  try{audit=await this.readAudit();}catch{audit=null;}
  const facts=gather(this.w.db,{now,from,units,orchestratorJournal,audit});
  if(!units)facts.findings.push({key:'systemd',lasting:true,kind:'check_incomplete',what:'the state of the services and schedules could not be read'});
  const open=new Set(facts.findings.map(f=>f.key));
  const rawFresh=[];
  for(const f of facts.findings){
   if(f.summaryOnly){if(!s.notes[f.key])s.notes[f.key]={at:now,what:f.what,why:'helper unit (summary only)'};continue;}
   if(isCoveredByWatcherAlert(f,this.w)){s.notes[f.key]={at:now,what:f.what,why:'already alerted by watcher'};continue;}
   if(!s.told[f.key])rawFresh.push(f);
  }
  const fresh=await this.inspectSourcingFailures(rawFresh,now);
  // A follow or DM that fails like one already told goes into the daily summary.
  for(const f of facts.findings)if(s.told[f.key]&&f.ref&&s.told[f.key].ref!==f.ref)s.notes[f.key+':'+f.ref]??={at:now,what:f.what};
  let decision=null;
  if(fresh.length){
   const {system,user}=prompt({...facts,findings:fresh},this.w.playbookContext?.()||'');
   decision=parseDecision(await this.w.ask(system,user,{maxTokens:300+150*fresh.length,timeoutMs:120000}),fresh);
   // A busy model gets half an hour; a check is never skipped because of it.
   if(!decision&&this.w.state.model?.up!==false&&now-(s.waiting??=now)<RETRY){if(typeof this.w.writeDailySummarySnapshot==='function')this.w.writeDailySummarySnapshot(now,{facts});return;}
  }
  delete s.waiting;
  const told=[],actionLines=[],infraLines=[],requests=[];
  fresh.forEach((f,i)=>{
   const d=decision?.[i]||{tell:true,why:null,code_change:null};
   if(!d.tell){s.notes[f.key]={at:now,what:f.what,why:d.why};return;}
   const codeHint=d.code_change||(f.kind==='sourcing_code_error'&&f.numbers?.detail?f.numbers.detail:null);
   const asked=codeHint&&!this.w.codeAsked(now,f.code,f.op);
   if(asked)requests.push({...(f.repo?{repo:f.repo}:{}),...(f.unit?{unit:f.unit}:{}),...(f.log_tail?{log_tail:f.log_tail}:{}),device:f.device,failure:f.code,op:f.op,request:codeHint,times:f.count});
   told.push(f);
   const line=`- ${f.what}`+(d.why?`\n  ${this.w.modelName}: ${d.why}`:'')+(asked?`\n  Our code to look at: ${codeHint}`:'');
   if(f.tier==='infra'){
    infraLines.push(line);
    s.notes[f.key]={at:now,what:f.what,why:d.why||'infra tier'};
   }else{
    delete s.notes[f.key];
    actionLines.push(line);
   }
  });
  const over=Object.entries(s.told).filter(([k,v])=>v.lasting&&!open.has(k));
  for(const [k,v] of over){
   let live='';
   const devId=deviceOfKey(k,v,facts);
   const dev=devId?facts.devices[nameOf(devId)]:null;
   if(dev)live=` (now ${dev.health}, ${dev.worked}/${dev.reads} reads ok in last ${facts.window_hours} h)`;
   infraLines.push(`- Resolved${live}: previous alert cleared — ${v.what}`);
  }
  const by=!fresh.length?null:decision?this.w.state.model?.served||'local':'rule';
  if(actionLines.length){
   const actionKeys=told.filter(f=>f.tier!=='infra').map(f=>f.key).sort().join(',');
   if(!await this.w.feishu(`Crawler check${by==='rule'?' by the fixed rule (the local model gave no usable answer)':by?' by '+this.w.modelName:''}, last ${facts.window_hours} h\n${actionLines.join('\n')}`,{tier:'action',key:`checkup:${actionKeys}`,source:'crawler-checkup'}))return;   // sent again next cycle
  }
  if(infraLines.length){
   const infraKeys=[...told.filter(f=>f.tier==='infra').map(f=>f.key),...over.map(([k])=>'resolved:'+k)].sort().join(',');
   await this.w.feishu(`Crawler check (infra)${by==='rule'?' by the fixed rule (the local model gave no usable answer)':by?' by '+this.w.modelName:''}, last ${facts.window_hours} h\n${infraLines.join('\n')}`,{tier:'infra',key:`checkup-infra:${infraKeys}`,source:'crawler-checkup',alreadyJournaled:true});
  }
  const allLines=[...actionLines,...infraLines];
  for(const r of requests)this.w.codeRequest(now,r);
  for(const f of told)s.told[f.key]={at:now,what:f.what,...(f.device?{device:f.device}:{}),...(f.ref?{ref:f.ref}:{}),...(f.lasting?{lasting:true}:{})};
  for(const [k] of over)delete s.told[k];
  for(const [k,v] of Object.entries(s.told))if(!open.has(k)&&!v.lasting&&now-v.at>=DAY)delete s.told[k];
  for(const [k,v] of Object.entries(s.notes))if(now-v.at>=DAY)delete s.notes[k];
  Object.assign(s,{slot,at:now,last:{at:now,findings:facts.findings.length,told:told.length,by}});
  this.w.append('checkup.jsonl',JSON.stringify({agent:'crawler',at:now,from,by,...facts,decision,told:told.map(f=>f.key)})+'\n');
  if(allLines.length)this.w.journal('Overall check',allLines.join('\n'));
  if(typeof this.w.writeDailySummarySnapshot==='function')this.w.writeDailySummarySnapshot(now,{facts});
 }
 // What the model kept for the daily summary instead of telling at once.
 notes(since){return Object.values(this.state.notes).filter(n=>n.at>=since).map(n=>n.what);}
}
module.exports={Checkup,gather,prompt,parseDecision,parseUnits,unitFindings,queueDeadlineFindings,stuckExternalLeaseFindings,EXTERNAL_LEASE_STUCK_MS,auditFindings,readAuditFile,deviceOfKey,isCoveredByWatcherAlert,AUX_JOBS,readUnits,classifyJobJournal,readJobJournal,restartSystemdUnit,inspectOrchestratorJournal,orchestratorFinding,V2_SERVICES,TIMERS,JOBS,LEGACY_JOB_TO_TIMER,SOURCING_JOBS,ORCHESTRATOR_UNIT,EVERY};

