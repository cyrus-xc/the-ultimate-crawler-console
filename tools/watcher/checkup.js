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
const fs=require('node:fs');
const {uiCode}=require('../../service/store');
const {isAuthCode}=require('../../service/auth_risk');
const {meaningOf,PLATFORM_SIGNALS}=require('./facts');
const {collectFleetShare}=require('./behavior_planner');
const {loadPhoneProxies,detectProxyCollisions}=require('./phone_proxy');
const {brakedDevices,xhsPhones,outLines,XHS_FLEET}=require('./brake_report');
const {stamp}=require('./common');
const units=require('./checkup_units');
const {parse,dayBucket,unitFindings,orchestratorFinding,classifyJobJournal,readUnits,readJobJournal,restartSystemdUnit,SOURCING_JOBS,ORCHESTRATOR_UNIT}=units;

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,OFFSET=8*HOUR,EVERY=3*HOUR;
const RETRY=30*MIN;          // how long a check waits for the model before it goes without
const QUEUE_DEADLINE_WINDOW=6*HOUR;
const QUEUE_DEADLINE_MIN=Number(process.env.CHECKUP_QUEUE_DEADLINE_MIN)>0?Number(process.env.CHECKUP_QUEUE_DEADLINE_MIN):6;
// The crawler knows no other repository (test/repository-boundary): the audit file path
// is operator configuration (UNIFIED_AUDIT_FILE in ~/.config/crawler-watcher.env); unset = off.
const AUDIT_STALE_MS=8*HOUR;
const EXTERNAL_LEASE_STUCK_MS=Number(process.env.CHECKUP_EXTERNAL_LEASE_STUCK_MS)>0?Number(process.env.CHECKUP_EXTERNAL_LEASE_STUCK_MS):30*MIN;
const NAMES={'android:7e9c701e':'Redmi','android:c7dee0b3':'OPPO','web:xhs:default':'web','web:douyin:default':'Douyin web','web:bili:default':'Bilibili web','web:youtube:default':'YouTube web','headless:bili':'Bilibili headless','headless:youtube':'YouTube headless'};
const BAD_AUTH=new Set(['expired','verification_required','restricted','banned']);
const ACTIVITY_UI_FIX_CODES=new Set(['FOLLOW_BUTTON_NOT_FOUND','DM_SEND_CONTROL_UNAVAILABLE','PUBLISH_SHEET_UNCONFIRMED','PUBLISH_CONTENT_MISMATCH','PUBLISH_UNCONFIRMED']);
const ACTIVITY_DATA_HINT_CODES=new Set(['INVALID_USER_ID','USER_AMBIGUOUS']);
const MAX_JOB_RETRIES_PER_DAY=1;
const nameOf=id=>{if(NAMES[id])return NAMES[id];const m=String(id||'').match(/^web:xhs:(.+)$/);return m?`XHS web (${m[1]})`:id;};
const times=n=>n===1?'once':`${n} times`;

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

function proxyIsolationFindings(db,{proxyConfig=undefined,proxyAudit=null}={}){
 let audit=proxyAudit;
 if(!audit){
  const cfg=proxyConfig!==undefined?proxyConfig:(process.env.NODE_TEST_CONTEXT?null:loadPhoneProxies());
  if(!cfg||typeof cfg!=='object')return {findings:[],summary:null};
  let registered=[];
  try{registered=db.prepare("SELECT id FROM devices WHERE kind='android' ORDER BY id").all().map(r=>r.id);}catch{}
  if(!registered.length&&!Object.keys(cfg).some(k=>!k.startsWith('_')))return {findings:[],summary:null};
  audit=detectProxyCollisions(cfg,{registeredDevices:registered});
 }
 const findings=[];
 for(const c of audit.hard_collisions||[]){
  findings.push({
   key:`proxy_ip_collision:${c.subtype}:${c.key}`,
   must:true,lasting:true,kind:'proxy_ip_collision',code:'IP_COLLISION',
   what:`Fleet phone proxy IP/endpoint collision (${c.subtype}=${c.key}): ${c.devices.map(nameOf).join(', ')} share egress — assign dedicated proxies immediately`,
   numbers:{subtype:c.subtype,key:c.key,devices:c.devices},
  });
 }
 for(const c of audit.asn_collisions||[]){
  const isErr=c.severity==='error';
  findings.push({
   key:`proxy_asn_collision:${c.key}`,
   must:isErr,lasting:true,...(isErr?{}:{tier:'infra'}),kind:'proxy_asn_collision',code:'ASN_COLLISION',
   what:`Fleet phone proxy ASN overlap (${c.key}): ${c.devices.map(nameOf).join(', ')} share the same carrier ASN`,
   numbers:{asn:c.key,severity:c.severity,devices:c.devices},
  });
 }
 return {findings,summary:audit.summary||null};
}

