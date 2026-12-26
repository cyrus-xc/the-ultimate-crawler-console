'use strict';
// The queue database: its tables, their migrations, and the one way to write to it.
const Database = require('better-sqlite3');
const {canonical,problem,PLATFORMS} = require('./contract');
const {RawEvidenceStore}=require('./raw_evidence');
const parse = value => value == null ? null : JSON.parse(value);
const SCHEMA_VERSION=7;
const DEFAULT_EXTERNAL_LEASE_IDLE_MS=15*60*1000;
function parseExternalIdleTimeoutMs(raw,fallback=DEFAULT_EXTERNAL_LEASE_IDLE_MS){
  if(raw===undefined||raw===null||raw==='')return fallback;
  const n=Number(raw);
  return Number.isFinite(n)&&n>0?Math.floor(n):fallback;
}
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
// Ports for new phones' clipboard helpers. 38617 and 38618 stay with the phones
// that have them; 38619 belongs to the older xhs_root project.
const CLIPBOARD_PORTS={from:38620,to:38639};
class StoreSchema {
  constructor(filename=':memory:', {now=Date.now,leaseMs=30000,externalIdleTimeoutMs,env=process.env,rawEvidence=new RawEvidenceStore()}={}) {
    require('./raw_migration').assertReadable(filename,rawEvidence);
    this.now=now; this.leaseMs=leaseMs;
    this.listeners=new Set();this.telling=null;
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
    this.db.exec("CREATE INDEX IF NOT EXISTS attempts_finished ON attempts(finished)");
    // What the scheduler, the results and event pages and the watcher ask for all the time. Without these each question read a
    // whole table, the scheduler's ten times a second (12-25: a quarter of a core for an idle queue).
    for(const [name,columns] of Object.entries({events_created:'events(created)',events_request:'events(request_id,seq)',requests_state:'requests(state)',units_request:'units(request_id)',
      results_request:'results(request_id)',attempts_unit:'attempts(unit_id)'}))this.db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${columns}`);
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
  close(){clearImmediate(this.telling);this.listeners.clear();this.db.close();}
  tx(fn){return this.db.transaction(fn).immediate();}
  event(id,type,payload={}) { this.db.prepare('INSERT INTO events(request_id,type,payload,created) VALUES (?,?,?,?)').run(id,type,canonical(payload),this.now());this.changed(); }
  // Something happened in this process: the scheduler looks for work and the event streams send. A transaction never lasts
  // longer than one turn of the event loop, so in the next one it is committed, and all its events are one call. Whoever
  // listens reads the database itself: a call that is lost, or one after a rollback, does no harm.
  onChange(fn){this.listeners.add(fn);return ()=>this.listeners.delete(fn);}
  changed(){
    if(this.telling||!this.listeners.size)return;
    this.telling=setImmediate(()=>{
      this.telling=null;
      for(const fn of [...this.listeners])try{fn();}catch(error){process.stderr.write(`[store] listener: ${error.code||error.message}\n`);}
    });
  }
  nextClipboardPort(){
    const used=new Set(this.db.prepare('SELECT clipboard_port port FROM devices WHERE clipboard_port IS NOT NULL').all().map(r=>r.port));
    for(let port=CLIPBOARD_PORTS.from;port<=CLIPBOARD_PORTS.to;port++)if(!used.has(port))return port;
    throw problem('CLIPBOARD_PORT_CAPACITY',409);
  }
}

module.exports={StoreSchema,parse,webDevicePlatform,DEFAULT_EXTERNAL_LEASE_IDLE_MS,parseExternalIdleTimeoutMs};
