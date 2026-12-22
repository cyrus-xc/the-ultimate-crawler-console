'use strict';
const Database = require('better-sqlite3');
const {randomUUID} = require('node:crypto');
const {normalize,digest,canonical,problem,parallelism,identifier,OPERATIONS,PLATFORMS,DEVICE_KINDS} = require('./contract');
const TERMINAL = new Set(['succeeded','partial','failed','cancelled']);
const {RawEvidenceStore}=require('./raw_evidence');
const {persistResult}=require('./result_evidence');
const parse = value => value == null ? null : JSON.parse(value);
const SCHEMA_VERSION=7;
const DEFAULT_EXTERNAL_LEASE_IDLE_MS=15*60*1000;
function parseExternalIdleTimeoutMs(raw,fallback=DEFAULT_EXTERNAL_LEASE_IDLE_MS){
  if(raw===undefined||raw===null||raw==='')return fallback;
  const n=Number(raw);
  return Number.isFinite(n)&&n>0?Math.floor(n):fallback;
}
const ACCOUNT_AUTH_STATES = new Set(['valid','expiring','verification_required','login_required','banned','anonymous','unknown']);
const WEB_DEVICE_PLATFORM = {
  'web:xhs:default': 'xiaohongshu',
  'web:douyin:default': 'douyin',
  ...Object.fromEntries(PLATFORMS.map(p => [`web:${p}:default`, p])),
};
function webDevicePlatform(id) {
  if (typeof id !== 'string') return null;
  if (WEB_DEVICE_PLATFORM[id]) return WEB_DEVICE_PLATFORM[id];
  const m = id.match(/^web:([a-z0-9_-]+):([a-z0-9_-]+)$/);
  if (!m) return null;
  const platform = m[1] === 'xhs' ? 'xiaohongshu' : m[1];
  return PLATFORMS.includes(platform) ? platform : null;
}
// UI-observation failures that leave a phone unavailable without a platform or
// transport fault. Manual repair may restore them after an idle check.
// Transient phone failures a guarded connection repair may return to service:
// UI observation misses and an App or observer that ended (the next unit
// relaunches the App). Login, verification and version faults are never here.
const REPAIRABLE_UI_CODES=new Set(['PHONE_FIRST_PAGE_UNOBSERVED','PHONE_PAGE_RESPONSE_UNOBSERVED','UI_BLOCKED_BY_OVERLAY',
  'APP_MAIN_PROCESS_MISMATCH','APP_NOT_READY','OBSERVER_DETACHED','OBSERVER_START_TIMEOUT','OBSERVER_ATTACH_FAILED','QUICK_FILTER_RESET_UNAVAILABLE',
  'FILTER_RESET_UNAVAILABLE','SORT_CONTROL_UNAVAILABLE','SORT_OPTION_UNAVAILABLE',
  'APP_WARNING_CANCEL_UNAVAILABLE','APP_WARNING_DISMISS_FAILED',
  // The search entry or box not found (OPPO 12-06 06:21 sat out on UI_CONTROL_AMBIGUOUS).
  'UI_CONTROL_AMBIGUOUS','UI_CONTROL_NOT_FOUND','SEARCH_CONTROL_UNAVAILABLE','SEARCH_INPUT_UNAVAILABLE',
  // A command the gateway refused is the adapter's bug, not the phone's state.
  'ADB_COMMAND_UNSUPPORTED',
  // The computer's clipboard helper port was taken for a moment (OPPO 12-10 05:32): a host-side
  // conflict, not the phone. The next unit binds it again and fails the same way if it is still taken.
  'CLIPBOARD_PORT_BUSY','PROFILE_RESTORE_UNCONFIRMED']);
// An App or observer that ended: nothing to do with the item being read.
const APP_ENDED_CODES=new Set(['APP_MAIN_PROCESS_MISMATCH','APP_NOT_READY','OBSERVER_DETACHED']);
// A search results page whose filter or sort controls are missing.
const SEARCH_FILTER_MISSES=new Set(['QUICK_FILTER_RESET_UNAVAILABLE','FILTER_RESET_UNAVAILABLE','SORT_CONTROL_UNAVAILABLE','SORT_OPTION_UNAVAILABLE']);
// Web failures that are no platform signal: a slow page (CRAWLER_TIMEOUT) and
// the web crawler's unclassified error (CRAWLER_ACCESS_UNAVAILABLE; captchas,
// restrictions, rate limits and logins have their own codes). One alone does
// not take the web out; two in a row do.
const WEB_LONE_FAILURES=new Set(['CRAWLER_TIMEOUT','CRAWLER_ACCESS_UNAVAILABLE','PROFILE_STATE_UNAVAILABLE','NOTE_STATE_UNAVAILABLE','SEARCH_STATE_UNAVAILABLE','DOUYIN_WORKER_PROTOCOL','DOUYIN_READ_FAILED']);
const WEB_LONE_EXCLUDE_CODES=new Set(['CRAWLER_ACCESS_UNAVAILABLE','PROFILE_STATE_UNAVAILABLE','NOTE_STATE_UNAVAILABLE']);
// Before capture_cli named it, a Frida script that had ended came back as
// CAPTURE_FAILED/InvalidOperationError (Redmi 12-06 11:19), which no repair
// returned: it is an observer that ended.
function uiCode(error){
  if(error?.code==='CAPTURE_FAILED'&&error.diagnostics?.exception_type==='InvalidOperationError')return 'OBSERVER_DETACHED';
  if(error?.code==='CAPTURE_FAILED'&&error.diagnostics?.exception_type==='ObserverStartTimeout'&&error.diagnostics?.stage==='attachment')return 'OBSERVER_START_TIMEOUT';
  if(error?.code==='CAPTURE_FAILED'&&error.diagnostics?.exception_type==='NotSupportedError'&&error.diagnostics?.stage==='attachment')return 'OBSERVER_ATTACH_FAILED';
  return error?.code;
}
function repairableUiMiss(error,platform,kind){
  return REPAIRABLE_UI_CODES.has(uiCode(error)) && error.scope==='device' && platform==='xiaohongshu' && kind==='android';
}
function profilePageMiss(error,platform,operation,kind){
  return error?.code==='PHONE_FIRST_PAGE_UNOBSERVED' && error.scope==='device' &&
    platform==='xiaohongshu' && operation==='profile.posts' && kind==='android';
}
// Ports for new phones' clipboard helpers. 38617 and 38618 stay with the phones
// that have them; 38619 belongs to the older xhs_root project.
const CLIPBOARD_PORTS={from:38620,to:38639};
class Store {
  constructor(filename=':memory:', {now=Date.now,leaseMs=30000,externalIdleTimeoutMs,env=process.env,rawEvidence=new RawEvidenceStore()}={}) {
    require('./raw_migration').assertReadable(filename,rawEvidence);
    this.now=now; this.leaseMs=leaseMs;
    this.externalIdleTimeoutMs=externalIdleTimeoutMs!==undefined?externalIdleTimeoutMs:parseExternalIdleTimeoutMs(env?.EXTERNAL_LEASE_IDLE_TIMEOUT_MS??env?.DESKTOP_CONTROL_IDLE_MS,DEFAULT_EXTERNAL_LEASE_IDLE_MS);
    this.rawEvidence=rawEvidence; this.db=new Database(filename);
    if(this.db.pragma('user_version',{simple:true})>SCHEMA_VERSION){this.db.close();throw problem('DATABASE_VERSION_UNSUPPORTED',500);}
    this.db.pragma('journal_mode = WAL'); this.db.pragma('foreign_keys = ON'); this.db.pragma('busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,scope TEXT NOT NULL,key TEXT NOT NULL,hash TEXT NOT NULL,payload TEXT NOT NULL,
        state TEXT NOT NULL,reason TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL,queued_at INTEGER NOT NULL,last_dispatch INTEGER NOT NULL DEFAULT 0, UNIQUE(scope,key));
      CREATE TABLE IF NOT EXISTS units(id TEXT PRIMARY KEY,request_id TEXT NOT NULL REFERENCES requests(id),target TEXT NOT NULL,
        state TEXT NOT NULL,checkpoint TEXT,error TEXT,started INTEGER);
      CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY,kind TEXT NOT NULL,serial TEXT,clipboard_port INTEGER,capabilities TEXT NOT NULL,
        health TEXT NOT NULL,faults TEXT NOT NULL DEFAULT '{}',generation INTEGER NOT NULL DEFAULT 0,quarantined INTEGER NOT NULL DEFAULT 0,
        role TEXT NOT NULL DEFAULT 'crawler');
      CREATE UNIQUE INDEX IF NOT EXISTS device_serial ON devices(serial) WHERE serial IS NOT NULL;
      CREATE TABLE IF NOT EXISTS leases(device_id TEXT PRIMARY KEY REFERENCES devices(id),token TEXT UNIQUE NOT NULL,owner TEXT NOT NULL,
        generation INTEGER NOT NULL,expires INTEGER NOT NULL,attempt_id TEXT);
      CREATE TABLE IF NOT EXISTS lease_activity(token TEXT PRIMARY KEY,device_id TEXT NOT NULL,owner TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,last_activity_at INTEGER NOT NULL,had_user_input INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY,unit_id TEXT NOT NULL REFERENCES units(id),device_id TEXT NOT NULL REFERENCES devices(id),
        state TEXT NOT NULL,started INTEGER NOT NULL,finished INTEGER,error TEXT);
      CREATE TABLE IF NOT EXISTS unit_device_exclusions(unit_id TEXT NOT NULL REFERENCES units(id),device_id TEXT NOT NULL REFERENCES devices(id),
        PRIMARY KEY(unit_id,device_id));
      CREATE TABLE IF NOT EXISTS decisions(id TEXT PRIMARY KEY,unit_id TEXT NOT NULL REFERENCES units(id),checkpoint_hash TEXT NOT NULL,
        action TEXT,created INTEGER NOT NULL,deadline INTEGER NOT NULL, UNIQUE(unit_id,checkpoint_hash));
      CREATE TABLE IF NOT EXISTS results(seq INTEGER PRIMARY KEY AUTOINCREMENT,request_id TEXT NOT NULL REFERENCES requests(id),
        unit_id TEXT NOT NULL REFERENCES units(id),item_key TEXT NOT NULL,payload TEXT NOT NULL,attempt_id TEXT NOT NULL, UNIQUE(unit_id,item_key));
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,request_id TEXT REFERENCES requests(id),type TEXT NOT NULL,
        payload TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,platform TEXT NOT NULL,handle TEXT,
        device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,auth_state TEXT NOT NULL DEFAULT 'unknown',
        proxy_url TEXT,last_verified_at INTEGER,metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS accounts_platform ON accounts(platform);
      CREATE INDEX IF NOT EXISTS accounts_device ON accounts(device_id);

