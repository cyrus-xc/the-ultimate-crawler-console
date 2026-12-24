'use strict';
// Human activity for web XHS accounts, run inside pacing breaks, and now and
// then when the account has no collection work, so it never takes time from
// collection (never in the account's sleep window):
//   browse   explore-feed browsing, up to a daily budget
//   follow   one proposed creator; approved by a person, or automatically
//            after its notice window unless rejected; at most followsPerDay
//   publish  an approved post; never without an explicit approval
// Proposals and decisions live in SQLite (table activities).
const fs=require('node:fs'),path=require('node:path');
const {problem}=require('./contract');
const {seeded}=require('./pacer');
const {applyReroutes}=require('./activity_reroute');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,OFFSET=8*HOUR;
const localDay=now=>Math.floor((now+OFFSET)/DAY)*DAY-OFFSET;
// Activity day rolls at 04:00 CST so late-night active windows (e.g. 21:00-25:00)
// count 00:00-01:00 sends toward that evening instead of consuming the next day's quota.
const ACTIVITY_DAY_START=4*HOUR;
const activityDay=now=>localDay(now-ACTIVITY_DAY_START)+ACTIVITY_DAY_START;
const OWNER='local:web-activity',FOLLOW_TTL=2*DAY;
// topics: a phone reads topic suggestions and view counts in the note editor
// (read only, never published), so it needs no person's approval.
const KINDS=new Set(['follow','dm','post','topics']);
const ALIAS={publish:'post'};
// SQL: the activity is not a dry run.
const REAL="coalesce(json_extract(payload,'$.dry_run'),0)=0";
// The publish button was tapped and only our look at the note failed: it may be
// up (P112, 12-08, was), so the next post waits its days as after any post.
const MAYBE_POSTED="(kind='post' AND state='failed' AND json_extract(result,'$.code')='PUBLISH_UNCONFIRMED')";
const clock=t=>{const [h,m]=String(t).split(':').map(Number);return (h*60+m)*MIN;};
function loadPlan(file=path.join(__dirname,'..','config','activity.json')){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return {devices:{}};}}
const accountFault=/LOGIN|VERIFICATION|ACCOUNT|RELOGIN|RESTRICTED/;
// Reply flow columns on dm_threads. reply_for = the last_in_at the reading is
// for; status 'no_response' = the creator stayed silent NO_RESPONSE_MS after
// our last message: nothing more is ever sent to that creator (any account)
// until they write again.
const THREAD_COLUMNS={reply_class:'TEXT',reply_wechat:'TEXT',reply_for:'INTEGER',reply_action:'TEXT',reply_action_at:'INTEGER',
 reply_action_by:'TEXT',wechat_saved:'TEXT',wechat_pending:'INTEGER',status:'TEXT',status_at:'INTEGER'};
const REPLY_CLASSES=new Set(['interested','question','declined','gave_contact','other','unclassified']);
const REPLY_ACTIONS=new Set(['sent','saved','skipped']);
// status values the pipeline's outreach sync reads:
// wechat_saved (written to kol_users.wx_id), wechat_saved_pending (decided, the
// write failed or waits), no_response (3-day silence, set here only).
const SAVE_STATUS=new Set(['wechat_saved','wechat_saved_pending']);
const NO_RESPONSE_MS=3*DAY;
// A creator whose follow or DM ended on one of these is left alone by that device
// for a week: follow #185 failed on OPPO and 89 min later #188 was approved for the
// same creator on the same phone (12-22). One that got our account restricted is left
// alone by every account: it could take the phones out one after another.
const TARGET_QUARANTINE_MS=7*DAY;
// An approved activity that still has not run after this long is reported once.
const STALE_APPROVED_MS=72*HOUR,STALE_CHECK_MS=10*MIN;
// A phone that was out (brake, restriction) had no chance to do its approved work:
// nothing expires before this many whole active windows have passed since it came
// back. 12-23: #180/#182/#184 expired 24 min after a brake ended at 09:09, before
// the first window (12:00).
const RETURN_WINDOWS=2;
// An opening DM whose follow failed or expired is withdrawn after a day; until then
// the same creator's follow may be proposed again and the DM still go out.
const ORPHAN_DM_MS=DAY;

