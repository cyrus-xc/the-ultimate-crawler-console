'use strict';
// The systemd side of the overall check (checkup.js): which units belong to the
// crawler and its pipelines, whether they run, and what a failed job's journal says.
const {execFile}=require('node:child_process');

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
 'crawler-device-telemetry.service':{timer:'crawler-device-telemetry.timer',what:'the phone battery and heat readings',must:true},
 'qs-watchdog.service':{timer:'qs-watchdog.timer',what:'the quickshell watchdog',must:false},
};
const AUX_TIMERS=Object.fromEntries(Object.values(AUX_JOBS).map(j=>[j.timer,j]));
const LEGACY_TIMERS=new Set(Object.values(LEGACY_JOB_TO_TIMER));
const SOURCING_JOBS=new Set(Object.keys(JOBS).filter(u=>!/^crawler-(?:posts-tick|fix-draft)\.service$/.test(u)));
const ORCHESTRATOR_UNIT='kol-collector-orchestrator.service';
const ORCHESTRATOR_INGEST_ERR_THRESHOLD=3;
const DAY=24*3600000,OFFSET=8*3600000;
const parse=text=>{try{return JSON.parse(text);}catch{return null;}};
const parseUnixTs=v=>/^@\d+/.test(v||'')?+v.slice(1)*1000:null;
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
// 2. sourcing_code_error (Python Traceback in xhs-analysis -> offline fix draft)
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
module.exports={SERVICES,V2_SERVICES,OPTIONAL_SERVICES,TIMERS,JOBS,LEGACY_JOB_TO_TIMER,AUX_JOBS,SOURCING_JOBS,ORCHESTRATOR_UNIT,parse,dayBucket,parseUnits,readUnits,readJobJournal,restartSystemdUnit,inspectOrchestratorJournal,orchestratorFinding,classifyJobJournal,unitFindings};