    `);
    this.db.exec("CREATE INDEX IF NOT EXISTS events_device_seq ON events(json_extract(payload,'$.device_id'),seq) WHERE json_extract(payload,'$.device_id') IS NOT NULL");
    this.db.exec("CREATE INDEX IF NOT EXISTS attempts_started ON attempts(started)");
    this.tx(()=>{
      for(const [name,type] of [['phase',"TEXT NOT NULL DEFAULT 'page'"],['subject_id','TEXT'],['capture_share','INTEGER']]){
        if(!this.db.prepare('PRAGMA table_info(decisions)').all().some(c=>c.name===name))this.db.exec(`ALTER TABLE decisions ADD COLUMN ${name} ${type}`);
      }
      if(!this.db.prepare('PRAGMA table_info(devices)').all().some(c=>c.name==='clipboard_port'))this.db.exec('ALTER TABLE devices ADD COLUMN clipboard_port INTEGER');
      if(!this.db.prepare('PRAGMA table_info(devices)').all().some(c=>c.name==='role'))this.db.exec("ALTER TABLE devices ADD COLUMN role TEXT NOT NULL DEFAULT 'crawler'");
      if(!this.db.prepare('PRAGMA table_info(requests)').all().some(c=>c.name==='queued_at')){
        this.db.exec('ALTER TABLE requests ADD COLUMN queued_at INTEGER NOT NULL DEFAULT 0; UPDATE requests SET queued_at=created');
      }
      if(!this.db.prepare('PRAGMA table_info(lease_activity)').all().some(c=>c.name==='had_user_input')){
        this.db.exec('ALTER TABLE lease_activity ADD COLUMN had_user_input INTEGER NOT NULL DEFAULT 0');
      }
      for(const d of this.db.prepare("SELECT id FROM devices WHERE kind='android' AND clipboard_port IS NULL ORDER BY id").all()){
        this.db.prepare('UPDATE devices SET clipboard_port=? WHERE id=?').run(this.nextClipboardPort(),d.id);
      }
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS device_clipboard_port ON devices(clipboard_port)');
      const seedAt=this.now();
      for(const d of this.db.prepare("SELECT id,kind,capabilities FROM devices WHERE kind IN ('web','android')").all()){
        const platforms=d.kind==='web'?[webDevicePlatform(d.id)].filter(Boolean):[...new Set((parse(d.capabilities)||[]).map(c=>c?.platform).filter(p=>PLATFORMS.includes(p)))];
        for(const platform of platforms){
          this.db.prepare(`INSERT OR IGNORE INTO accounts(id,platform,handle,device_id,auth_state,metadata_json,created_at,updated_at)
            VALUES (?,?,?,?,?,'{}',?,?)`).run(`account:${platform}:${d.id}`,platform,d.id,d.id,'unknown',seedAt,seedAt);
        }
      }
      this.db.pragma('user_version = '+SCHEMA_VERSION);
    });
  }
  close(){this.db.close();}
  resetAllocations() {
    return this.tx(()=>{
      // A recorded Android command may still be running on that phone after a
      // host crash. Its isolation is independent of the queue's temporary leases.
      if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='device_commands'").get()){
        const uncertain=this.db.prepare("SELECT d.id FROM device_commands c JOIN devices d ON d.id=c.device_id WHERE d.quarantined=0").all();
        for(const {id} of uncertain)this.quarantine(id,'DEVICE_COMMAND_INTERRUPTED');
        this.db.exec('DELETE FROM device_commands');
      }
      const affected=this.db.prepare("SELECT DISTINCT request_id FROM units WHERE state IN ('running','waiting_decision')").all();
      this.db.prepare("UPDATE attempts SET state='stopped',finished=? WHERE finished IS NULL").run(this.now());
      this.db.exec(`DELETE FROM leases;
        DELETE FROM lease_activity;
        UPDATE units SET state='queued',started=NULL WHERE state IN ('running','waiting_decision')`);
      for(const {request_id} of affected)this.settle(request_id);
    });
  }
  tx(fn){return this.db.transaction(fn).immediate();}
  event(id,type,payload={}) { this.db.prepare('INSERT INTO events(request_id,type,payload,created) VALUES (?,?,?,?)').run(id,type,canonical(payload),this.now()); }
  request(id,scope) {
    const row=this.db.prepare('SELECT * FROM requests WHERE id=?').get(id);
    if(!row || (scope!==undefined && row.scope!==scope)) throw problem('REQUEST_NOT_FOUND',404);
    return {id:row.id,state:row.state,reason:row.reason,created:row.created,updated:row.updated,payload:parse(row.payload),
      decisions:this.db.prepare('SELECT d.id,d.unit_id,d.action,d.deadline,d.checkpoint_hash,d.phase,d.subject_id,d.capture_share,u.checkpoint FROM decisions d JOIN units u ON u.id=d.unit_id WHERE u.request_id=? ORDER BY d.created').all(id).filter(d=>d.action!==null||d.checkpoint_hash===digest(parse(d.checkpoint))).map(({checkpoint,...d})=>({...d,capture_share:d.capture_share===null?null:!!d.capture_share})),
      units:this.db.prepare('SELECT id,state,target,checkpoint,error FROM units WHERE request_id=? ORDER BY rowid').all(id)
        .map(u=>({...u,target:parse(u.target),checkpoint:parse(u.checkpoint),error:parse(u.error)}))};
  }
  submit(input,scope='local') {
    const payload=normalize(input), hash=digest(payload);
    return this.tx(()=>{
      const prior=this.db.prepare('SELECT id,hash FROM requests WHERE scope=? AND key=?').get(scope,payload.idempotency_key);
      if(prior){if(prior.hash!==hash)throw problem('IDEMPOTENCY_CONFLICT',409);return this.request(prior.id);}
      if(payload.cache.mode==='only')throw problem('CACHE_MISS',404);
      const id=randomUUID(),at=this.now();
      this.db.prepare('INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id,scope,payload.idempotency_key,hash,canonical(payload),'queued',at,at,at);
      for(const target of payload.targets) this.db.prepare('INSERT INTO units(id,request_id,target,state) VALUES (?,?,?,?)').run(randomUUID(),id,canonical(target),'queued');
      this.event(id,'request.accepted'); return this.request(id);
    });
  }
  devices(){return this.db.prepare('SELECT d.*,l.owner,l.expires,l.attempt_id FROM devices d LEFT JOIN leases l ON l.device_id=d.id ORDER BY d.id').all()
    .map(d=>({...d,capabilities:parse(d.capabilities),faults:parse(d.faults)}));}
  nextClipboardPort(){
    const used=new Set(this.db.prepare('SELECT clipboard_port port FROM devices WHERE clipboard_port IS NOT NULL').all().map(r=>r.port));
    for(let port=CLIPBOARD_PORTS.from;port<=CLIPBOARD_PORTS.to;port++)if(!used.has(port))return port;
    throw problem('CLIPBOARD_PORT_CAPACITY',409);
  }
  // Registrations made inside fn count by their net effect: one device.registered
  // event per device whose capabilities ended up different, none otherwise.
  coalesceRegistrations(fn){
    if(this.registrations)return fn();
    const before=this.registrations=new Map();
    try{return fn();}
    finally{
      this.registrations=null;
      for(const [id,capabilities] of before)
        if(this.db.prepare('SELECT capabilities FROM devices WHERE id=?').get(id)?.capabilities!==capabilities)this.event(null,'device.registered',{device_id:id});
    }
  }
  register({id,kind,serial=null,capabilities=[]}) {
    const webPlatform=kind==='web'?webDevicePlatform(id):null;
    if(!identifier(id) || !DEVICE_KINDS.includes(kind) || (kind==='android' && !identifier(serial)) ||
      (kind==='web' && !webPlatform) || (kind==='headless' && (serial!==null || !/^headless:[a-z0-9_-]+(?::[a-z0-9_-]+)?$/.test(id))) || !Array.isArray(capabilities) ||
      capabilities.some(c=>!PLATFORMS.includes(c.platform)||!OPERATIONS.includes(c.operation))) throw problem('INVALID_DEVICE');
    if(kind==='web' && (serial!==null || capabilities.some(c=>c.platform !== webPlatform)))throw problem('INVALID_DEVICE');
    return this.tx(()=>{
      const prior=this.db.prepare('SELECT * FROM devices WHERE id=?').get(id);
      if(prior && (prior.kind!==kind || prior.serial!==serial))throw problem('DEVICE_IDENTITY_CONFLICT',409);
      // Registration must not clear a fault or quarantine, nor grant capabilities while held.
      if(this.db.prepare('SELECT 1 FROM leases WHERE device_id=?').get(id))throw problem('DEVICE_BUSY',409);
      const clipboardPort=prior?.clipboard_port??(kind==='android'?this.nextClipboardPort():null);
      this.db.prepare(`INSERT INTO devices(id,kind,serial,clipboard_port,capabilities,health) VALUES (?,?,?,?,?,'ready')
        ON CONFLICT(id) DO UPDATE SET capabilities=excluded.capabilities`).run(id,kind,serial,clipboardPort,canonical(capabilities));
      const accountPlatforms=webPlatform?[webPlatform]:(kind==='android'?[...new Set(capabilities.map(c=>c.platform).filter(p=>PLATFORMS.includes(p)))]:[]);
      if(accountPlatforms.length){
        const at=this.now();
        for(const p of accountPlatforms){
          this.db.prepare(`INSERT OR IGNORE INTO accounts(id,platform,handle,device_id,auth_state,metadata_json,created_at,updated_at)
            VALUES (?,?,?,?,?,'{}',?,?)`).run(`account:${p}:${id}`,p,id,id,'unknown',at,at);
        }
      }
      if(this.registrations){if(!this.registrations.has(id))this.registrations.set(id,prior?.capabilities??null);}
      else if(prior?.capabilities!==canonical(capabilities))this.event(null,'device.registered',{device_id:id});
      return id;
    });
  }
  setPresence(deviceId,present) {
    if(typeof present!=='boolean')throw problem('INVALID_PRESENCE');
    return this.tx(()=>{
      const d=this.db.prepare('SELECT * FROM devices WHERE id=?').get(deviceId);
      if(!d)throw problem('DEVICE_NOT_FOUND',404);
      if(!['ready','disconnected'].includes(d.health))return;
      const health=present?'ready':'disconnected';
      if(health===d.health)return;
      this.db.prepare('UPDATE devices SET health=? WHERE id=?').run(health,deviceId);
      this.event(null,'device.presence',{device_id:deviceId,present});
    });
  }
  // Dispatch policy v2: phones first; within a kind the device that has worked
  // least in the last 24 hours, then stable ID order. (v1 was ID order alone:
  // Redmi took every item and OPPO sat idle for days, 12-01 to 12-05.)
  preferredDevices(devices, payload=null) {
    if(devices.length<2)return [...devices];
    const now=this.now();
    const used=new Map(this.db.prepare('SELECT device_id,count(*) n FROM attempts WHERE started>=? GROUP BY device_id').all(now-86400000).map(r=>[r.device_id,r.n]));
    // Devices in post-brake recovery (active pace_ceiling) take work last within their kind.
    const recovering=new Set();
    try{for(const r of this.db.prepare('SELECT device_id FROM device_pacing WHERE pace_ceiling IS NOT NULL AND ceiling_until>?').all(now))recovering.add(r.device_id);}catch{}
    const boundedProfile=payload?.operation==='profile.posts'&&Number.isFinite(payload?.params?.max_items)&&payload.params.max_items>0&&!payload?.params?.native_request?.profile_walk;
    const preferWeb=!payload?.params?.native_request?.representation&&payload?.priority!=='campaign'&&(boundedProfile||(payload?.priority==='background'&&['profile.posts','post.detail'].includes(payload?.operation)));
    const kindRank=d=>preferWeb?(d.kind==='web'?0:1):(d.kind==='android'?0:1);
    return [...devices].sort((a,b)=>kindRank(a)-kindRank(b)||(recovering.has(a.id)?1:0)-(recovering.has(b.id)?1:0)||(used.get(a.id)||0)-(used.get(b.id)||0)||a.id.localeCompare(b.id));
  }
  compatible(d,p) {
    return (!p.params.native_request?.representation||d.kind===(p.params.native_request.representation==='ui_identity'?'android':'web')) && p.routing.kinds.includes(d.kind) && (!p.routing.device_ids.length||p.routing.device_ids.includes(d.id)) &&
      d.capabilities.some(c=>c.platform===p.platform&&c.operation===p.operation && (p.params.native_request?.kind!=='location_page'||(c.native_kinds||[]).includes('location_page')) && (p.params.native_request?.representation==='ui_identity'?(c.representations||[]).includes('ui_identity'):(!c.representations||c.representations.includes(p.params.native_request?.representation))) &&
        (!p.params.sort || (Array.isArray(c.sorts)&&c.sorts.includes(p.params.sort))) &&
        (!p.params.filters || Object.keys(p.params.filters).every(k=>(c.filters||[]).includes(k))));
  }
  healthy(d,p) {const fault=d.faults[p.platform];const anonymous=p.platform==='xiaohongshu'&&d.kind==='web'&&(p.operation==='link.resolve'||['share_page','mobile_metadata','mobile_detail'].includes(p.params.native_request?.representation));return d.health==='ready'&&!d.quarantined&&(!fault||(anonymous&&fault==='LOGIN_REQUIRED'));}
  acquire(deviceId,owner,attemptId=null,{control=false,connectionRepair=false,probe=false}={}) {
    const d=this.db.prepare('SELECT * FROM devices WHERE id=?').get(deviceId);
    const repair=connectionRepair && d?.kind==='android' && !attemptId && owner==='local:connection-repair';
    const probing=probe && !attemptId && owner==='local:post-control-probe';
    if(!d || (d.quarantined&&!repair&&!probing) || (d.health!=='ready'&&!(control&&d.kind==='web')&&!repair&&!probing))throw problem('DEVICE_UNAVAILABLE',409);
    if(this.db.prepare('SELECT 1 FROM leases WHERE device_id=?').get(deviceId))throw problem('DEVICE_BUSY',409);
    this.assertNoCommand(deviceId);
    const at=this.now(),generation=d.generation+1,token=randomUUID(),expires=at+this.leaseMs;
    this.db.prepare('UPDATE devices SET generation=? WHERE id=?').run(generation,deviceId);
    this.db.prepare('INSERT INTO leases VALUES (?,?,?,?,?,?)').run(deviceId,token,owner,generation,expires,attemptId);
    if(!attemptId)this.db.prepare('INSERT OR REPLACE INTO lease_activity(token,device_id,owner,acquired_at,last_activity_at,had_user_input) VALUES (?,?,?,?,?,0)').run(token,deviceId,owner,at,at);
    return {device_id:deviceId,token,generation,expires,attempt_id:attemptId};
  }
  externalLease(deviceId,owner,options={}) {
    if(!identifier(owner))throw problem('INVALID_OWNER');
    return this.tx(()=>{this.expireInside();const lease=this.acquire(deviceId,owner,null,options);this.event(null,'lease.acquired',{device_id:deviceId,owner,generation:lease.generation});return lease;});
  }
  assertLease(lease,{owner=null,externalOnly=false}={}) {
    const current=this.fence(lease);
    if(owner!==null && current.owner!==owner)throw problem('LEASE_OWNER_MISMATCH',403);
    if(externalOnly && current.attempt_id)throw problem('WORKER_STOP_REQUIRED',409);
    return {...current};
  }
  hasActiveCommand(deviceId) {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='device_commands'").get() && this.db.prepare('SELECT 1 FROM device_commands WHERE device_id=?').get(deviceId));
  }
  assertNoCommand(deviceId) {
    if(this.hasActiveCommand(deviceId))throw problem('DEVICE_COMMAND_ACTIVE',409);
  }
  isExternalOwner(owner){return typeof owner==='string'&&owner.startsWith('external:');}
  leaseActivity(token){
    if(!token)return null;
    const row=this.db.prepare('SELECT token,device_id,owner,acquired_at,last_activity_at,had_user_input FROM lease_activity WHERE token=?').get(token);
    return row?{...row,had_user_input:Boolean(row.had_user_input)}:null;
  }
  isExternalIdleExpired(row,now=this.now()) {
    if(!row||row.attempt_id||!this.isExternalOwner(row.owner)||!(this.externalIdleTimeoutMs>0))return false;
    const act=this.leaseActivity(row.token);
    if(!act||!Number.isFinite(act.last_activity_at))return false;
    return (now-act.last_activity_at)>=this.externalIdleTimeoutMs;
  }
  recordExternalActivity(lease,{userInput=true}={}) {
    return this.tx(()=>{
      const row=this.fence(lease);
      if(row.attempt_id)return null;
      const now=this.now(),flag=userInput?1:0;
      this.db.prepare(`INSERT INTO lease_activity(token,device_id,owner,acquired_at,last_activity_at,had_user_input) VALUES (?,?,?,?,?,?)
        ON CONFLICT(token) DO UPDATE SET last_activity_at=excluded.last_activity_at,had_user_input=CASE WHEN excluded.had_user_input=1 THEN 1 ELSE lease_activity.had_user_input END`).run(row.token,row.device_id,row.owner,now,now,flag);
      return {device_id:row.device_id,token:row.token,last_activity_at:now,had_user_input:Boolean(flag)};
    });
  }
  idleExternalLeases(now=this.now()) {
    if(!(this.externalIdleTimeoutMs>0))return [];
    const cutoff=now-this.externalIdleTimeoutMs;
    return this.db.prepare(`SELECT l.device_id,l.token,l.owner,l.generation,l.expires,a.acquired_at,a.last_activity_at
      FROM leases l JOIN lease_activity a ON a.token=l.token
      WHERE l.attempt_id IS NULL AND l.owner LIKE 'external:%' AND l.expires>? AND a.last_activity_at<=? ORDER BY a.last_activity_at ASC`).all(now,cutoff)
      .map(r=>({...r,idle_ms:Math.max(0,now-r.last_activity_at)}));
  }
  fence(lease) {
    if(!lease || !identifier(lease.device_id)||!identifier(lease.token)||!Number.isSafeInteger(lease.generation))throw problem('LEASE_LOST',409);
    const row=this.db.prepare('SELECT * FROM leases WHERE device_id=? AND token=? AND generation=?').get(lease.device_id,lease.token,lease.generation);
    if(!row || row.expires<=this.now())throw problem('LEASE_LOST',409);
    return row;
  }
  heartbeat(lease,{activity=false}={}){
    const result=this.tx(()=>{
      const row=this.fence(lease);
      const now=this.now();
      if(!activity&&this.isExternalIdleExpired(row,now)&&!this.hasActiveCommand(row.device_id)){
        const act=this.leaseActivity(row.token);
        const idleMs=act?Math.max(0,now-act.last_activity_at):this.externalIdleTimeoutMs;
        this.db.prepare('DELETE FROM leases WHERE token=?').run(row.token);
        this.db.prepare('DELETE FROM lease_activity WHERE token=?').run(row.token);
        this.event(null,'lease.released',{device_id:row.device_id,owner:row.owner,generation:row.generation,reason:'IDLE_TIMEOUT',idle_ms:idleMs});
        return {idleExpired:true};
      }
      const expires=now+this.leaseMs;
      this.db.prepare('UPDATE leases SET expires=? WHERE token=?').run(expires,lease.token);
      if(activity&&!row.attempt_id)this.db.prepare('INSERT INTO lease_activity(token,device_id,owner,acquired_at,last_activity_at,had_user_input) VALUES (?,?,?,?,?,1) ON CONFLICT(token) DO UPDATE SET last_activity_at=excluded.last_activity_at,had_user_input=1').run(row.token,row.device_id,row.owner,now,now);
      return {idleExpired:false,lease:{...lease,expires}};
    });
    if(result.idleExpired)throw problem('IDLE_TIMEOUT',409);
    return result.lease;
  }
  releaseExternal(lease,{reason=null,idleMs=null,hadUserInput=null}={}){
    return this.tx(()=>{
      const l=this.fence(lease);if(l.attempt_id)throw problem('WORKER_STOP_REQUIRED',409);
      this.assertNoCommand(lease.device_id);
      const act=this.leaseActivity(lease.token);
      const hadInput=hadUserInput===true||Boolean(act?.had_user_input);
      this.db.prepare('DELETE FROM leases WHERE token=?').run(lease.token);
      this.db.prepare('DELETE FROM lease_activity WHERE token=?').run(lease.token);
      this.event(null,'lease.released',{device_id:lease.device_id,owner:l.owner,generation:l.generation,...(reason?{reason}:{}),...(Number.isFinite(idleMs)?{idle_ms:idleMs}:{}),...(hadInput?{had_user_input:true}:{})});
      return {released:true,had_user_input:hadInput,generation:l.generation,...(reason?{reason}:{})};
    });
  }
  state(id,state,reason=null) {
    const old=this.db.prepare('SELECT state,reason FROM requests WHERE id=?').get(id);
    if(old.state===state&&old.reason===reason)return;
    const enteringQueue=['queued','waiting_resources'].includes(state) && !['queued','waiting_resources'].includes(old.state);
    if(enteringQueue)this.db.prepare('UPDATE requests SET queued_at=? WHERE id=?').run(this.now(),id);
    this.db.prepare('UPDATE requests SET state=?,reason=?,updated=? WHERE id=?').run(state,reason,this.now(),id);
    this.event(id,'request.state',{state,reason});
  }
  settle(id) {
    const r=this.request(id);if(TERMINAL.has(r.state))return;
    const active=r.units.some(u=>['running','waiting_decision'].includes(u.state));
    if(r.state==='pausing'||r.state==='cancelling') {
      if(!active){
        // A cancelled request's waiting units are cancelled too; left "queued"
        // they piled up (343 on 12-02) and made the queue look full.
        if(r.state==='cancelling')this.db.prepare("UPDATE units SET state='cancelled' WHERE request_id=? AND state='queued'").run(id);
        this.state(id,r.state==='pausing'?'paused':'cancelled');
      }
      return;
    }
    if(r.state==='paused')return;
    if(active){this.state(id,'running');return;}
    if(r.units.some(u=>u.state==='queued')){this.state(id,'queued');return;}
    const failed=r.units.some(u=>u.state==='failed');
    const hasResults=!!this.db.prepare('SELECT 1 FROM results WHERE request_id=? LIMIT 1').get(id);
    this.state(id,failed?(hasResults?'partial':'failed'):'succeeded');
  }
  // accepts(deviceId,payload): an extra per-device filter (e.g. a phone on
  // probation that may not search yet).
  claim({deviceIds=null,accepts=null}={}) {
    return this.tx(()=>{
      this.expireInside();
      if(deviceIds!==null && !deviceIds.length)return null;
      // Campaign work first, background last; turns within a rank (12-06: Miyaki's
      // link reads waited behind food and backfill reads and were cancelled).
      const rows=this.db.prepare("SELECT * FROM requests WHERE state IN ('queued','running','waiting_resources') ORDER BY CASE json_extract(payload,'$.priority') WHEN 'campaign' THEN 0 WHEN 'background' THEN 2 ELSE 1 END,last_dispatch,created,rowid").all();
      for(const row of rows) {
        const r=this.request(row.id),p=r.payload;
        const units=this.db.prepare(`SELECT u.*,(SELECT json_group_array(device_id) FROM unit_device_exclusions WHERE unit_id=u.id) excluded
          FROM units u WHERE u.request_id=? AND u.state='queued' ORDER BY u.rowid`).all(r.id);
        if(!units.length)continue;
        const running=r.units.filter(u=>['running','waiting_decision'].includes(u.state)).length;
        if(this.now()-row.queued_at>=p.limits.queue_timeout_seconds*1000 && !running) {
          this.db.prepare("UPDATE units SET state='failed',error=? WHERE request_id=? AND state='queued'").run(canonical({code:'QUEUE_DEADLINE'}),r.id);this.settle(r.id);continue;
        }
        const candidates=this.devices().filter(d=>this.compatible(d,p));
        const healthy=candidates.filter(d=>this.healthy(d,p));
        if(!healthy.length) {
          // No registered device yet is an initial configuration wait. Existing failed devices are terminal until explicit retry.
          if(!candidates.length){if(!running)this.state(r.id,'waiting_resources','NO_CAPABLE_DEVICE');continue;}
          if(running)continue;
          if(candidates.some(d=>d.quarantined)){this.state(r.id,'waiting_resources','DEVICE_QUARANTINED');continue;}
          this.db.prepare("UPDATE units SET state='failed',error=? WHERE request_id=? AND state='queued'").run(canonical({code:'NO_AVAILABLE_DEVICE'}),r.id);this.settle(r.id);continue;
        }
        const free=this.preferredDevices(healthy.filter(d=>!d.owner && (deviceIds===null || deviceIds.includes(d.id)) && (!this.modes||this.modes.accepts(d.id,p)) && (!accepts||accepts(d.id,p))), p);
        let unit,device,waitingReason;
        for(const queued of units){
          const excluded=parse(queued.excluded);
          device=free.find(d=>!excluded.includes(d.id));
          if(device){unit=queued;break;}
          if(healthy.some(d=>!excluded.includes(d.id)))waitingReason='DEVICES_BUSY';
          else if(candidates.some(d=>d.quarantined&&!excluded.includes(d.id)))waitingReason??='DEVICE_QUARANTINED';
          else this.db.prepare("UPDATE units SET state='failed' WHERE id=?").run(queued.id);
        }
        if(!unit){
          if(!waitingReason)this.settle(r.id);
          else if(!running)this.state(r.id,'waiting_resources',waitingReason);
          continue;
        }
        const competing=rows.some(other=>other.id!==r.id && free.some(d=>this.compatible(d,parse(other.payload))) &&
          this.db.prepare("SELECT 1 FROM units WHERE request_id=? AND state='queued'").get(other.id));
        const target=parallelism(p.effort,free.length+running,competing);
        if(running>=target)continue;
        const attemptId=randomUUID(),at=this.now();
        // The execution clock runs only while the unit is on a device: the
        // wait after a device fault for the next free phone does not count
        // (12-05: a search requeued at 14:00 met its first free phone at 14:57
        // and failed EXECUTION_DEADLINE without running again).
        let started=unit.started;
        if(started!==null){
          const last=this.db.prepare('SELECT max(finished) f FROM attempts WHERE unit_id=?').get(unit.id).f;
          if(last!==null&&last>=started&&at>last)started+=at-last;
        }
        if(started!==null && at-started>=p.limits.execution_timeout_seconds*1000){
          this.db.prepare("UPDATE units SET state='failed',error=? WHERE id=?").run(canonical({code:'EXECUTION_DEADLINE'}),unit.id);this.settle(r.id);continue;
        }
        const lease=this.acquire(device.id,r.id,attemptId);
        this.db.prepare("INSERT INTO attempts(id,unit_id,device_id,state,started) VALUES (?,?,?,'running',?)").run(attemptId,unit.id,device.id,at);
        this.db.prepare("UPDATE units SET state='running',started=? WHERE id=?").run(started??at,unit.id);
        // Monotonic dispatch sequence ensures fair rotation even within one clock tick.
        const dispatch=this.db.prepare('SELECT coalesce(max(last_dispatch),0)+1 n FROM requests').get().n;
        this.db.prepare('UPDATE requests SET last_dispatch=? WHERE id=?').run(dispatch,r.id);
        this.state(r.id,'running');this.event(r.id,'unit.started',{unit_id:unit.id,device_id:device.id,attempt_id:attemptId});
        return {request_id:r.id,unit_id:unit.id,attempt_id:attemptId,device_id:device.id,target:parse(unit.target),payload:p,checkpoint:parse(unit.checkpoint),lease};
      }
      return null;
    });
  }
  active(claim) {
    const lease=this.fence(claim.lease);
    const a=this.db.prepare('SELECT * FROM attempts WHERE id=? AND unit_id=? AND device_id=?').get(claim.attempt_id,claim.unit_id,claim.device_id);
    if(!a || a.state!=='running' || lease.attempt_id!==a.id || lease.owner!==claim.request_id)throw problem('ATTEMPT_LOST',409);
    const u=this.db.prepare('SELECT * FROM units WHERE id=? AND request_id=?').get(claim.unit_id,claim.request_id);
    if(!u || !['running','waiting_decision'].includes(u.state))throw problem('ATTEMPT_LOST',409);
    return a;
  }
  commit(claim,{items=[],checkpoint=null,done=false}={}) {
    return this.tx(()=>{
      this.active(claim);
      if(this.db.prepare('SELECT state FROM units WHERE id=?').get(claim.unit_id).state==='waiting_decision')throw problem('BUSINESS_DECISION_REQUIRED',409);
      if(!Array.isArray(items) || items.some(i=>!identifier(i.key)||!i.value||typeof i.value!=='object'))throw problem('INVALID_RESULTS');
      // First committed evidence wins; later attempts cannot change observation clocks.
      for(const item of items){
        if(this.db.prepare('SELECT 1 FROM results WHERE unit_id=? AND item_key=?').get(claim.unit_id,item.key))continue;
        const value=persistResult(this.rawEvidence,claim,item.value);
        this.active(claim); // Archive I/O cannot extend a fenced execution lease.
        this.db.prepare('INSERT INTO results(request_id,unit_id,item_key,payload,attempt_id) VALUES (?,?,?,?,?)')
          .run(claim.request_id,claim.unit_id,item.key,canonical(value),claim.attempt_id);
      }
      this.db.prepare('UPDATE units SET checkpoint=? WHERE id=?').run(canonical(checkpoint),claim.unit_id);
      this.event(claim.request_id,'unit.checkpoint',{unit_id:claim.unit_id,attempt_id:claim.attempt_id,count:items.length});
      if(done){this.db.prepare("UPDATE units SET state='succeeded',error=NULL WHERE id=?").run(claim.unit_id);this.finish(claim,'succeeded');}
      this.settle(claim.request_id);
    });
  }
  finish(claim,state,error=null) {
    this.assertNoCommand(claim.device_id);
    const finishedAt=this.now();
    this.db.prepare('UPDATE attempts SET state=?,finished=?,error=? WHERE id=?').run(state,finishedAt,error?canonical(error):null,claim.attempt_id);
    this.db.prepare('DELETE FROM leases WHERE token=?').run(claim.lease.token);
    this.db.prepare('DELETE FROM lease_activity WHERE token=?').run(claim.lease.token);
    if(state==='succeeded'&&claim.payload?.platform){
      this.db.prepare("UPDATE accounts SET auth_state='valid',last_verified_at=?,updated_at=? WHERE device_id=? AND platform=?").run(finishedAt,finishedAt,claim.device_id,claim.payload.platform);
    }
  }
  fail(claim,error) {
    if(!error || !identifier(error.code)||!['item','platform','device'].includes(error.scope))throw problem('INVALID_ERROR');
    return this.tx(()=>{
      this.active(claim);
      if(error.scope==='device'){
        const device=this.db.prepare('SELECT kind,quarantined FROM devices WHERE id=?').get(claim.device_id);
        // A search page whose filter or sort controls are missing fails that
        // keyword, not the phone (上海精酿 took both phones down overnight; a
        // missing 重置 kept the only search phone out for 3 hours 12-04).
        // Only two different keywords missing in a row point at the phone.
        const target=this.db.prepare('SELECT target FROM units WHERE id=?').get(claim.unit_id)?.target;
        const keyword=parse(target)?.keyword;
        if(SEARCH_FILTER_MISSES.has(error.code)&&keyword&&!this.searchFilterPhoneFault(claim,keyword))error={...error,scope:'item'};
        else if(!device.quarantined&&profilePageMiss(error,claim.payload.platform,claim.payload.operation,device.kind)){
          this.db.prepare('INSERT OR IGNORE INTO unit_device_exclusions VALUES (?,?)').run(claim.unit_id,claim.device_id);
          error={...error,scope:'operation'};
        }else if(device.kind==='web'&&WEB_LONE_FAILURES.has(error.code)&&!this.previousWebFailure(claim)){
          // An unclassified error belongs to that note: it is not read on the web
          // again (12-06 15:51: a post.detail sent without its xsec_token left the
          // web unavailable, and campaign short links resolve only on web).
          if(WEB_LONE_EXCLUDE_CODES.has(error.code))this.db.prepare('INSERT OR IGNORE INTO unit_device_exclusions VALUES (?,?)').run(claim.unit_id,claim.device_id);
          error={...error,scope:'operation'};
        }
        else this.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(claim.device_id);
      }
      // Altered note ids: the list goes to another device. The pacer's brake rests
      // this phone; there is nothing on it for an operator to clear, so no fault.
      if(error.code==='XHS_NOTE_IDS_ALTERED'&&error.scope==='platform'){
        this.db.prepare('INSERT OR IGNORE INTO unit_device_exclusions VALUES (?,?)').run(claim.unit_id,claim.device_id);
        error={...error,scope:'operation'};
      }
      // Bilibili rate-limits (-412/-799/429) trigger escalating pacer backoff instead
      // of permanently faulting the web device; the unit stays queued for retry after cooldown.
      if(error.code==='RATE_LIMITED'&&error.scope==='platform'&&claim.payload?.platform==='bili'){
        error={...error,scope:'operation'};
      }
      if(error.scope==='platform'){
        const d=this.db.prepare('SELECT faults FROM devices WHERE id=?').get(claim.device_id);
        this.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(canonical({...parse(d.faults),[claim.payload.platform]:error.code}),claim.device_id);
        const nextAuth=/VERIFICATION|CAPTCHA/i.test(error.code)?'verification_required':/LOGIN/i.test(error.code)?'expired':/RESTRICT|BANNED/i.test(error.code)?'restricted':null;
        if(nextAuth)this.db.prepare('UPDATE accounts SET auth_state=?,updated_at=? WHERE device_id=? AND platform=?').run(nextAuth,this.now(),claim.device_id,claim.payload.platform);
      }
      this.db.prepare('UPDATE units SET state=?,error=? WHERE id=?').run(error.scope==='item'?'failed':'queued',canonical(error),claim.unit_id);
      this.finish(claim,'failed',error);this.event(claim.request_id,'unit.failed',{unit_id:claim.unit_id,device_id:claim.device_id,code:error.code,...(error.diagnostics?{diagnostics:error.diagnostics}:{})});this.settle(claim.request_id);
    });
  }
  // A web read that ran out of time (CRAWLER_TIMEOUT: a slow page, not a
  // platform signal; overlays and captchas have their own codes) goes back to
  // the queue once; two in a row on the device take it out. 12-06 10:46: one
  // slow post.detail left the web unavailable until an operator resumed it,
  // and campaign link reads resolve only on web.
  lastRecoveredAt(deviceId){
    return this.db.prepare("SELECT coalesce(max(created),0) at FROM events WHERE type='device.recovered' AND coalesce(json_extract(payload,'$.lone'),0)=0 AND json_extract(payload,'$.device_id')=?").get(deviceId)?.at||0;
  }
  previousWebFailure(claim){
    const since=this.lastRecoveredAt(claim.device_id);
    const prev=this.db.prepare(`SELECT state,json_extract(error,'$.code') code FROM attempts
      WHERE device_id=? AND id<>? AND finished IS NOT NULL AND finished>? ORDER BY rowid DESC LIMIT 1`).get(claim.device_id,claim.attempt_id,since);
    return !!prev&&prev.state==='failed'&&WEB_LONE_FAILURES.has(prev.code);
  }
  // A web left unavailable by one lone timeout before that rule (its last
  // attempt a timeout, the one before not) is back in service at start.
  restoreLoneWebFailure(){
    return this.tx(()=>{
      const restored=[];
      for(const d of this.db.prepare("SELECT id FROM devices WHERE kind='web' AND health='unavailable' AND quarantined=0 AND NOT EXISTS (SELECT 1 FROM json_each(faults))").all()){
        const since=this.lastRecoveredAt(d.id);
        const [last,before]=this.db.prepare("SELECT state,json_extract(error,'$.code') code FROM attempts WHERE device_id=? AND finished IS NOT NULL AND finished>? ORDER BY rowid DESC LIMIT 2").all(d.id,since);
        const timeout=a=>a?.state==='failed'&&WEB_LONE_FAILURES.has(a.code);
        if(!timeout(last)||timeout(before)||this.db.prepare('SELECT 1 FROM leases WHERE device_id=?').get(d.id))continue;
        this.db.prepare("UPDATE devices SET health='ready' WHERE id=?").run(d.id);
        this.event(null,'device.recovered',{device_id:d.id,reason:last.code,lone:true});restored.push(d.id);
      }
      return restored;
    });
  }
  // The phone's previous finished search also lost its filter controls, on
  // another keyword: two misses in a row are the phone's, not the keywords'.
  searchFilterPhoneFault(claim,keyword){
    const prev=this.db.prepare(`SELECT a.state,json_extract(a.error,'$.code') code,json_extract(u.target,'$.keyword') keyword
      FROM attempts a JOIN units u ON u.id=a.unit_id WHERE a.device_id=? AND a.id<>? AND a.finished IS NOT NULL
      AND json_extract(u.target,'$.keyword') IS NOT NULL ORDER BY a.rowid DESC LIMIT 1`).get(claim.device_id,claim.attempt_id);
    return !!prev&&prev.state==='failed'&&SEARCH_FILTER_MISSES.has(prev.code)&&prev.keyword!==keyword;
  }
  transition(id,action) {
    return this.tx(()=>{
      const r=this.request(id);
      if(action==='cancel' && !TERMINAL.has(r.state))this.state(id,'cancelling');
      else if(action==='pause' && !TERMINAL.has(r.state) && r.state!=='cancelling')this.state(id,'pausing');
      else if(action==='resume' && r.state==='paused')this.state(id,'queued');
      else if(action==='retry' && ['partial','failed'].includes(r.state)){
        this.db.prepare("DELETE FROM unit_device_exclusions WHERE unit_id IN (SELECT id FROM units WHERE request_id=? AND state='failed')").run(id);
        this.db.prepare("UPDATE units SET state='queued',started=NULL WHERE request_id=? AND state='failed'").run(id);
        this.state(id,'queued');
      } else if(!['pause','resume','cancel','retry'].includes(action))throw problem('INVALID_ACTION');
      this.settle(id);return this.request(id);
    });
  }
  requestDecision(claim) {
    return this.tx(()=>{
      this.active(claim);
      const unit=this.db.prepare('SELECT checkpoint FROM units WHERE id=?').get(claim.unit_id);
      if(unit.checkpoint===null)throw problem('CHECKPOINT_REQUIRED',409);
      const checkpoint=parse(unit.checkpoint),spec=checkpoint?.decision||{},phase=spec.phase||'page',subject=spec.subject_id||null;
      if(!['page','detail_start','detail_ready','profile_note'].includes(phase)||(phase!=='page'&&!identifier(subject)))throw problem('INVALID_DECISION_PHASE');
      const hash=digest(checkpoint);
      let d=this.db.prepare('SELECT * FROM decisions WHERE unit_id=? AND checkpoint_hash=?').get(claim.unit_id,hash);
      if(!d){
        const id=randomUUID(),deadline=this.now()+(claim.payload.continuation?.timeout_seconds||300)*1000;
        this.db.prepare('INSERT INTO decisions(id,unit_id,checkpoint_hash,created,deadline,phase,subject_id) VALUES (?,?,?,?,?,?,?)').run(id,claim.unit_id,hash,this.now(),deadline,phase,subject);
        d=this.db.prepare('SELECT * FROM decisions WHERE id=?').get(id);
        this.event(claim.request_id,'business.decision_required',{decision_id:id,unit_id:claim.unit_id,checkpoint_hash:hash,deadline,phase,subject_id:subject});
      }
      if(!d.action)this.db.prepare("UPDATE units SET state='waiting_decision' WHERE id=?").run(claim.unit_id);
      return d;
    });
  }
  decision(id){const d=this.db.prepare('SELECT * FROM decisions WHERE id=?').get(id);if(!d)throw problem('DECISION_NOT_FOUND',404);return {...d,capture_share:d.capture_share===null?null:!!d.capture_share};}
  decide(requestId,id,action,captureShare=null){
    if(!['continue','stop'].includes(action))throw problem('INVALID_DECISION');
    return this.tx(()=>{
      const r=this.request(requestId),d=this.decision(id);
      if(!r.units.some(u=>u.id===d.unit_id))throw problem('DECISION_NOT_FOUND',404);
      if(d.phase==='detail_ready'){if(typeof captureShare!=='boolean'||(action==='stop'&&captureShare))throw problem('INVALID_SHARE_DECISION');}
      else if(captureShare!==null)throw problem('SHARE_DECISION_NOT_APPLICABLE');
      if(d.action){if(d.action!==action||d.capture_share!==captureShare)throw problem('DECISION_CONFLICT',409);return d;}
      if(TERMINAL.has(r.state)||d.deadline<=this.now())throw problem('DECISION_EXPIRED',409);
      const unit=r.units.find(u=>u.id===d.unit_id);
      if(d.checkpoint_hash!==digest(unit.checkpoint))throw problem('DECISION_STALE',409);
      if(unit.state!=='waiting_decision'&&!(r.state==='paused'&&unit.state==='queued'))throw problem('DECISION_NOT_WAITING',409);
      this.db.prepare('UPDATE decisions SET action=?,capture_share=? WHERE id=?').run(action,captureShare===null?null:Number(captureShare),id);
      this.db.prepare("UPDATE units SET state='running' WHERE id=? AND state='waiting_decision'").run(d.unit_id);
      this.event(requestId,'business.decision',{decision_id:id,action,capture_share:captureShare,phase:d.phase,subject_id:d.subject_id});return this.decision(id);
    });
  }
  // Worker must stop device inputs BEFORE acknowledging a pause/cancellation.
  stopped(claim) {
    return this.tx(()=>{
      this.active(claim);
      const r=this.request(claim.request_id);
      if(!['pausing','cancelling'].includes(r.state))throw problem('STOP_NOT_REQUESTED',409);
      this.db.prepare("UPDATE units SET state='queued' WHERE id=?").run(claim.unit_id);
      this.finish(claim,'stopped');this.settle(claim.request_id);
    });
  }
  // Called only after adapter input writers have drained.
  yield(claim) {
    return this.tx(()=>{this.active(claim);this.db.prepare("UPDATE units SET state='queued' WHERE id=?").run(claim.unit_id);
      this.finish(claim,'stopped');this.event(claim.request_id,'unit.yielded',{unit_id:claim.unit_id});this.settle(claim.request_id);});
  }
  quarantine(deviceId,reason='WORKER_STOP_TIMEOUT') {
    if(!identifier(reason))throw problem('INVALID_ERROR');
    return this.tx(()=>{const device=this.db.prepare('SELECT generation FROM devices WHERE id=?').get(deviceId);if(!device)throw problem('DEVICE_NOT_FOUND',404);
      this.db.prepare('UPDATE devices SET quarantined=1 WHERE id=?').run(deviceId);
      this.event(null,'device.quarantined',{device_id:deviceId,reason,generation:device.generation});});
  }
  expireInside() {
    for(const l of this.db.prepare('SELECT * FROM leases WHERE expires<=?').all(this.now())) {
      this.db.prepare('UPDATE devices SET quarantined=1 WHERE id=?').run(l.device_id);
      this.db.prepare('DELETE FROM leases WHERE device_id=?').run(l.device_id);
      this.db.prepare('DELETE FROM lease_activity WHERE token=?').run(l.token);
      this.event(null,'lease.expired',{device_id:l.device_id,owner:l.owner,generation:l.generation});
      if(l.attempt_id){
        const a=this.db.prepare('SELECT * FROM attempts WHERE id=?').get(l.attempt_id);
        this.db.prepare("UPDATE attempts SET state='expired',finished=? WHERE id=?").run(this.now(),a.id);
        this.db.prepare("UPDATE units SET state='queued',error=? WHERE id=?").run(canonical({code:'LEASE_EXPIRED'}),a.unit_id);
        this.event(l.owner,'lease.expired',{device_id:l.device_id,attempt_id:a.id});this.settle(l.owner);
      }
    }
  }
  expire(){return this.tx(()=>this.expireInside());}
  // Only the device-scoped incident that actually set this phone unavailable qualifies.
  profileFailureForRepair(id){
    const row=this.db.prepare(`WITH incident AS (
      SELECT seq,type,request_id,json_extract(payload,'$.unit_id') unit_id,json_extract(payload,'$.code') code FROM events
      WHERE type IN ('unit.failed','device.quarantined','device.recovered','lease.expired') AND json_extract(payload,'$.device_id')=?
      ORDER BY seq DESC LIMIT 1
    ) SELECT i.seq,i.unit_id,i.code,a.error,a.state,a.finished,d.kind,json_extract(r.payload,'$.platform') platform,json_extract(r.payload,'$.operation') operation,u.checkpoint
      FROM incident i JOIN requests r ON r.id=i.request_id JOIN units u ON u.id=i.unit_id AND u.request_id=r.id
      JOIN attempts a ON a.unit_id=u.id JOIN devices d ON d.id=a.device_id
      WHERE i.type='unit.failed' AND d.id=? AND d.health='unavailable' AND d.quarantined=0 AND NOT EXISTS (SELECT 1 FROM json_each(d.faults))
      AND NOT EXISTS (SELECT 1 FROM attempts WHERE device_id=d.id AND finished IS NULL)
      ORDER BY a.rowid DESC LIMIT 1`).get(id,id);
    const error=parse(row?.error);
    // A capture timeout after this unit committed pages is a later page that
    // never loaded, not the phone (one before the consumer named it so).
    const laterPage=error?.code==='CAPTURE_TIMEOUT'&&error.scope==='device'&&row?.checkpoint!=null&&row.platform==='xiaohongshu'&&row.kind==='android';
    if(row?.state!=='failed' || row.finished===null || row.code!==error?.code || !(repairableUiMiss(error,row.platform,row.kind)||laterPage))return null;
    return {seq:row.seq,unit_id:row.unit_id,code:row.code,ended:APP_ENDED_CODES.has(uiCode(error))};
  }
  // How often the App ended under this phone's work since `since`.
  appEnds(id,since){return appEnds(this.db,id,since);}
  restoreProfileFailure(lease,seq){
    return this.tx(()=>{
      this.assertLease(lease,{owner:'local:connection-repair',externalOnly:true});
      this.assertNoCommand(lease.device_id);
      const failure=this.profileFailureForRepair(lease.device_id);
      if(!failure || failure.seq!==seq)return false;
      // An ended App says nothing about the item: the repaired phone may try
      // it once more (12-05: the repair barred the only free phone from the
      // search it had just lost to APP_MAIN_PROCESS_MISMATCH). A second such
      // failure there bars it, so failure and repair cannot loop.
      const tries=this.db.prepare("SELECT count(*) n FROM attempts WHERE unit_id=? AND device_id=? AND state='failed' AND json_extract(error,'$.code')=?")
        .get(failure.unit_id,lease.device_id,failure.code).n;
      if(!(failure.ended&&tries<2))this.db.prepare(`INSERT OR IGNORE INTO unit_device_exclusions(unit_id,device_id)
        SELECT id,? FROM units WHERE id=? AND state IN ('queued','running','waiting_decision') AND started IS NOT NULL`).run(lease.device_id,failure.unit_id);
      this.db.prepare("UPDATE devices SET health='ready' WHERE id=?").run(lease.device_id);
      this.event(null,'device.recovered',{device_id:lease.device_id,reason:failure.code,failure_seq:seq});
      return true;
    });
  }
  // Only the local supervisor may call after confirming old process death / device isolation.
  recoverDevice(id,{stopped=false,platform=null}={}) {
    if(!stopped)throw problem('WORKER_STOP_REQUIRED',409);
    return this.tx(()=>{
      const d=this.db.prepare('SELECT * FROM devices WHERE id=?').get(id);
      if(!d)throw problem('DEVICE_NOT_FOUND',404);
      if(this.db.prepare('SELECT 1 FROM leases WHERE device_id=?').get(id))throw problem('DEVICE_BUSY',409);
      this.assertNoCommand(id);
      const faults=parse(d.faults);if(platform)delete faults[platform];
      this.db.prepare("UPDATE devices SET quarantined=0,health='ready',faults=? WHERE id=?").run(canonical(faults),id);
      const at=this.now();
      if(platform)this.db.prepare("UPDATE accounts SET auth_state='valid',last_verified_at=?,updated_at=? WHERE device_id=? AND platform=? AND auth_state IN ('expired','verification_required','restricted','unknown')").run(at,at,id,platform);
      else if(!Object.keys(faults).length)this.db.prepare("UPDATE accounts SET auth_state='valid',last_verified_at=?,updated_at=? WHERE device_id=? AND auth_state IN ('expired','verification_required','restricted')").run(at,at,id);
      this.event(null,'device.recovered',{device_id:id,platform});
    });
  }
  // The requests that asked for one target, newest first: a client finds what was already read.
  requestsFor({operation,platform,target,scope,limit=5}){
    if(!OPERATIONS.includes(operation)||!PLATFORMS.includes(platform)||!identifier(target))throw problem('INVALID_REQUEST');
    return {requests:this.db.prepare(`SELECT DISTINCT q.id,q.state,q.created FROM requests q JOIN units u ON u.request_id=q.id WHERE q.scope=? AND json_extract(q.payload,'$.operation')=? AND json_extract(q.payload,'$.platform')=?
      AND coalesce(json_extract(u.target,'$.user_id'),json_extract(u.target,'$.post_id'),json_extract(u.target,'$.keyword'),json_extract(u.target,'$.place_id'),json_extract(u.target,'$.url'))=? ORDER BY q.created DESC LIMIT ?`)
      .all(scope,operation,platform,target,Math.max(1,Math.min(50,Number(limit)||5)))};
  }
  results(id,after=0,limit=100){this.request(id);return this.db.prepare('SELECT seq,item_key,payload,attempt_id,unit_id FROM results WHERE request_id=? AND seq>? ORDER BY seq LIMIT ?').all(id,after,limit).map(r=>({...r,payload:parse(r.payload)}));}
  events(id,after=0,limit=100){return this.db.prepare('SELECT seq,type,payload,created FROM events WHERE request_id IS ? AND seq>? ORDER BY seq LIMIT ?').all(id,after,limit).map(e=>({...e,payload:parse(e.payload)}));}
  markAccountValid(deviceId,platform='xiaohongshu',at=this.now()) {
    if(!deviceId||!PLATFORMS.includes(platform))return;
    this.db.prepare("UPDATE accounts SET auth_state='valid',last_verified_at=?,updated_at=? WHERE device_id=? AND platform=?").run(at,at,deviceId,platform);
  }
  accounts({platform=null,deviceId=null}={}) {
    const clauses=[],params=[];
    if(platform){if(!PLATFORMS.includes(platform))throw problem('INVALID_PLATFORM',400);clauses.push('platform=?');params.push(platform);}
    if(deviceId){clauses.push('device_id=?');params.push(deviceId);}
    const where=clauses.length?' WHERE '+clauses.join(' AND '):'';
    return this.db.prepare(`SELECT * FROM accounts${where} ORDER BY platform,id`).all(...params)
      .map(({metadata_json,...a})=>({...a,metadata:parse(metadata_json)||{}}));
  }
  account(id) {
    if(!identifier(id))throw problem('INVALID_ACCOUNT_ID',400);
    const row=this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id);
    if(!row)throw problem('ACCOUNT_NOT_FOUND',404);
    const {metadata_json,...rest}=row;
    return {...rest,metadata:parse(metadata_json)||{}};
  }
  createAccount(input) {
    if(!input||typeof input!=='object'||Array.isArray(input))throw problem('INVALID_ACCOUNT',400);
    const allowed=new Set(['id','platform','handle','device_id','auth_state','proxy_url','last_verified_at','metadata']);
    if(Object.keys(input).some(k=>!allowed.has(k)))throw problem('INVALID_ACCOUNT',400);
    const id=input.id||`account:${input.platform||'unknown'}:${randomUUID().slice(0,8)}`;
    if(!identifier(id)||!PLATFORMS.includes(input.platform))throw problem('INVALID_ACCOUNT',400);
    const authState=input.auth_state??'unknown';
    if(!ACCOUNT_AUTH_STATES.has(authState))throw problem('INVALID_AUTH_STATE',400);
    if(input.handle!=null&&(typeof input.handle!=='string'||input.handle.length>256))throw problem('INVALID_ACCOUNT',400);
    if(input.proxy_url!=null&&(typeof input.proxy_url!=='string'||input.proxy_url.length>1024))throw problem('INVALID_ACCOUNT',400);
    if(input.last_verified_at!=null&&!Number.isSafeInteger(input.last_verified_at))throw problem('INVALID_ACCOUNT',400);
    const metadata=input.metadata??{};
    if(!metadata||typeof metadata!=='object'||Array.isArray(metadata))throw problem('INVALID_ACCOUNT',400);
    return this.tx(()=>{
      if(this.db.prepare('SELECT 1 FROM accounts WHERE id=?').get(id))throw problem('ACCOUNT_ALREADY_EXISTS',409);
      if(input.device_id!=null&&!this.db.prepare('SELECT 1 FROM devices WHERE id=?').get(input.device_id))throw problem('DEVICE_NOT_FOUND',404);
      const at=this.now();
      this.db.prepare(`INSERT INTO accounts(id,platform,handle,device_id,auth_state,proxy_url,last_verified_at,metadata_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id,input.platform,input.handle??null,input.device_id??null,authState,input.proxy_url??null,input.last_verified_at??null,canonical(metadata),at,at);
      this.event(null,'account.created',{account_id:id,platform:input.platform,device_id:input.device_id??null});
      return this.account(id);
    });
  }
  updateAccount(id,patch) {
    if(!patch||typeof patch!=='object'||Array.isArray(patch))throw problem('INVALID_ACCOUNT',400);
    const allowed=new Set(['handle','device_id','auth_state','proxy_url','last_verified_at','metadata']);
    if(!Object.keys(patch).length||Object.keys(patch).some(k=>!allowed.has(k)))throw problem('INVALID_ACCOUNT',400);
    return this.tx(()=>{
      const cur=this.account(id);
      if(patch.auth_state!==undefined&&!ACCOUNT_AUTH_STATES.has(patch.auth_state))throw problem('INVALID_AUTH_STATE',400);
      if(patch.handle!==undefined&&patch.handle!==null&&(typeof patch.handle!=='string'||patch.handle.length>256))throw problem('INVALID_ACCOUNT',400);
      if(patch.proxy_url!==undefined&&patch.proxy_url!==null&&(typeof patch.proxy_url!=='string'||patch.proxy_url.length>1024))throw problem('INVALID_ACCOUNT',400);
      if(patch.last_verified_at!==undefined&&patch.last_verified_at!==null&&!Number.isSafeInteger(patch.last_verified_at))throw problem('INVALID_ACCOUNT',400);
      if(patch.metadata!==undefined&&(!patch.metadata||typeof patch.metadata!=='object'||Array.isArray(patch.metadata)))throw problem('INVALID_ACCOUNT',400);
      if(patch.device_id!==undefined&&patch.device_id!==null&&!this.db.prepare('SELECT 1 FROM devices WHERE id=?').get(patch.device_id))throw problem('DEVICE_NOT_FOUND',404);
      const next={
        handle:patch.handle!==undefined?patch.handle:cur.handle,
        device_id:patch.device_id!==undefined?patch.device_id:cur.device_id,
        auth_state:patch.auth_state!==undefined?patch.auth_state:cur.auth_state,
        proxy_url:patch.proxy_url!==undefined?patch.proxy_url:cur.proxy_url,
        last_verified_at:patch.last_verified_at!==undefined?patch.last_verified_at:cur.last_verified_at,
        metadata:patch.metadata!==undefined?patch.metadata:cur.metadata,
      };
      const at=this.now();
      this.db.prepare(`UPDATE accounts SET handle=?,device_id=?,auth_state=?,proxy_url=?,last_verified_at=?,metadata_json=?,updated_at=? WHERE id=?`)
        .run(next.handle,next.device_id,next.auth_state,next.proxy_url,next.last_verified_at,canonical(next.metadata),at,id);
      this.event(null,'account.updated',{account_id:id,fields:Object.keys(patch).sort()});
      return this.account(id);
    });
  }
  capacity({scope='pipeline'}={}) {
    const reqRows=this.db.prepare(`SELECT json_extract(payload,'$.platform') platform, state, coalesce(json_extract(payload,'$.priority'),'normal') priority, count(*) count
      FROM requests WHERE scope=? AND state NOT IN ('succeeded','partial','failed','cancelled') GROUP BY 1,2,3`).all(scope);
    const by_platform={},by_state={},by_priority={};let total_pending=0,total_running=0;
    for(const r of reqRows){
      const p=r.platform||'unknown';
      by_platform[p]=by_platform[p]||{queued:0,waiting_resources:0,running:0,pausing:0,cancelling:0,paused:0,total:0};
      by_platform[p][r.state]=(by_platform[p][r.state]||0)+r.count;
      by_platform[p].total+=r.count;
      by_state[r.state]=(by_state[r.state]||0)+r.count;
      by_priority[r.priority]=(by_priority[r.priority]||0)+r.count;
      if(['queued','waiting_resources'].includes(r.state))total_pending+=r.count;
      if(['running','pausing','cancelling'].includes(r.state))total_running+=r.count;
    }
    const activeUnits=this.db.prepare(`SELECT coalesce(json_extract(r.payload,'$.priority'),'normal') priority, count(*) count
      FROM units u JOIN requests r ON r.id=u.request_id WHERE r.scope=? AND u.state NOT IN ('succeeded','failed','cancelled') GROUP BY 1`).all(scope);
    const units_by_priority=Object.fromEntries(activeUnits.map(r=>[r.priority,r.count]));
    const leases=this.db.prepare('SELECT device_id,owner,generation,expires,attempt_id FROM leases ORDER BY device_id').all();
    const devices=this.devices();
    const deviceSummary={total:devices.length,ready:0,unavailable:0,quarantined:0,disconnected:0,busy:leases.length,by_kind:{},by_platform:{}};
    for(const d of devices){
      if(d.quarantined)deviceSummary.quarantined++;
      else if(d.health==='ready')deviceSummary.ready++;
      else if(d.health==='disconnected')deviceSummary.disconnected++;
      else deviceSummary.unavailable++;
      deviceSummary.by_kind[d.kind]=deviceSummary.by_kind[d.kind]||{total:0,ready:0,quarantined:0,busy:0};
      deviceSummary.by_kind[d.kind].total++;
      if(d.quarantined)deviceSummary.by_kind[d.kind].quarantined++;
      else if(d.health==='ready')deviceSummary.by_kind[d.kind].ready++;
      if(d.owner)deviceSummary.by_kind[d.kind].busy++;
      const plats=new Set((d.capabilities||[]).map(c=>c.platform));
      for(const p of plats){
        deviceSummary.by_platform[p]=deviceSummary.by_platform[p]||{total:0,ready:0,quarantined:0,faulted:0,busy:0};
        deviceSummary.by_platform[p].total++;
        if(d.quarantined)deviceSummary.by_platform[p].quarantined++;
        else if(d.faults?.[p])deviceSummary.by_platform[p].faulted++;
        else if(d.health==='ready')deviceSummary.by_platform[p].ready++;
        if(d.owner)deviceSummary.by_platform[p].busy++;
      }
    }
    return {scope,now:this.now(),queue:{total_pending,total_running,by_state,by_platform,by_priority,units_by_priority},leases:{active:leases.length,items:leases},devices:deviceSummary};
  }
  // A fault is the platform's own signal (login, verification, restriction): only
  // a person who looked clears one, as on the other two routes. Without a fault
  // the device comes back as before.
  guardedRecover(id,{platform=null,clearFaults=true,unquarantine=true,confirmed=false,by='operator',reason='manual_recover'}={}) {
    if(!identifier(id))throw problem('INVALID_DEVICE_ID',400);
    if(platform!==null&&!PLATFORMS.includes(platform))throw problem('INVALID_PLATFORM',400);
    return this.tx(()=>{
      this.expireInside();
      const d=this.db.prepare('SELECT * FROM devices WHERE id=?').get(id);
      if(!d)throw problem('DEVICE_NOT_FOUND',404);
      if(this.db.prepare('SELECT 1 FROM leases WHERE device_id=?').get(id))throw problem('DEVICE_BUSY',409);
      this.assertNoCommand(id);
      const prevFaults=parse(d.faults)||{},nextFaults={...prevFaults},cleared=[];
      if(platform){if(Object.hasOwn(nextFaults,platform)){cleared.push(platform);delete nextFaults[platform];}}
      else if(clearFaults){cleared.push(...Object.keys(nextFaults));for(const k of Object.keys(nextFaults))delete nextFaults[k];}
      if(cleared.length&&confirmed!==true)throw problem('HUMAN_CONFIRMATION_REQUIRED',409);
      const nextQuarantined=unquarantine?0:d.quarantined;
      this.db.prepare("UPDATE devices SET health='ready',quarantined=?,faults=? WHERE id=?").run(nextQuarantined,canonical(nextFaults),id);
      const at=this.now();
      if(cleared.length){
        for(const p of cleared)this.db.prepare("UPDATE accounts SET auth_state='valid',last_verified_at=?,updated_at=? WHERE device_id=? AND platform=? AND auth_state IN ('expired','verification_required','restricted','unknown')").run(at,at,id,p);
      }else if(confirmed===true&&clearFaults){
        if(platform)this.db.prepare("UPDATE accounts SET auth_state='valid',last_verified_at=?,updated_at=? WHERE device_id=? AND platform=? AND auth_state IN ('expired','verification_required','restricted')").run(at,at,id,platform);
        else this.db.prepare("UPDATE accounts SET auth_state='valid',last_verified_at=?,updated_at=? WHERE device_id=? AND auth_state IN ('expired','verification_required','restricted')").run(at,at,id);
      }
      this.event(null,'device.recovered',{device_id:id,platform,by:String(by||'operator').slice(0,80),reason:String(reason||'manual_recover').slice(0,120),
        previous_health:d.health,previous_quarantined:!!d.quarantined,cleared_faults:cleared,...(cleared.length?{confirmation:'operator'}:{})});
      return {recovered:true,device:this.devices().find(x=>x.id===id)};
    });
  }
  clearPlatformFault(id,{platform=null,clearAll=false,clearQuarantine=false,setReady=false,reason='manual_recover',confirmation='operator',by='api'}={}) {
    if(!identifier(id))throw problem('INVALID_DEVICE_ID',400);
    if(platform!==null&&!PLATFORMS.includes(platform))throw problem('INVALID_PLATFORM',400);
    return this.tx(()=>{
      const d=this.db.prepare('SELECT * FROM devices WHERE id=?').get(id);
      if(!d)throw problem('DEVICE_NOT_FOUND',404);
      const prevFaults=parse(d.faults)||{},nextFaults={...prevFaults},cleared=[];
      if(platform){if(Object.hasOwn(nextFaults,platform)){cleared.push(platform);delete nextFaults[platform];}}
      else if(clearAll){cleared.push(...Object.keys(nextFaults));for(const k of Object.keys(nextFaults))delete nextFaults[k];}
      const nextQuarantined=clearQuarantine?0:d.quarantined;
      const nextHealth=setReady?'ready':d.health;
      this.db.prepare('UPDATE devices SET health=?,quarantined=?,faults=? WHERE id=?').run(nextHealth,nextQuarantined,canonical(nextFaults),id);
      const at=this.now();
      if(cleared.length){
        for(const p of cleared)this.db.prepare("UPDATE accounts SET auth_state='valid',last_verified_at=?,updated_at=? WHERE device_id=? AND platform=? AND auth_state IN ('expired','verification_required','restricted','unknown')").run(at,at,id,p);
      }else if(platform){
        this.db.prepare("UPDATE accounts SET auth_state='valid',last_verified_at=?,updated_at=? WHERE device_id=? AND platform=? AND auth_state IN ('expired','verification_required','restricted')").run(at,at,id,platform);
      }else if(clearAll){
        this.db.prepare("UPDATE accounts SET auth_state='valid',last_verified_at=?,updated_at=? WHERE device_id=? AND auth_state IN ('expired','verification_required','restricted')").run(at,at,id);
      }
      this.event(null,'device.recovered',{device_id:id,platform:platform||(cleared.length===1?cleared[0]:null),by:String(by||'api').slice(0,80),reason:String(reason||'manual_recover').slice(0,120),cleared_faults:cleared,...(confirmation?{confirmation}:{})});
      return {cleared,device:this.devices().find(x=>x.id===id)};
    });
  }
  lastRecoveredSeq(deviceId) {
    return this.db.prepare("SELECT coalesce(max(seq),0) seq FROM events WHERE json_extract(payload,'$.device_id')=? AND (type='device.recovered' OR (type='device.connection_verified' AND json_extract(payload,'$.healthy')=1))").get(deviceId)?.seq||0;
  }
  devicePacingSummary(deviceId) {
    try{
      if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='device_pacing'").get())return null;
      const row=this.db.prepare('SELECT brake_until,last_brake_at,stopped_day,reason FROM device_pacing WHERE device_id=?').get(deviceId);
      if(!row)return null;
      const now=this.now(),DAY=86400000,OFFSET=8*3600000;
      const day=Math.floor((now+OFFSET)/DAY)*DAY-OFFSET;
      const braked=row.stopped_day===day||now<(row.brake_until||0);
      return {state:braked?'brake':'ready',reason:braked?(row.reason||null):null,brake_until:row.brake_until>0?row.brake_until:null,last_brake_at:row.last_brake_at??null,tier:null};
    }catch{return null;}
  }
  lastIncident(deviceId,{open=true}={}) {
    if(!open)return null;
    const afterSeq=this.lastRecoveredSeq(deviceId);
    const inc=this.db.prepare(`SELECT seq,created,payload FROM events
      WHERE type='device.incident' AND json_extract(payload,'$.device_id')=? AND seq>?
        AND coalesce(json_extract(payload,'$.kind'),'') NOT IN ('dialog_dismissed','ui_dump_retry','comment_composer_closed')
      ORDER BY seq DESC LIMIT 1`).get(deviceId,afterSeq);
    const fail=this.db.prepare(`SELECT seq,created,payload FROM events
      WHERE type IN ('unit.failed','device.login_required') AND json_extract(payload,'$.device_id')=? AND seq>?
      ORDER BY seq DESC LIMIT 1`).get(deviceId,afterSeq);
    if(!inc&&!fail)return null;
    const incP=inc?parse(inc.payload):null;
    const failP=fail?parse(fail.payload):null;
    const failDiag=failP?.diagnostics&&typeof failP.diagnostics==='object'?failP.diagnostics:null;
    const primary=inc&&(!fail||inc.seq>=fail.seq||(Array.isArray(incP?.ui_labels)&&incP.ui_labels.length))?inc:fail;
    const p=primary===inc?incP:failP;
    const diag=p?.diagnostics&&typeof p.diagnostics==='object'?p.diagnostics:null;
    const uiLabels=Array.isArray(incP?.ui_labels)&&incP.ui_labels.length?incP.ui_labels:(Array.isArray(failDiag?.ui_labels)?failDiag.ui_labels:(Array.isArray(diag?.ui_labels)?diag.ui_labels:[]));
    const uiPackages=Array.isArray(incP?.ui_packages)&&incP.ui_packages.length?incP.ui_packages:(Array.isArray(failDiag?.ui_packages)?failDiag.ui_packages:(Array.isArray(diag?.ui_packages)?diag.ui_packages:[]));
    const httpStatus=incP?.http_status??failDiag?.http_status??failP?.http_status??diag?.http_status??null;
    const bizCode=incP?.biz_code??failDiag?.biz_code??failP?.biz_code??diag?.biz_code??null;
    return {seq:primary.seq,at:primary.created,code:p?.code||failP?.code||null,http_status:Number.isInteger(httpStatus)?httpStatus:null,biz_code:bizCode!==undefined&&bizCode!==null?bizCode:null,ui_labels:uiLabels.slice(0,20),ui_packages:uiPackages.slice(0,5)};
  }
  lastProbe(deviceId,{open=false}={}) {
    const afterRec=this.lastRecoveredSeq(deviceId);
    let minSeq=afterRec;
    if(open){
      const faultSeq=this.db.prepare("SELECT coalesce(max(seq),0) seq FROM events WHERE json_extract(payload,'$.device_id')=? AND seq>? AND type IN ('unit.failed','device.quarantined','device.login_required')").get(deviceId,afterRec)?.seq||0;
      if(faultSeq>minSeq)minSeq=faultSeq;
    }
    const row=this.db.prepare("SELECT seq,created,payload FROM events WHERE type='device.post_control_probe' AND json_extract(payload,'$.device_id')=? AND seq>? ORDER BY seq DESC LIMIT 1").get(deviceId,minSeq);
    if(!row)return null;
    const p=parse(row.payload)||{};
    return {seq:row.seq,at:row.created,trigger:p.trigger||null,had_user_input:Boolean(p.had_user_input),screen_clear:p.screen_clear===undefined?null:p.screen_clear,auth_ok:p.auth_ok===undefined?null:p.auth_ok,action_taken:p.action_taken||null,note:p.note??null,ui_labels:Array.isArray(p.ui_labels)?p.ui_labels.slice(0,20):[]};
  }
  deviceDiagnostics(id,{windowMinutes=30,limit=30}={}) {
    const device=this.devices().find(d=>d.id===id);
    if(!device)throw problem('DEVICE_NOT_FOUND',404);
    const now=this.now(),since=now-windowMinutes*60000;
    const recentAttempts=this.db.prepare(`SELECT a.id,a.unit_id,u.request_id,a.state,a.started,a.finished,a.error,
      json_extract(r.payload,'$.platform') platform,json_extract(r.payload,'$.operation') operation
      FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id
      WHERE a.device_id=? ORDER BY a.started DESC LIMIT ?`).all(id,limit).map(a=>{
        const err=parse(a.error);
        return {id:a.id,unit_id:a.unit_id,request_id:a.request_id,platform:a.platform,operation:a.operation,state:a.state,
          started:a.started,finished:a.finished,duration_ms:a.finished!=null?a.finished-a.started:null,
          error_code:err?uiCode(err):null,error_scope:err?.scope||null,error:err};
      });
    const winAttempts=this.db.prepare(`SELECT state,error FROM attempts WHERE device_id=? AND started>=?`).all(id,since);
    const errorCounts={};let failed=0,succeeded=0;
    for(const a of winAttempts){
      if(a.state==='succeeded')succeeded++;
      else if(a.state==='failed'||a.state==='expired'){failed++;const err=parse(a.error);const code=err?uiCode(err):a.state.toUpperCase();errorCounts[code]=(errorCounts[code]||0)+1;}
    }
    const recentEvents=this.db.prepare(`SELECT seq,request_id,type,payload,created FROM events
      WHERE json_extract(payload,'$.device_id')=? ORDER BY seq DESC LIMIT ?`).all(id,limit)
      .map(e=>({seq:e.seq,request_id:e.request_id,type:e.type,payload:parse(e.payload),created:e.created}));
    const lease=this.db.prepare('SELECT device_id,owner,generation,expires,attempt_id FROM leases WHERE device_id=?').get(id)||null;
    const accounts=this.accounts({deviceId:id});
    return {now,device,lease,accounts,faults:device.faults,
      summary:{window_minutes:windowMinutes,total_attempts:winAttempts.length,succeeded_attempts:succeeded,failed_attempts:failed,error_counts:errorCounts},
      recent_attempts:recentAttempts,recent_events:recentEvents};
  }
  requestDiagnostics(id,scope) {
    const r=this.request(id,scope);
    const exclusions=this.db.prepare(`SELECT unit_id,device_id FROM unit_device_exclusions WHERE unit_id IN (SELECT id FROM units WHERE request_id=?)`).all(id);
    const exclByUnit=new Map();
    for(const e of exclusions){if(!exclByUnit.has(e.unit_id))exclByUnit.set(e.unit_id,[]);exclByUnit.get(e.unit_id).push(e.device_id);}
    const attempts=this.db.prepare(`SELECT a.id,a.unit_id,a.device_id,d.kind device_kind,a.state,a.started,a.finished,a.error
      FROM attempts a JOIN units u ON u.id=a.unit_id LEFT JOIN devices d ON d.id=a.device_id
      WHERE u.request_id=? ORDER BY a.started DESC LIMIT 100`).all(id).map(a=>{
        const err=parse(a.error);
        return {id:a.id,unit_id:a.unit_id,device_id:a.device_id,device_kind:a.device_kind||null,state:a.state,
          started:a.started,finished:a.finished,duration_ms:a.finished!=null?a.finished-a.started:null,
          error_code:err?uiCode(err):null,error_scope:err?.scope||null,error:err};
      });
    const errorCounts={};
    for(const a of attempts){if(a.error_code)errorCounts[a.error_code]=(errorCounts[a.error_code]||0)+1;}
    const compatibleDevices=this.devices().filter(d=>this.compatible(d,r.payload)).map(d=>({id:d.id,kind:d.kind,health:d.health,quarantined:!!d.quarantined,healthy:this.healthy(d,r.payload),fault:d.faults?.[r.payload.platform]||null}));
    const recommended_transports=[...new Set(compatibleDevices.filter(d=>d.healthy).map(d=>d.kind))];
    return {
      request:{id:r.id,state:r.state,reason:r.reason,platform:r.payload.platform,operation:r.payload.operation,priority:r.payload.priority||'normal',created:r.created,updated:r.updated,context:r.payload.context},
      units:r.units.map(u=>({...u,error_code:u.error?uiCode(u.error):null,error_scope:u.error?.scope||null,excluded_devices:exclByUnit.get(u.id)||[]})),
      attempts,
      error_summary:errorCounts,
      compatible_devices:compatibleDevices,
      recommended_transports,
    };
  }
}
// Also asked by the watcher, over its own read-only connection.
function appEnds(db,id,since){
  return db.prepare("SELECT error FROM attempts WHERE device_id=? AND state='failed' AND finished>=?").all(id,since)
    .filter(a=>APP_ENDED_CODES.has(uiCode(parse(a.error)))).length;
}

module.exports={Store,TERMINAL,REPAIRABLE_UI_CODES,APP_ENDED_CODES,uiCode,appEnds,webDevicePlatform,DEFAULT_EXTERNAL_LEASE_IDLE_MS,parseExternalIdleTimeoutMs};