class WebActivity {
 constructor(store,adapters,{pacer=null,random=Math.random,onError=()=>{},browseMinutesPerDay=90,followsPerDay=5,
  followGapMs=30*MIN,postsPerWeek=2,followNoticeMs=2*HOUR,autoApproveFollow=process.env.FOLLOW_AUTO_APPROVE!=='0',plan=loadPlan(),phoneActivity=false,stallMs={browse:7*MIN,other:20*MIN}}={}){
  // Phones follow/DM/post only when phoneActivity is on (PHONE_ACTIVITY=1),
  // whatever adapter a phone happens to have.
  Object.assign(this,{store,adapters,pacer,random,onError,browseMinutesPerDay,followsPerDay,followGapMs,postsPerWeek,followNoticeMs,autoApproveFollow,plan,phoneActivity,stallMs});
  this.running=new Map();this.closing=false;this.idleAt=new Map();this.freeSince=new Map();this.wantCache=new Map();
  store.db.exec(`CREATE TABLE IF NOT EXISTS activities (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, device_id TEXT NOT NULL, payload TEXT NOT NULL,
    state TEXT NOT NULL, note TEXT, created INTEGER NOT NULL, auto_at INTEGER, decided INTEGER, decided_by TEXT,
    done_at INTEGER, result TEXT);
   CREATE TABLE IF NOT EXISTS web_browse (device_id TEXT NOT NULL, day INTEGER NOT NULL, ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(device_id,day));
   CREATE TABLE IF NOT EXISTS dm_threads (device_id TEXT NOT NULL, user_id TEXT NOT NULL, nickname TEXT, profile_url TEXT,
    messages TEXT NOT NULL DEFAULT '[]', last_in_at INTEGER, notified_at INTEGER, checked_at INTEGER, PRIMARY KEY(device_id,user_id));`);
  this.store.db.prepare("UPDATE activities SET kind='post' WHERE kind='publish'").run();
  // Reply flow (added 2026-12): the bridge's reading of the latest creator
  // reply, what a person did with it, and a creator who went silent.
  const cols=new Set(this.store.db.prepare('PRAGMA table_info(dm_threads)').all().map(c=>c.name));
  for(const [name,type] of Object.entries(THREAD_COLUMNS))if(!cols.has(name))this.store.db.exec(`ALTER TABLE dm_threads ADD COLUMN ${name} ${type}`);
  if(!this.store.db.prepare('PRAGMA table_info(activities)').all().some(c=>c.name==='stale_at'))this.store.db.exec('ALTER TABLE activities ADD COLUMN stale_at INTEGER');
 }
 now(){return this.store.now();}
 // phoneActivity: true (every phone) or a Set of phone ids (e.g. a new account waits).
 capable(d){const on=this.phoneActivity;return !!this.adapters.get(d.id)?.activity&&(d.kind==='web'||d.kind==='android'&&(on===true||on instanceof Set&&on.has(d.id)));}
 // "kinds" in config/activity.json: the only activities an account runs (a new
 // account starts with follows). Without it, all.
 allows(id,kind){const cfg=this.settingsFor(id);if(!cfg&&/^web:xhs:(?!default$)/.test(id))return false;const k=cfg?.kinds;return !Array.isArray(k)||k.includes(kind);}
 device(id){
  const d=this.store.devices().find(x=>x.id===id);
  if(!d||!['web','android'].includes(d.kind)||!this.capable(d))throw problem('ACTIVITY_DEVICE_REQUIRED',404);
  return d;
 }
 hasPacing(){return !!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='device_pacing'").get();}
 // Why this device takes no new proposal now, or null.
 held(d,now=this.now()){
  if(d.quarantined)return 'ACTIVITY_DEVICE_QUARANTINED';
  if(d.faults?.xiaohongshu)return 'ACTIVITY_DEVICE_FAULTED';
  if(this.hasPacing()&&this.store.db.prepare('SELECT 1 FROM device_pacing WHERE device_id=? AND brake_until>?').get(d.id,now))return 'ACTIVITY_DEVICE_BRAKED';
  return null;
 }
 // Creators this device leaves alone (see TARGET_QUARANTINE_MS), by user_id.
 quarantinedTargets(deviceId,now=this.now()){
  return new Set(this.store.db.prepare(`SELECT DISTINCT lower(json_extract(payload,'$.user_id')) uid FROM activities WHERE kind IN ('follow','dm') AND state='failed' AND done_at>?
   AND (json_extract(result,'$.code')='XHS_ACCESS_RESTRICTED' OR device_id=? AND json_extract(result,'$.code')='TARGET_ACCOUNT_RESTRICTED')`).all(now-TARGET_QUARANTINE_MS,deviceId).map(r=>r.uid));
 }
 // When this device was last let back in after `since`: the end of its brake, or
 // the recovery that cleared its XHS fault. 0: it was not out.
 backSince(deviceId,since){
  const brake=this.hasPacing()?this.store.db.prepare('SELECT brake_until t FROM device_pacing WHERE device_id=?').get(deviceId)?.t||0:0;
  const recovered=this.store.db.prepare(`SELECT max(created) t FROM events WHERE type='device.recovered' AND json_extract(payload,'$.device_id')=? AND created>?
   AND EXISTS (SELECT 1 FROM json_each(payload,'$.cleared_faults') WHERE value='xiaohongshu')`).get(deviceId,since).t||0;
  const back=Math.max(brake,recovered);
  return back>since?back:0;
 }
 // The end of the nth active window that starts at or after `from`: a window already
 // running does not count. Without active hours every hour counts, a day in all.
 windowsEnd(deviceId,from,n){
  const spec=this.settingsFor(deviceId)?.active;
  if(!spec?.length)return from+DAY;
  const ends=[];
  for(let d=localDay(from)-DAY;ends.length<n;d+=DAY)
   for(const [a,b] of [...spec].sort((x,y)=>clock(x[0])-clock(y[0])))if(d+clock(a)>=from)ends.push(d+clock(b));
  return ends[n-1];
 }
 // Approved work of a device expires at `due`, but never while the device is out and
 // never before it had RETURN_WINDOWS whole windows after coming back.
 expired(device,since,due,now){
  if(!device)return now>=due;
  if(now<due||this.held(device,now))return false;
  const back=this.backSince(device.id,since);
  return !back||now>=this.windowsEnd(device.id,back,RETURN_WINDOWS);
 }
 expireFollows(now){
  // Follows not run within FOLLOW_TTL expire, so stale proposals never pile up.
  this.store.db.prepare(`UPDATE activities SET state='expired',done_at=? WHERE kind='follow' AND state='proposed' AND created<=?`).run(now,now-FOLLOW_TTL);
  const old=this.store.db.prepare(`SELECT id,device_id,created FROM activities WHERE kind='follow' AND state='approved' AND created<=?`).all(now-FOLLOW_TTL);
  if(!old.length)return;
  const devices=new Map(this.store.devices().map(d=>[d.id,d]));
  for(const r of old)if(this.expired(devices.get(r.device_id),r.created,r.created+FOLLOW_TTL,now))
   this.store.db.prepare(`UPDATE activities SET state='expired',done_at=? WHERE id=? AND state='approved'`).run(now,r.id);
 }
 expire(id,code,now=this.now(),by=null){
  const r=this.store.db.prepare(`UPDATE activities SET state='expired',done_at=?,result=? WHERE id=? AND state='approved'`).run(now,JSON.stringify({code,...(by?{by}:{})}),id);
  if(!r.changes)return false;
  const a=this.get(id);
  this.store.event(null,'activity.expired',{activity_id:a.id,kind:a.kind,device_id:a.device_id,code,...(by?{by}:{})});
  return true;
 }
 // This account's follow of the DM's creator: done | waiting | missing (never
 // proposed, or a person's reply, which needs none) | lost, with when it ended.
 followOf(a){
  if(a.payload.reply)return {state:'missing',at:null};
  const rows=this.store.db.prepare(`SELECT state,done_at,decided,created FROM activities WHERE kind='follow' AND device_id=? AND json_extract(payload,'$.user_id')=? ORDER BY id DESC`).all(a.device_id,a.payload.user_id);
  const done=rows.find(r=>r.state==='done'),open=rows.find(r=>['proposed','approved'].includes(r.state));
  if(done)return {state:'done',at:done.done_at};
  if(open)return {state:'waiting',at:null};
  return rows.length?{state:'lost',at:rows[0].done_at??rows[0].decided??rows[0].created}:{state:'missing',at:null};
 }
 // Approved work that waits too long: one activity.stale_approved event each, and
 // expiry where config/activity.json sets approved_ttl_hours ({dm,post}, per device
 // or for all; none by default). A post counts from its planned time. An opening DM
 // whose follow was lost can never go out (due() waits for that follow) and goes.
 sweepStale(now=this.now()){
  const found=[],devices=new Map(this.store.devices().map(d=>[d.id,d]));
  for(const r of this.store.db.prepare(`SELECT id,kind,device_id,stale_at,coalesce(decided,created) since,json_extract(payload,'$.not_before') nb FROM activities WHERE state='approved' AND coalesce(decided,created)<=?`).all(now-HOUR)){
   if(this.running.has(r.device_id))continue;
   const planned=typeof r.nb==='string'?Date.parse(r.nb):Number(r.nb),age=now-Math.max(r.since,Number.isFinite(planned)?planned:0);
   const ttl=['dm','post'].includes(r.kind)?Number((this.settingsFor(r.device_id)?.approved_ttl_hours||this.plan.approved_ttl_hours)?.[r.kind]):NaN;
   const follow=r.kind==='dm'?this.followOf(this.get(r.id)):null;
   if(follow?.state==='lost'&&now-follow.at>=ORPHAN_DM_MS)this.expire(r.id,'FOLLOW_NOT_DONE',now);
   else if(ttl>0&&this.expired(devices.get(r.device_id),now-age,now-age+ttl*HOUR,now))this.expire(r.id,'APPROVAL_EXPIRED',now);
   else if(age>=STALE_APPROVED_MS&&!r.stale_at){
    this.store.db.prepare('UPDATE activities SET stale_at=? WHERE id=?').run(now,r.id);
    this.store.event(null,'activity.stale_approved',{activity_id:r.id,kind:r.kind,device_id:r.device_id,age_h:Math.floor(age/HOUR)});
    found.push(r.id);
   }
  }
  return found;
 }
 // Approved work a person no longer wants sent, by explicit id. A preview unless
 // `apply`; the rows stay as history (expired, OPERATOR_CLEANUP), nothing is sent,
 // and the creator can be proposed again.
 cleanup(ids,{apply=false,by='operator'}={}){
  if(!Array.isArray(ids)||!ids.length||ids.length>100||!ids.every(i=>Number.isInteger(i)&&i>0))throw problem('INVALID_ACTIVITY',400);
  const now=this.now(),busy=new Set([...this.running.values()].map(r=>r.activityId));
  return {applied:apply,items:[...new Set(ids)].map(id=>{
   let a;try{a=this.get(id);}catch{return {id,action:'skip',why:'ACTIVITY_NOT_FOUND'};}
   const item={id,kind:a.kind,device_id:a.device_id,state:a.state,who:a.payload.nickname||a.payload.title||null,
    waited_h:Math.floor((now-(a.decided??a.created))/HOUR),...(a.kind==='dm'?{follow:this.followOf(a).state}:{})};
   if(a.state!=='approved')return {...item,action:'skip',why:'ACTIVITY_NOT_APPROVED'};
   if(busy.has(id))return {...item,action:'skip',why:'ACTIVITY_RUNNING'};
   if(!apply)return {...item,action:'would_expire'};
   this.expire(id,'OPERATOR_CLEANUP',now,by);
   return {...item,state:'expired',action:'expired'};
  })};
 }
 // ---- proposals and decisions ----
 propose(kind,deviceId,payload,{note=null}={}){
  kind=ALIAS[kind]||kind;
  if(!KINDS.has(kind))throw problem('ACTIVITY_KIND_INVALID',400);
  const d=this.device(deviceId);
  if(!this.allows(d.id,kind))throw problem('ACTIVITY_DEVICE_REQUIRED',404);
  const barred=()=>{if(this.quarantinedTargets(d.id).has(payload.user_id.toLowerCase()))throw problem('ACTIVITY_TARGET_QUARANTINED',409);};
  // A phone that cannot type Chinese text (no clipboard helper) cannot send
  // a message, write a post or read topics; refuse now, not at send time.
  if(['dm','post','topics'].includes(kind)&&d.kind==='android'&&this.adapters.get(d.id)?.textInput===false)throw problem('ACTIVITY_UNSUPPORTED',400);
  if(kind==='dm'){
   // The web session has no message route (/browse, /follow, /publish only):
   // a web DM could never be sent, so it is refused here, not at send time.
   if(d.kind==='web')throw problem('ACTIVITY_UNSUPPORTED',400);
   if(!/^[a-f0-9]{24}$/i.test(payload?.user_id||'')||typeof payload?.message!=='string'||!payload.message.trim()||payload.message.length>500)
    throw problem('ACTIVITY_PAYLOAD_INVALID',400);
   if(!payload.reply)barred();
   // A creator who stayed silent after our last message gets nothing more.
   if(this.silent(payload.user_id))throw problem('DM_NO_RESPONSE',409);
   // One opening message per creator, ever; replies come through reply(). One that may
   // have gone out counts for the other accounts: only its own phone finds it in the chat.
   const seen=!payload.reply&&this.store.db.prepare(`SELECT id,state FROM activities WHERE kind='dm' AND json_extract(payload,'$.user_id')=? AND json_extract(payload,'$.reply') IS NULL
    AND (state NOT IN ('failed','expired','rejected') OR state='failed' AND device_id<>? AND json_extract(result,'$.code')='DM_SEND_UNCONFIRMED') ORDER BY state='failed' LIMIT 1`).get(payload.user_id,deviceId);
   if(seen?.state==='failed')throw problem('DM_MAYBE_SENT',409);
   if(seen)return this.get(seen.id);
  }
  if(kind==='follow'){
   if(!/^[a-f0-9]{24}$/i.test(payload?.user_id||''))throw problem('ACTIVITY_PAYLOAD_INVALID',400);
   barred();
   const minFans=Number(this.settingsFor(d.id)?.fan_follow_min);
   if(Number.isFinite(minFans)&&minFans>0&&Number.isFinite(payload?.followers)&&payload.followers<minFans)throw problem('FOLLOW_MIN_FOLLOWERS_NOT_MET',400);
   // One account per creator. Only an approved DM that waits for this account's
   // own follow lets it follow too (D27, D34, D35: approved 12-01 for the Redmi,
   // followed by the web account, so they could never go out).
   const dm=this.store.db.prepare(`SELECT 1 FROM activities WHERE kind='dm' AND device_id=? AND state='approved' AND json_extract(payload,'$.reply') IS NULL AND json_extract(payload,'$.user_id')=?`).get(deviceId,payload.user_id);
   const seen=this.store.db.prepare(`SELECT id FROM activities WHERE kind='follow' AND json_extract(payload,'$.user_id')=? AND state NOT IN ('failed','expired') AND (device_id=? OR ?=0) ORDER BY id DESC`).get(payload.user_id,deviceId,dm?1:0);
   if(seen)return this.get(seen.id);
  }
  if(kind==='topics'){
   if(d.kind!=='android')throw problem('ACTIVITY_UNSUPPORTED',400);
   if(!Array.isArray(payload?.seeds)||!payload.seeds.length||payload.seeds.length>12||payload.seeds.some(t=>typeof t!=='string'||!/^[^#\s]{1,20}$/.test(t))||typeof payload?.image!=='string'||!payload.image)
    throw problem('ACTIVITY_PAYLOAD_INVALID',400);
   const open=this.store.db.prepare(`SELECT id FROM activities WHERE kind='topics' AND state IN ('proposed','approved')`).get();
   if(open)return this.get(open.id);
  }
  if(kind==='post'&&!(typeof payload?.title==='string'&&typeof payload?.content==='string'&&Array.isArray(payload?.images)&&payload.images.length))
   throw problem('ACTIVITY_PAYLOAD_INVALID',400);
  // Only a post can rehearse (fill the editor, publish nothing), on a phone or
  // on web (since 12-05); any other dry run would act for real, so it is refused here.
  if(payload?.dry_run!==undefined){
   if(typeof payload.dry_run!=='boolean')throw problem('ACTIVITY_PAYLOAD_INVALID',400);
   if(payload.dry_run&&!(kind==='post'&&['android','web'].includes(d.kind)))throw problem('ACTIVITY_DRY_RUN_UNSUPPORTED',400);
  }
  const now=this.now();
  // Nothing new for a device that is out. A person's reply still queues: it is
  // not proposed again by itself, and goes out once the device is back.
  const held=payload?.reply?null:this.held(d,now);
  if(held)throw problem(held,409);
  const autoFollow=kind==='follow'&&Boolean(this.autoApproveFollow);
  const state=(kind==='topics'||autoFollow)?'approved':'proposed';
  const autoAt=(kind==='follow'&&!autoFollow)?now+this.followNoticeMs:null;
  const decided=autoFollow?now:null;
  const decidedBy=autoFollow?'auto':null;
  const id=this.store.db.prepare(`INSERT INTO activities(kind,device_id,payload,state,note,created,auto_at,decided,decided_by) VALUES (?,?,?,?,?,?,?,?,?)`)
   .run(kind,deviceId,JSON.stringify(payload),state,note,now,autoAt,decided,decidedBy).lastInsertRowid;
  this.store.event(null,'activity.proposed',{activity_id:Number(id),kind,device_id:deviceId});
  if(autoFollow)this.store.event(null,'activity.decided',{activity_id:Number(id),approved:true,by:'auto'});
  return this.get(id);
 }
 get(id){
  const r=this.store.db.prepare('SELECT * FROM activities WHERE id=?').get(id);
  if(!r)throw problem('ACTIVITY_NOT_FOUND',404);
  return {...r,payload:JSON.parse(r.payload),result:r.result?JSON.parse(r.result):null};
 }
 list({states=null,kinds=null,limit=50}={}){
  // Filtered before the limit: an old finished follow is still found behind 500 newer entries.
  const any=JSON.stringify,rows=this.store.db.prepare(`SELECT id FROM activities WHERE (? IS NULL OR state IN (SELECT value FROM json_each(?))) AND (? IS NULL OR kind IN (SELECT value FROM json_each(?))) ORDER BY id DESC LIMIT ?`)
   .all(...[states,kinds].flatMap(x=>x?[any(x),any(x)]:[null,null]),Math.max(1,Math.min(5000,limit)));
  return rows.map(r=>this.get(r.id));
 }
 // ---- daily rhythm: averages, not fixed numbers ----
 settingsFor(id){return this.plan.devices?.[id]||null;}
 // Today's target for a kind: around the average, different every day.
 target(id,kind,day){
  const t=this.settingsFor(id)?.[kind];
  if(!t)return kind==='follow'?this.followsPerDay:0;
  const u=seeded(id+':'+kind+':'+day)+seeded(id+':'+kind+':'+day+':b')-1;
  return Math.max(t.min,Math.min(t.max,Math.round(t.avg+u*(t.max-t.min)/2)));
 }
 // The next one of a kind waits a different 20-120 min after the last.
 gapAfter(lastId){const [a,b]=this.plan.gap_min||[20,120];return (a+seeded('gap:'+lastId)*(b-a))*MIN;}
 active(id,now){
  const w=this.settingsFor(id)?.active;
  if(!w)return true;
  const t=now-localDay(now);
  return w.some(([from,to])=>{const a=clock(from),b=clock(to);return (t>=a&&t<b)||(b>DAY&&t+DAY>=a&&t+DAY<b);});
 }
 // ---- direct messages: threads read from the inbox ----
 threads({since=0}={}){
  this.markSilent();
  return this.store.db.prepare('SELECT * FROM dm_threads WHERE coalesce(last_in_at,0)>=? ORDER BY coalesce(last_in_at,0) DESC').all(since)
   .map(t=>({...t,messages:JSON.parse(t.messages)}));
 }
 // A person's reply relayed from Feishu or the console: sent as written.
 reply(deviceId,userId,text,by='operator'){
  const t=this.store.db.prepare('SELECT * FROM dm_threads WHERE device_id=? AND user_id=?').get(deviceId,userId);
  if(!t)throw problem('DM_THREAD_NOT_FOUND',404);
  if(typeof text!=='string'||!text.trim()||text.length>500)throw problem('ACTIVITY_PAYLOAD_INVALID',400);
  if(this.silent(userId))throw problem('DM_NO_RESPONSE',409);
  const a=this.propose('dm',deviceId,{user_id:userId,nickname:t.nickname,profile_url:t.profile_url,message:text.trim(),reply:true});
  return this.decide(a.id,true,by);
 }
 saveThread(deviceId,thread){
  const prev=this.store.db.prepare('SELECT * FROM dm_threads WHERE device_id=? AND user_id=?').get(deviceId,thread.user_id);
  const prevMsgs=JSON.parse(prev?.messages||'[]');
  const messages=thread.messages||prevMsgs;
  const inNow=messages.filter(m=>m.dir==='in'),inBefore=prevMsgs.filter(m=>m.dir==='in');
  const lastNow=inNow[inNow.length-1],lastBefore=inBefore[inBefore.length-1];
  const newestAt=Math.max(0,...inNow.map(m=>Number(m.at)||0));
  const prevAt=Math.max(0,...inBefore.map(m=>Number(m.at)||0));
  const textChanged=Boolean(lastNow?.text&&lastNow.text!==lastBefore?.text&&(!prev?.last_in_at||!lastNow.at||Number(lastNow.at)>=prev.last_in_at-60000));
  const newInbound=inNow.length>inBefore.length||(inNow.length>0&&(newestAt>prevAt||textChanged));
  const lastIn=newInbound?Math.max(this.now(),newestAt):prev?.last_in_at??(inNow.length?newestAt||this.now():null);
  this.store.db.prepare(`INSERT INTO dm_threads(device_id,user_id,nickname,profile_url,messages,last_in_at,checked_at) VALUES (?,?,?,?,?,?,?)
   ON CONFLICT(device_id,user_id) DO UPDATE SET nickname=excluded.nickname,profile_url=coalesce(excluded.profile_url,profile_url),messages=excluded.messages,last_in_at=excluded.last_in_at,checked_at=excluded.checked_at`)
   .run(deviceId,thread.user_id,thread.nickname||prev?.nickname||null,thread.profile_url||prev?.profile_url||null,JSON.stringify(messages),lastIn,this.now());
  if(newInbound){
   // The creator wrote again: no longer silent, and a new reply to read.
   this.store.db.prepare(`UPDATE dm_threads SET status=NULL,status_at=NULL WHERE user_id=? AND status='no_response'`).run(thread.user_id);
   this.store.event(null,'dm.replied',{device_id:deviceId,user_id:thread.user_id,nickname:thread.nickname});
  }
 }
 // The bridge stores its reading of a reply and what a person did with it.
 annotate(deviceId,userId,fields){
  const t=this.store.db.prepare('SELECT 1 FROM dm_threads WHERE device_id=? AND user_id=?').get(deviceId,userId);
  if(!t)throw problem('DM_THREAD_NOT_FOUND',404);
  const allowed=['reply_class','reply_wechat','reply_for','reply_action','reply_action_by','wechat_saved','wechat_pending','status'];
  const set={};
  for(const [k,v] of Object.entries(fields||{})){
   if(!allowed.includes(k))throw problem('ACTIVITY_PAYLOAD_INVALID',400);
   if(k==='reply_class'&&!REPLY_CLASSES.has(v))throw problem('ACTIVITY_PAYLOAD_INVALID',400);
   if(k==='reply_action'&&v!==null&&!REPLY_ACTIONS.has(v))throw problem('ACTIVITY_PAYLOAD_INVALID',400);
   if(k==='status'&&!SAVE_STATUS.has(v))throw problem('ACTIVITY_PAYLOAD_INVALID',400);
   if(['reply_for','wechat_pending'].includes(k)&&v!==null&&!Number.isFinite(v))throw problem('ACTIVITY_PAYLOAD_INVALID',400);
   if(['reply_wechat','wechat_saved','reply_action_by'].includes(k)&&v!==null&&(typeof v!=='string'||v.length>64))throw problem('ACTIVITY_PAYLOAD_INVALID',400);
   set[k]=v;
  }
  if('reply_action' in set)set.reply_action_at=set.reply_action?this.now():null;
  if('status' in set)set.status_at=this.now();
  const keys=Object.keys(set);
  if(keys.length)this.store.db.prepare(`UPDATE dm_threads SET ${keys.map(k=>k+'=?').join(',')} WHERE device_id=? AND user_id=?`).run(...keys.map(k=>set[k]),deviceId,userId);
  const row=this.store.db.prepare('SELECT * FROM dm_threads WHERE device_id=? AND user_id=?').get(deviceId,userId);
  return {...row,messages:JSON.parse(row.messages)};
 }
 silent(userId){return !!this.store.db.prepare(`SELECT 1 FROM dm_threads WHERE user_id=? AND status='no_response'`).get(userId);}
 // Threads whose last message is ours and older than NO_RESPONSE_MS become
 // no_response; any DM still waiting for that creator is withdrawn.
 markSilent(now=this.now()){
  const marked=[];
  // A thread with a saved WeChat ID keeps that status: the creator answered.
  for(const t of this.store.db.prepare(`SELECT device_id,user_id,nickname,messages FROM dm_threads WHERE status IS NULL`).all()){
   const messages=JSON.parse(t.messages||'[]'),last=messages[messages.length-1];
   if(!last||last.dir!=='out'||!last.at||now-last.at<NO_RESPONSE_MS)continue;
   this.store.db.prepare(`UPDATE dm_threads SET status='no_response',status_at=? WHERE device_id=? AND user_id=?`).run(now,t.device_id,t.user_id);
   this.store.db.prepare(`UPDATE activities SET state='rejected',decided=?,decided_by='no_response' WHERE kind='dm' AND state IN ('proposed','approved') AND json_extract(payload,'$.user_id')=?`).run(now,t.user_id);
   this.store.event(null,'dm.no_response',{device_id:t.device_id,user_id:t.user_id,nickname:t.nickname,last_out_at:last.at});
   marked.push(t.user_id);
  }
  return marked;
 }
 decide(id,approve,by='operator'){
  const a=this.get(id);
  if(a.state!=='proposed')throw problem('ACTIVITY_ALREADY_DECIDED',409);
  this.store.db.prepare(`UPDATE activities SET state=?,decided=?,decided_by=? WHERE id=? AND state='proposed'`).run(approve?'approved':'rejected',this.now(),by,id);
  this.store.event(null,'activity.decided',{activity_id:id,approved:!!approve,by});
  return this.get(id);
 }
 // ---- execution inside pacing breaks ----
 // approvedOnly: only decided work (reply, topics, post, DM, follow), no inbox look.
 due(deviceId,now,{phone=false,approvedOnly=false}={}){
  const day=localDay(now),actDay=activityDay(now);
  this.expireFollows(now);
  // Follows past their notice window count as approved by silence.
  this.store.db.prepare(`UPDATE activities SET state='approved',decided=?,decided_by='notice' WHERE kind='follow' AND state='proposed' AND auto_at<=?`).run(now,now);
  // A dry run (editor filled, nothing published) is not a post: it neither
  // counts nor spaces the real ones.
  const done=(kind,since)=>this.store.db.prepare(`SELECT count(*) n,max(done_at) last,max(id) lastId FROM activities WHERE kind=? AND device_id=? AND (state='done' OR ${MAYBE_POSTED}) AND done_at>=? AND ${REAL}`).get(kind,deviceId,since);
  const first=(kind,extra='')=>!this.allows(deviceId,kind)?undefined:this.store.db.prepare(`SELECT id FROM activities WHERE kind=? AND device_id=? AND state='approved' ${extra} ORDER BY id LIMIT 1`).get(kind,deviceId);
  // A failed try spaces the next one too: never several tries back to back.
  const spaced=kind=>{const d=this.store.db.prepare(`SELECT max(done_at) last,max(id) lastId FROM activities WHERE kind=? AND device_id=? AND state IN ('done','failed') AND done_at>=? AND ${REAL}`).get(kind,deviceId,now-DAY);return !d.last||now-d.last>=this.gapAfter(d.lastId);};
  const active=this.active(deviceId,now);
  // Silent creators first: their waiting DMs are withdrawn before any is picked.
  this.markSilent(now);
  // Check recent crawl completion for phones so no follow, opening DM or reply fires seconds after crawling.
  const coolMin=Number(this.settingsFor(deviceId)?.dm_crawl_cooldown_min||0);
  const replyCoolMin=Number(this.settingsFor(deviceId)?.reply_crawl_cooldown_min??(coolMin>0?Math.min(10,coolMin):0));
  let lastCrawl=0;
  if(phone&&(coolMin>0||replyCoolMin>0)){
   try{lastCrawl=this.store.db.prepare("SELECT max(finished) t FROM attempts WHERE device_id=? AND state='succeeded' AND finished IS NOT NULL").get(deviceId)?.t||0;}catch{}
  }
  const crawlCooling=Boolean(phone&&coolMin>0&&lastCrawl&&now-lastCrawl>=0&&now-lastCrawl<coolMin*MIN);
  const replyCooling=Boolean(phone&&replyCoolMin>0&&lastCrawl&&now-lastCrawl>=0&&now-lastCrawl<replyCoolMin*MIN);
  // Replies a person wrote go out first, whenever the account is on (after short post-crawl buffer).
  const reply=first('dm',"AND json_extract(payload,'$.reply')=1");
  if(reply&&!replyCooling)return {kind:'dm',activity:this.get(reply.id)};
  // A topic read waits for the phone's active hours, then goes before the rest.
  if(active){const tp=first('topics');if(tp)return {kind:'topics',activity:this.get(tp.id)};}
  // Check the inbox now and then once messages were sent.
  const sent=this.store.db.prepare(`SELECT count(*) n FROM activities WHERE kind='dm' AND device_id=? AND state='done'`).get(deviceId).n;
  if(sent&&!approvedOnly){
   const last=this.store.db.prepare('SELECT max(checked_at) t FROM dm_threads WHERE device_id=?').get(deviceId).t||0;
   const [lo,hi]=this.plan.inbox_every_min||[40,120];
   if(now-last>=(lo+seeded('inbox:'+deviceId+':'+last)*(hi-lo))*MIN)return {kind:'inbox'};
  }
  // The draft carries its planned time (not_before); never earlier.
  // tools/posts writes it as an ISO time with offset; SQLite ranks any text
  // above any number, so the SQL comparison never let a post go (12-02 21:00).
  const at=v=>{const t=v==null?0:typeof v==='number'?v:Date.parse(v);return Number.isFinite(t)?t:Infinity;};
  const approvedPost=real=>!this.allows(deviceId,'post')?undefined:this.store.db.prepare(`SELECT id,json_extract(payload,'$.not_before') nb FROM activities WHERE kind='post' AND device_id=? AND state='approved' AND ${real?REAL:'NOT '+REAL} ORDER BY id`).all(deviceId).find(r=>at(r.nb)<=now);
  // A dry run only rehearses: it goes in the active hours without waiting the days between posts.
  if(active){const dry=approvedPost(false);if(dry)return {kind:'post',activity:this.get(dry.id)};}
  // A post every 3-7 days (drawn per post), inside the active hours.
  const posts=done('post',now-30*DAY);
  const [p0,p1]=this.plan.post_every_days||[3,7];
  if(active&&(!posts.last||now-posts.last>=(p0+seeded('post:'+posts.lastId)*(p1-p0))*DAY)){
   const p=approvedPost(true);
   if(p)return {kind:'post',activity:this.get(p.id)};
  }
  const barred=this.quarantinedTargets(deviceId,now);
  // Opening messages 1-3 days (drawn per creator) after the follow; deferred above if within dm_crawl_cooldown_min.
  if(active&&!crawlCooling&&this.allows(deviceId,'dm')&&done('dm',actDay).n<this.target(deviceId,'dm',actDay)&&spaced('dm')){
   const [d0,d1]=this.plan.dm_after_days||[1,3];
   for(const row of this.store.db.prepare(`SELECT id FROM activities WHERE kind='dm' AND device_id=? AND state='approved' AND json_extract(payload,'$.reply') IS NULL ORDER BY id`).all(deviceId)){
    const m=this.get(row.id),uid=m.payload.user_id;
    if(barred.has(uid.toLowerCase()))continue;
    // Only after this same account followed the creator.
    const followed=this.store.db.prepare(`SELECT done_at FROM activities WHERE kind='follow' AND device_id=? AND state='done' AND json_extract(payload,'$.user_id')=? ORDER BY id DESC LIMIT 1`).get(deviceId,uid);
    if(followed&&now-followed.done_at>=(d0+seeded('dm:'+uid)*(d1-d0))*DAY)return {kind:'dm',activity:m};
   }
  }
  const follows=done('follow',actDay);
  const planned=!!this.settingsFor(deviceId);
  const followCap=planned?this.target(deviceId,'follow',actDay):this.followsPerDay;
  if(active&&!crawlCooling&&this.allows(deviceId,'follow')&&follows.n<followCap&&(planned?spaced('follow'):(!follows.last||now-follows.last>=this.followGapMs))){
   const f=this.store.db.prepare(`SELECT id,lower(json_extract(payload,'$.user_id')) uid FROM activities WHERE kind='follow' AND device_id=? AND state='approved' ORDER BY id`).all(deviceId).find(r=>!barred.has(r.uid));
   if(f)return {kind:'follow',activity:this.get(f.id)};
  }
  if(phone)return null;   // phones browse through the warm-up runner
  const used=this.store.db.prepare('SELECT ms FROM web_browse WHERE device_id=? AND day=?').get(deviceId,day)?.ms||0;
  const left=this.browseMinutesPerDay*MIN-used;
  return left>=MIN?{kind:'browse',leftMs:left}:null;
 }
 // What a phone does now, or null. In use (inside a usage block, between items):
 // anything due. Put down, or collection paused at its hourly cap: approved work
 // only, and only in the account's active hours. Those hours are when its owner
 // would pick it up anyway, and with the usage blocks drawn at random the two met
 // for only 48 of 330 active minutes on 12-23, less the 25 min after each crawl.
 phoneJob(id,now){
  if(this.pacer.parked?.(id,now))return null;   // its battery is nearly empty: approved work waits for the charger too
  const {state}=this.pacer.state(id,now);
  if(['ready','gap','break','daily_cap'].includes(state))return this.due(id,now,{phone:true});
  if(['rest','hourly_cap','rate_cap'].includes(state)&&this.settingsFor(id)?.active&&this.active(id,now))return this.due(id,now,{phone:true,approvedOnly:true});
  return null;
 }
 // The warm-up runner holds a phone for its whole usage block. It asks here
 // whether approved phone work (a reply, topic read, inbox check, post, DM or
 // follow) is due and hands the phone over. Without this a topic read approved
 // at 00:50 still waited at 12:23 (2026-12-02). Cached 30 s: warm-up polls every 500 ms.
 phoneWants(id,now=this.now()){
  const c=this.wantCache.get(id);
  if(c&&now-c.at<30000)return c.wants;
  let wants=false;
  const d=this.store.devices().find(x=>x.id===id);
  if(d&&d.kind==='android'&&this.pacer&&!this.closing&&!this.running.has(id)&&this.eligible({...d,owner:null}))wants=!!this.phoneJob(id,now);
  // Picked up on the next tick, not after the usual 2-6 min pause.
  if(wants)this.idleAt.delete(id);
  this.wantCache.set(id,{at:now,wants});
  return wants;
 }
 eligible(d){
  return ['web','android'].includes(d.kind)&&d.capabilities.some(c=>c.platform==='xiaohongshu')&&this.capable(d)&&
   d.health==='ready'&&!d.quarantined&&!d.owner&&!d.faults.xiaohongshu&&(!this.store.modes||this.store.modes.warms(d.id));
 }
 tick(){
  if(this.closing||!this.pacer)return;
  const now=this.now();
  if(now-(this.staleCheckedAt??-Infinity)>=STALE_CHECK_MS){this.staleCheckedAt=now;this.sweepStale(now);}
  for(const d of this.store.devices()){
   if(this.running.has(d.id)||!this.eligible(d)){this.freeSince.delete(d.id);continue;}
   if(!this.freeSince.has(d.id))this.freeSince.set(d.id,now);
   if(d.kind==='android'){
    if(now<(this.idleAt.get(d.id)||0))continue;
    this.idleAt.set(d.id,now+Math.round((2+4*this.random())*MIN));
    const job=this.phoneJob(d.id,now);
    if(job)this.run(d,job,15*MIN);
    continue;
   }
   const st=this.pacer.state(d.id,now);
   // Free for 2+ minutes while ready means the queue has nothing for it.
   const idle=['ready','gap'].includes(st.state)&&now-this.freeSince.get(d.id)>=2*MIN;
   let windowMs;
   if(st.state==='break'&&st.until-now>=90000)windowMs=st.until-now;
   // After the daily collection cap, or with no collection work, the account
   // still looks at its feed now and then: one short activity every 30-60
   // minutes. Never in its sleep window.
   else if((st.state==='daily_cap'||st.state==='hourly_cap'||idle)&&now>=(this.idleAt.get(d.id)||0)){
    windowMs=5*MIN;this.idleAt.set(d.id,now+Math.round((30+30*this.random())*MIN));
   }else continue;
   const job=this.due(d.id,now);
   if(job)this.run(d,job,windowMs);
  }
  try{applyReroutes(this,now);}catch(error){this.onError(error);}
 }
 run(device,job,windowMs){
  let lease;
  try{lease=this.store.externalLease(device.id,OWNER);}catch{return;}
  const controller=new AbortController(),started=this.now(),adapter=this.adapters.get(device.id);
  // Adapters work under this lease; a phone adapter would otherwise find its device busy.
  // Keep the lease alive through a multi-minute browse; a lost lease stops it.
  const heartbeat=setInterval(()=>{try{this.store.heartbeat(lease);}catch{controller.abort();}},Math.max(10,Math.floor(this.store.leaseMs/3)));
  heartbeat.unref();
  // A hung session must not hold the device: on 12-04 a 4-minute /browse never
  // returned and kept web:xhs:default from all collection for 25+ minutes
  // (the heartbeat kept its lease alive). Past the limit the call is abandoned,
  // the web session restarted and the lease released.
  let stallTimer;
  const stalled=new Promise((_,reject)=>{stallTimer=setTimeout(()=>{
   const e=Object.assign(Error('ACTIVITY_STALLED'),{code:'ACTIVITY_STALLED',scope:'device'});
   controller.abort(e);
   if(device.kind==='web')Promise.resolve().then(()=>adapter.close?.()).catch(err=>this.onError(err));
   reject(e);
  },job.kind==='browse'?this.stallMs.browse:this.stallMs.other);});
  stalled.catch(()=>{});
  const call=(route,body)=>Promise.race([adapter.activity(route,body,{signal:controller.signal,lease}),stalled]);
  const task=(async()=>{
   try{
    if(job.kind==='browse'){
     const seconds=Math.max(30,Math.min(240,Math.floor((Math.min(windowMs,job.leftMs)-20000)/1000)));
     const data=await call('/browse',{seconds,opens:1+Math.floor(this.random()*3)});
     this.store.db.prepare(`INSERT INTO web_browse(device_id,day,ms) VALUES (?,?,?) ON CONFLICT(device_id,day) DO UPDATE SET ms=ms+excluded.ms`)
      .run(device.id,localDay(started),this.now()-started);
     this.store.event(null,'activity.browsed',{device_id:device.id,...data,ms:this.now()-started});
    }else if(job.kind==='inbox'){
     const {threads=[]}=await call('/inbox',{})||{};
     const rows=this.store.db.prepare('SELECT user_id,nickname FROM dm_threads WHERE device_id=?').all(device.id);
     const knownByUid=new Set(rows.map(t=>t.user_id).filter(Boolean));
     const knownByNick=new Map(rows.filter(t=>t.nickname).map(t=>[t.nickname,t.user_id]));
     const norm=s=>String(s||'').replace(/\s+/g,' ').trim();
     const knownByNorm=new Map(),dupNorm=new Set();
     for(const r of rows){
      const k=norm(r.nickname);if(!k)continue;
      if(knownByNorm.has(k)){knownByNorm.delete(k);dupNorm.add(k);}
      else if(!dupNorm.has(k))knownByNorm.set(k,r.user_id);
     }
     const unmatchedUnread=[];
     for(const t of threads){
      if(!t.unread)continue;
      const uid=(t.user_id&&knownByUid.has(t.user_id)?t.user_id:null)||t.user_id||knownByNick.get(t.nickname)||knownByNorm.get(norm(t.nickname));
      if(!uid){
       if(unmatchedUnread.length<5)unmatchedUnread.push(String(t.nickname||'unknown').slice(0,40));
       continue;
      }
      const {messages}=await call('/thread',{user_id:uid,nickname:t.nickname});
      this.saveThread(device.id,{user_id:uid,nickname:t.nickname,messages});
     }
     this.store.db.prepare('UPDATE dm_threads SET checked_at=? WHERE device_id=?').run(this.now(),device.id);
     this.store.markAccountValid?.(device.id,'xiaohongshu',this.now());
     this.store.event(null,'activity.inbox',{device_id:device.id,threads:threads.length,unread:threads.filter(t=>t.unread).length,
      ...(unmatchedUnread.length?{unmatched_unread:unmatchedUnread}:{})});
    }else{
     const a=job.activity,p=a.payload;
     // The web session decodes strictly (user_id, xsec_token only): anything
     // more is refused before XHS is reached (INVALID_USER_ID, 12-01 12:29).
     // A phone finds the creator by nickname search; namesakes are told apart by
     // the 小红书号 its own follow saw, or else by the follower count we know.
     const followRed=()=>{
      const f=this.store.db.prepare(`SELECT json_extract(result,'$.red_id') red FROM activities WHERE kind='follow' AND device_id=? AND state='done'
       AND json_extract(payload,'$.user_id')=? AND json_extract(result,'$.red_id') IS NOT NULL ORDER BY id DESC LIMIT 1`).get(device.id,p.user_id);
      return typeof f?.red==='string'?{red_id:f.red}:{};
     };
     const body=a.kind==='follow'?{user_id:p.user_id,...(device.kind==='android'?{nickname:p.nickname,read_notes:3,...(Number.isFinite(p.followers)?{followers:p.followers}:{})}:{}),...(p.xsec_token?{xsec_token:p.xsec_token}:{})}:
      a.kind==='dm'?{user_id:p.user_id,nickname:p.nickname,message:p.message,...(device.kind==='android'?followRed():{})}:
      a.kind==='topics'?{seeds:p.seeds,image:p.image}:
      {title:p.title,content:p.content,tags:p.tags||[],images:p.images,visibility:p.visibility||'',
       // Only an approved post reaches here; the phone refuses to publish without this.
       ...(device.kind==='android'?{confirm_publish:true}:{}),
       // A dry run must reach the phone: dropped, it published for real (12-03, #74 caught before 21:00).
       ...(p.dry_run===true?{dry_run:true}:{})};
     if(p.dry_run===true&&!(a.kind==='post'&&['android','web'].includes(device.kind)))throw Object.assign(Error('ACTIVITY_DRY_RUN_UNSUPPORTED'),{code:'ACTIVITY_DRY_RUN_UNSUPPORTED',scope:'item'});
     const data=await call(a.kind==='post'?'/publish':'/'+a.kind,body);
     // The web session must say it rehearsed (an older build refuses the
     // unknown field instead). Anything else may have been a real post.
     if(p.dry_run===true&&device.kind==='web'&&!(data?.dry_run===true&&data?.published===false))
      throw Object.assign(Error('PUBLISH_DRY_RUN_IGNORED'),{code:'PUBLISH_DRY_RUN_IGNORED',scope:'item',detail:JSON.stringify(data||null).slice(0,200)});
     if(a.kind==='dm'){
      const t=this.store.db.prepare('SELECT messages FROM dm_threads WHERE device_id=? AND user_id=?').get(device.id,p.user_id);
      const messages=[...JSON.parse(t?.messages||'[]'),{dir:'out',text:p.message,at:this.now()}];
      this.store.db.prepare(`INSERT INTO dm_threads(device_id,user_id,nickname,profile_url,messages,checked_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(device_id,user_id) DO UPDATE SET messages=excluded.messages`).run(device.id,p.user_id,p.nickname||null,p.profile_url||null,JSON.stringify(messages),this.now());
     }
     this.store.db.prepare(`UPDATE activities SET state='done',done_at=?,result=? WHERE id=?`).run(this.now(),JSON.stringify(data),a.id);
     if(['follow','dm','post','topics'].includes(a.kind))this.store.markAccountValid?.(device.id,'xiaohongshu',this.now());
     this.store.event(null,'activity.done',{activity_id:a.id,kind:a.kind,device_id:device.id});
     const postCool=Number(this.settingsFor(device.id)?.dm_crawl_cooldown_min||0);
     if(device.kind==='android'&&['dm','follow'].includes(a.kind)&&postCool>0&&typeof this.pacer?.coolDown==='function')
      this.pacer.coolDown(device.id,postCool*MIN,this.now());
    }
   }catch(error){
    const code=error.code||'ACTIVITY_FAILED';
    // Locked before anything was begun: the approved work keeps waiting, and the phone is asked again in half an hour.
    if(code==='PHONE_LOCKED')this.idleAt.set(device.id,this.now()+30*MIN);
    else if(job.activity)this.store.db.prepare(`UPDATE activities SET state='failed',done_at=?,result=? WHERE id=?`).run(this.now(),JSON.stringify({code,...(error.detail?{detail:error.detail}:{})}),job.activity.id);
    this.store.event(null,'activity.failed',{device_id:device.id,kind:job.kind,code});
    if(error.scope==='platform'){
     // The same signals that brake collection brake this device.
     if(this.pacer.brakeCodes.has(code)||accountFault.test(code))
      try{this.pacer.brake(device.id,code,this.pacer.row(device.id),this.now());}catch(e){this.onError(e);}
     if(accountFault.test(code)){
      const faults=this.store.devices().find(x=>x.id===device.id).faults;
      this.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({...faults,xiaohongshu:code}),device.id);
      this.store.event(null,'device.login_required',{device_id:device.id,platform:'xiaohongshu',code});
     }
    }
   }finally{
    clearInterval(heartbeat);clearTimeout(stallTimer);
    try{this.store.releaseExternal(lease);}catch(e){this.onError(e);}
    this.running.delete(device.id);
   }
  })();
  this.running.set(device.id,{controller,task,activityId:job.activity?.id??null});
 }
 start(){
  if(this.timer)return this;
  this.timer=setInterval(()=>{try{this.tick();}catch(e){this.onError(e);}},2000);this.timer.unref();
  return this;
 }
 async close(){
  this.closing=true;clearInterval(this.timer);
  for(const r of this.running.values())r.controller.abort();
  await Promise.allSettled([...this.running.values()].map(r=>r.task));
 }
}
module.exports={WebActivity,loadPlan,OWNER,NO_RESPONSE_MS,REPLY_CLASSES,activityDay};