function gather(db,{now,from,units=null,orchestratorJournal=null,audit=null,proxyConfig=undefined,proxyAudit=null}){
 const rows=db.prepare(`SELECT a.device_id device,a.state,a.error,a.finished at,json_extract(r.payload,'$.operation') op FROM attempts a
  JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.finished>? AND a.finished<=? ORDER BY a.rowid`).all(now-14*DAY,now)
  .map(r=>{const e=parse(r.error);return {...r,code:r.state==='succeeded'?null:e?uiCode(e):'UNKNOWN'};});
 const windowHours=Math.round((now-from)/HOUR*10)/10;
 const findings=[...unitFindings(units,from,now)],devices={};
 const orchBreak=orchestratorFinding(orchestratorJournal,windowHours);
 if(orchBreak)findings.push(orchBreak);
 const proxyIso=proxyIsolationFindings(db,{proxyConfig,proxyAudit});
 findings.push(...queueDeadlineFindings(db,now),...stuckExternalLeaseFindings(db,now),...auditFindings(audit,now),...proxyIso.findings);
 const all=db.prepare('SELECT id,kind,health,quarantined,faults FROM devices').all();
 const faultedDevices=new Set();
 for(const d of all){
  const own=rows.filter(r=>r.device===d.id),win=own.filter(r=>r.at>from),last=own.at(-1);
  devices[nameOf(d.id)]={health:d.quarantined?'quarantined':d.health,reads:win.length,worked:win.filter(r=>r.state==='succeeded').length,reads_24h:own.filter(r=>r.at>now-DAY).length};
  const devFaults=parse(d.faults||'{}')||{};
  const authFaults=Object.entries(devFaults).filter(([,fcode])=>isAuthCode(fcode));
  if(authFaults.length){
   faultedDevices.add(d.id);
   const [plat,fcode]=authFaults[0];
   const extra=authFaults.length>1?` (+${authFaults.length-1} more)`:'';
   const restrictedFault=String(fcode)==='XHS_ACCOUNT_RESTRICTED';
   findings.push({key:`fault:${d.id}:${plat}`,must:true,lasting:true,kind:'device_auth_fault',device:d.id,code:String(fcode),what:restrictedFault
    ?`${nameOf(d.id)} (${plat}) has account risk restriction ${fcode}${extra} (461/300011 risk control, NOT logged out / re-login needed); wait out clean rest and canary-verify before resuming`
    :`${nameOf(d.id)} (${plat}) has active fault ${fcode}${extra}; human verification & Resume required (assign to Cyrus for Douyin/Redmi/Web XHS)`});
  }
  // The phones have their own real-time alerts; watch web and headless devices too (skip web_down if auth fault already emitted for this device).
  if(d.kind==='web'&&!faultedDevices.has(d.id)&&(d.quarantined||d.health!=='ready')&&!(last?.at>now-HOUR))
   findings.push({key:'web:'+d.id,must:true,lasting:true,kind:'web_down',device:d.id,what:`the ${nameOf(d.id)} account is ${d.quarantined?'stopped':d.health} and has read nothing for over an hour`+(last?.code?` (last error ${last.code})`:'')});
  if(d.kind==='headless'&&!faultedDevices.has(d.id)&&(d.quarantined||d.health!=='ready'))
   findings.push({key:'headless:'+d.id,must:true,lasting:true,kind:'headless_down',device:d.id,what:`${nameOf(d.id)} is ${d.quarantined?'stopped':d.health}`+(last?.code?` (last error ${last.code})`:'')});
  if(d.health==='ready'&&!d.quarantined&&d.kind!=='headless'&&!['web:douyin:default','web:bili:default','web:youtube:default'].includes(d.id)&&own.length&&!own.some(r=>r.at>now-DAY)&&rows.filter(r=>r.at>now-DAY).length>=20)
   findings.push({key:'idle:'+d.id,kind:'no_reads',what:`${nameOf(d.id)} is ready but has read nothing for 24 hours while the others worked`,numbers:{reads_by_others_24h:rows.filter(r=>r.at>now-DAY).length}});
 }
 // A brake ends by itself and its device still reads as "ready": with both XHS phones in one, every check here was green.
 const phones=xhsPhones(db,now),noPhone=phones.length>0&&phones.every(p=>p.out);
 for(const b of brakedDevices(db,now,nameOf))findings.push({key:'brake:'+b.device_id,lasting:true,tier:noPhone&&phones.some(p=>p.id===b.device_id)?'action':'infra',kind:'device_braked',device:b.device_id,code:b.reason,
  what:`${b.name} rests until ${stamp(Date.parse(b.brake_until))} (UTC+8) after ${b.reason||'a platform signal'}${b.repeat?', the second one in a row':''}`,numbers:{hours_remaining:b.hours_remaining}});
 if(noPhone)findings.push({key:'xhs_android:exhausted',must:true,lasting:true,kind:'xhs_android_exhausted',device:XHS_FLEET,code:'XHS_ANDROID_EXHAUSTED',
  what:`no XHS phone can work now (0 of ${phones.length}) — ${outLines(db,now,nameOf).map(l=>l.slice(2)).join('; ')}`,numbers:{phones:phones.length,out:Object.fromEntries(phones.map(p=>[p.id,p.out]))}});
 // v7 accounts table: flag any account whose auth_state needs human action (deduplicated 1 per device against fault:<device>:<platform>).
 const accounts={};
 const accountFaultedDevices=new Set();
 if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounts'").get()){
  for(const acc of db.prepare('SELECT id,platform,device_id,auth_state,last_verified_at FROM accounts ORDER BY id').all()){
   accounts[acc.id]={platform:acc.platform,device:acc.device_id,auth_state:acc.auth_state};
   if(BAD_AUTH.has(acc.auth_state)){
    if(acc.device_id&&(faultedDevices.has(acc.device_id)||accountFaultedDevices.has(acc.device_id)))continue;
    if(acc.device_id)accountFaultedDevices.add(acc.device_id);
    findings.push({key:'account:'+acc.id,must:true,lasting:true,kind:'account_auth',device:acc.device_id,code:acc.auth_state,what:acc.auth_state==='restricted'
     ?`account ${acc.id} (${nameOf(acc.device_id||acc.platform)}) auth_state is restricted (account risk restriction, NOT logged out / re-login needed); wait out clean rest and canary-verify`
     :`account ${acc.id} (${nameOf(acc.device_id||acc.platform)}) auth_state is ${acc.auth_state}; human check/re-login needed`});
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
 return {window_hours:windowHours,devices,...(Object.keys(accounts).length?{accounts}:{}),fleet_share,web_recoveries_24h,...(proxyIso.summary?{proxy_isolation:proxyIso.summary}:{}),waiting:waiting.n,findings};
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
 let m=k.match(/^(?:web|headless|brake):(.+)$/);if(m)return m[1];
 m=k.match(/^fault:(.+):[^:]+$/);if(m)return m[1];
 m=k.match(/^external_lease:(.+)$/);if(m)return m[1];
 m=k.match(/^account:(.+)$/);if(m){const acc=facts.accounts?.[m[1]];if(acc?.device)return acc.device;}
 if(told.device)return told.device;
 return null;
}

function isCoveredByWatcherAlert(f,w){
 const alertOf=id=>w?.state?.alerts?.[id]||w?.state?.heldAlerts?.[id];
 // One alert stands for all the phones, unless each has its own (alerts() in watcher.js).
 if(f?.kind==='xhs_android_exhausted')return !!alertOf(XHS_FLEET)||Object.keys(f.numbers.out).every(alertOf);
 if(f?.kind==='device_braked')return !!alertOf(f.device)||f.tier==='action'&&!!alertOf(XHS_FLEET);
 if(!f||!f.device||!['device_auth_fault','account_auth','web_down','headless_down'].includes(f.kind))return false;
 const active=alertOf(f.device);
 if(!active)return false;
 return /DEVICE_FAULT|ACCOUNT_AUTH|DEVICE_DOWN|PHONE_NEEDS_REPAIR/.test(active)||isAuthCode(active);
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
     what:`${f.what} (${cls.exc_type} in xhs-analysis — queued for a fix draft that a person reviews)`,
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
  // What the brain may still mend (qwen_brain.js): our own failures that keep coming back, not what waits for a person.
  const open_cases=facts.findings.filter(f=>f.device&&f.code&&/^repeated_failure$|_failed$/.test(f.kind)).slice(0,5).map(({device,code,kind,what})=>({device,code,kind,what}));
  Object.assign(s,{slot,at:now,open:open_cases,last:{at:now,findings:facts.findings.length,told:told.length,by}});
  this.w.append('checkup.jsonl',JSON.stringify({agent:'crawler',at:now,from,by,...facts,decision,told:told.map(f=>f.key)})+'\n');
  if(allLines.length)this.w.journal('Overall check',allLines.join('\n'));
  if(typeof this.w.writeDailySummarySnapshot==='function')this.w.writeDailySummarySnapshot(now,{facts});
 }
 // Whether what a note says is over. Only states can be: a note of something that
 // happened (a failed follow, a repeated error) stays as it is.
 noteOver(key,note,deadlines){
  const [kind,...rest]=key.split(':'),id=rest.join(':'),db=this.w.db;
  const device=d=>db.prepare('SELECT health,quarantined,faults FROM devices WHERE id=?').get(d);
  try{
   if(kind==='queue_deadline')return !deadlines.has(key);
   if(kind==='fault'){const d=device(rest.slice(0,-1).join(':'));return !!d&&!(parse(d.faults||'{}')||{})[rest.at(-1)];}
   if(kind==='account'){const a=db.prepare('SELECT auth_state FROM accounts WHERE id=?').get(id);return !!a&&!BAD_AUTH.has(a.auth_state);}
   if(kind==='web'||kind==='headless'){const d=device(id);return !!d&&d.health==='ready'&&!d.quarantined;}
   if(kind==='brake')return !brakedDevices(db,this.w.now()).some(b=>b.device_id===id);
   if(kind==='xhs_android')return xhsPhones(db,this.w.now()).some(p=>!p.out);
   if(kind==='idle')return !!db.prepare('SELECT 1 FROM attempts WHERE device_id=? AND finished>? LIMIT 1').get(id,note.at);
  }catch{}
  return false;
 }
 // The notes for the daily summary, what still holds apart from what is over. A note
 // is written once and kept a day, so on 12-23 the OPPO's cleared restriction and the
 // Bilibili deadlines of the morning before still read as current.
 noteGroups(since,now=this.w.now()){
  const deadlines=new Map(queueDeadlineFindings(this.w.db,now,1).map(f=>[f.key,f])),out={active:[],resolved:[]};
  for(const [key,n] of Object.entries(this.state.notes)){
   if(n.at<since)continue;
   if(this.noteOver(key,n,deadlines))out.resolved.push(n.what);
   else out.active.push(deadlines.get(key)?.what??n.what);
  }
  return out;
 }
 // What the model kept for the daily summary instead of telling at once.
 notes(since){return Object.values(this.state.notes).filter(n=>n.at>=since).map(n=>n.what);}
}
module.exports={...units,Checkup,gather,prompt,parseDecision,queueDeadlineFindings,stuckExternalLeaseFindings,EXTERNAL_LEASE_STUCK_MS,auditFindings,proxyIsolationFindings,readAuditFile,deviceOfKey,isCoveredByWatcherAlert,EVERY};
