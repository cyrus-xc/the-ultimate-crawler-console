'use strict';
// The queue: requests, their units, who gets the next one, results and decisions. The rest of the store is in the
// store_*.js files beside it.
const {randomUUID} = require('node:crypto');
const {normalize,digest,canonical,problem,parallelism,identifier,OPERATIONS,PLATFORMS,DEVICE_KINDS} = require('./contract');
const TERMINAL = new Set(['succeeded','partial','failed','cancelled']);
const {persistResult}=require('./result_evidence');
const {REPAIRABLE_UI_CODES,APP_ENDED_CODES,SEARCH_FILTER_MISSES,WEB_LONE_FAILURES,WEB_LONE_EXCLUDE_CODES,uiCode,profilePageMiss,appEnds}=require('./failure_codes');
const {authStateOf}=require('./auth_risk');
const {defaultPoisonFile,isTargetQuarantined}=require('./poison_targets');
const {StoreSchema,parse,webDevicePlatform,DEFAULT_EXTERNAL_LEASE_IDLE_MS,parseExternalIdleTimeoutMs}=require('./store_schema');
const {withLeases}=require('./store_leases'),{withRecovery}=require('./store_recovery'),{withAccounts}=require('./store_accounts'),{withDiagnostics}=require('./store_diagnostics');
class Store extends withDiagnostics(withAccounts(withRecovery(withLeases(StoreSchema)))) {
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
    // Devices in 24h post-Class-C cap take work last within their kind.
    const recovering=new Set();
    try{
      for(const d of devices)if(this.pacer?.inPostBrakeCap?.(d.id,now))recovering.add(d.id);
      if(!this.pacer){for(const r of this.db.prepare('SELECT * FROM device_pacing').all()){const hard=Math.max(r.last_hard_brake_at||0,r.last_brake_at||0),ref=r.brake_class==='B'?hard:Math.max(hard,r.brake_until||0);if(hard>0&&now-ref<86400000)recovering.add(r.device_id);}}
    }catch{}
    const boundedProfile=payload?.operation==='profile.posts'&&Number.isFinite(payload?.params?.max_items)&&payload.params.max_items>0&&!payload?.params?.native_request?.profile_walk;
    const explicitSingleKind=payload?.routing?.kinds?.length===1?payload.routing.kinds[0]:null;
    const detailHasToken=payload?.operation==='post.detail'&&this.hasXsecToken(payload);
    const preferWeb=explicitSingleKind?explicitSingleKind==='web'
      :(!payload?.params?.native_request?.representation&&(detailHasToken||(payload?.priority!=='campaign'&&(boundedProfile||(payload?.priority==='background'&&payload?.operation==='profile.posts')))));
    const kindRank=d=>preferWeb?(d.kind==='web'?0:1):(d.kind==='android'?0:1);
    return [...devices].sort((a,b)=>kindRank(a)-kindRank(b)||(recovering.has(a.id)?1:0)-(recovering.has(b.id)?1:0)||(used.get(a.id)||0)-(used.get(b.id)||0)||a.id.localeCompare(b.id));
  }
  hasXsecToken(p){
    if(!p)return false;
    const nr=p.params?.native_request;
    if(typeof nr?.xsec_token==='string'&&nr.xsec_token.trim())return true;
    return Array.isArray(p.targets)&&p.targets.some(t=>typeof t?.observed_url==='string'&&/[?&]xsec_token=[^&]+/.test(t.observed_url));
  }
  requiresWebOnly(p){
    const nr=p?.params?.native_request;
    return Boolean(nr?.capture_share===true||nr?.require_xsec_token===true||(nr?.representation&&nr.representation!=='ui_identity'));
  }
  // Directional post.detail fallback:
  //   web -> android: allowed when web is asleep/unavailable (Android deep-link needs no xsec_token)
  //   android -> web: allowed for Douyin, and for XHS ONLY when a valid xsec_token is present
  allowsPostDetailFallbackFor(d,p){
    if(p?.operation!=='post.detail'||!['xiaohongshu','douyin'].includes(p.platform)||p.routing?.device_ids?.length)return false;
    if(this.requiresWebOnly(p))return false;
    const reqKinds=p.routing?.kinds;
    if(!Array.isArray(reqKinds)||!reqKinds.length||!reqKinds.every(k=>k==='web'||k==='android'))return false;
    if(d.kind==='android'&&reqKinds.includes('web'))return true;
    if(d.kind==='web'&&reqKinds.includes('android'))return p.platform!=='xiaohongshu'||this.hasXsecToken(p);
    return false;
  }
  compatible(d,p,{allowPostDetailFallback=false}={}) {
    const kindOk=p.routing.kinds.includes(d.kind)||(allowPostDetailFallback&&this.allowsPostDetailFallbackFor(d,p));
    return (!p.params.native_request?.representation||d.kind===(p.params.native_request.representation==='ui_identity'?'android':'web')) && kindOk && (!p.routing.device_ids.length||p.routing.device_ids.includes(d.id)) &&
      d.capabilities.some(c=>c.platform===p.platform&&c.operation===p.operation && (p.params.native_request?.kind!=='location_page'||(c.native_kinds||[]).includes('location_page')) && (p.params.native_request?.representation==='ui_identity'?(c.representations||[]).includes('ui_identity'):(!c.representations||c.representations.includes(p.params.native_request?.representation))) &&
        (!p.params.sort || (Array.isArray(c.sorts)&&c.sorts.includes(p.params.sort))) &&
        (!p.params.filters || Object.keys(p.params.filters).every(k=>(c.filters||[]).includes(k))));
  }
  healthy(d,p) {const fault=d.faults[p.platform];const anonymous=p.platform==='xiaohongshu'&&d.kind==='web'&&(p.operation==='link.resolve'||['share_page','mobile_metadata','mobile_detail'].includes(p.params.native_request?.representation));return d.health==='ready'&&!d.quarantined&&(!fault||(anonymous&&fault==='LOGIN_REQUIRED'));}
  // Why work can wait for one of these devices although none takes it now, or null. A phone adb has lost
  // comes back by itself, and a hub loses all of them in the same second (11-20, 11-26, 12-15): every
  // waiting read failed at once then. The queue timeout still ends the wait.
  waitsFor(devices,p){
    return devices.some(d=>d.quarantined)?'DEVICE_QUARANTINED':devices.some(d=>d.health==='disconnected'&&!d.faults[p.platform])?'DEVICE_DISCONNECTED':null;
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
      const devices=this.devices();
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
        const candidates=devices.filter(d=>this.compatible(d,p,{allowPostDetailFallback:true}));
        const healthy=candidates.filter(d=>this.healthy(d,p));
        if(!healthy.length) {
          // No registered device yet is an initial configuration wait. Existing failed devices are terminal until explicit retry.
          if(!candidates.length){if(!running)this.state(r.id,'waiting_resources','NO_CAPABLE_DEVICE');continue;}
          if(running)continue;
          const waits=this.waitsFor(candidates,p);
          if(waits){this.state(r.id,'waiting_resources',waits);continue;}
          this.db.prepare("UPDATE units SET state='failed',error=? WHERE request_id=? AND state='queued'").run(canonical({code:'NO_AVAILABLE_DEVICE'}),r.id);this.settle(r.id);continue;
        }
        const free=this.preferredDevices(healthy.filter(d=>!d.owner && (deviceIds===null || deviceIds.includes(d.id)) && (!this.modes||this.modes.accepts(d.id,p)) && (!accepts||accepts(d.id,p))), p);
        let unit,device,waitingReason;
        const poisonFile=p.priority==='campaign'?null:defaultPoisonFile(this);
        const nowMs=this.now();
        for(const queued of units){
          const targetObj=parse(queued.target);
          const qFor=d=>poisonFile?isTargetQuarantined(poisonFile,p.platform,targetObj,nowMs,{op:p.operation,deviceKind:d.kind}):null;
          const excluded=parse(queued.excluded);
          const unquarantinedHealthy=healthy.filter(d=>!excluded.includes(d.id)&&!qFor(d));
          if(poisonFile&&healthy.some(d=>!excluded.includes(d.id))&&!unquarantinedHealthy.length){
            const qEntry=healthy.map(qFor).find(Boolean);
            this.db.prepare("UPDATE units SET state='failed',error=? WHERE id=?").run(canonical({code:'TARGET_QUARANTINED',scope:'item',until:qEntry?.expires_at??null}),queued.id);
            continue;
          }
          device=free.find(d=>!excluded.includes(d.id)&&!qFor(d));
          if(device){unit=queued;break;}
          const waits=unquarantinedHealthy.length?null:this.waitsFor(candidates.filter(d=>!excluded.includes(d.id)&&!qFor(d)),p);
          if(unquarantinedHealthy.length)waitingReason='DEVICES_BUSY';
          else if(waits)waitingReason??=waits;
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
      // Class B Douyin search.posts verification: first hit triggers 30-90m op-only cooldown
      // without writing a device-wide faults.douyin (so profile.posts & post.detail stay active).
      // Repeat within 12h escalates to a platform fault + Class C brake.
      if(error.scope==='platform'&&claim.payload?.platform==='douyin'&&claim.payload?.operation==='search.posts'
        &&String(claim.device_id).startsWith('web:douyin:')
        &&['VERIFICATION_REQUIRED','CRAWLER_VERIFICATION_REQUIRED'].includes(error.code)){
        const prior=this.db.prepare(`
          SELECT 1 FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id
          WHERE a.device_id=? AND a.id<>? AND a.state='failed' AND a.finished IS NOT NULL AND a.finished>=?
            AND json_extract(r.payload,'$.operation')='search.posts'
            AND json_extract(a.error,'$.code') IN ('VERIFICATION_REQUIRED','CRAWLER_VERIFICATION_REQUIRED')
          LIMIT 1
        `).get(claim.device_id,claim.attempt_id,this.now()-12*3600000);
        if(!prior)error={...error,scope:'operation'};
      }
      if(error.scope==='platform'){
        const d=this.db.prepare('SELECT faults FROM devices WHERE id=?').get(claim.device_id);
        this.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(canonical({...parse(d.faults),[claim.payload.platform]:error.code}),claim.device_id);
        const nextAuth=authStateOf(error.code);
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
  // The requests that asked for one target, newest first: a client finds what was already read. From the units (CROSS JOIN
  // keeps the order): the target tells few of them apart from the rest, the scope hardly any request.
  requestsFor({operation,platform,target,scope,limit=5}){
    if(!OPERATIONS.includes(operation)||!PLATFORMS.includes(platform)||!identifier(target))throw problem('INVALID_REQUEST');
    return {requests:this.db.prepare(`SELECT DISTINCT q.id,q.state,q.created FROM units u CROSS JOIN requests q ON q.id=u.request_id WHERE q.scope=? AND json_extract(q.payload,'$.operation')=? AND json_extract(q.payload,'$.platform')=?
      AND coalesce(json_extract(u.target,'$.user_id'),json_extract(u.target,'$.post_id'),json_extract(u.target,'$.keyword'),json_extract(u.target,'$.place_id'),json_extract(u.target,'$.url'))=? ORDER BY q.created DESC LIMIT ?`)
      .all(scope,operation,platform,target,Math.max(1,Math.min(50,Number(limit)||5)))};
  }
  results(id,after=0,limit=100){this.request(id);return this.db.prepare('SELECT seq,item_key,payload,attempt_id,unit_id FROM results WHERE request_id=? AND seq>? ORDER BY seq LIMIT ?').all(id,after,limit).map(r=>({...r,payload:parse(r.payload)}));}
  // The whole service in one stream, oldest first: what belongs to no request, and of a request only what failed in it and how it ended.
  globalEvents(after=0,{limit=100,types=null,scope=null}={}){
    const n=Math.trunc(Number(limit));
    return this.db.prepare(`SELECT seq,request_id,type,payload,created FROM events e WHERE seq>@after AND (@types IS NULL OR type IN (SELECT value FROM json_each(@types))) AND (request_id IS NULL
      OR (type='unit.failed' OR type GLOB 'device.*' OR type GLOB 'activity.*' OR type GLOB 'discovery.*' OR type='request.state' AND json_extract(payload,'$.state') IN (SELECT value FROM json_each(@ended)))
      AND (@scope IS NULL OR EXISTS(SELECT 1 FROM requests r WHERE r.id=e.request_id AND r.scope=@scope))) ORDER BY seq LIMIT @limit`)
      .all({after,scope,types:types?.length?JSON.stringify(types):null,ended:JSON.stringify([...TERMINAL]),limit:Number.isFinite(n)?Math.max(1,Math.min(500,n)):100}).map(e=>({...e,payload:parse(e.payload)}));
  }
  events(id,after=0,limit=100){return this.db.prepare('SELECT seq,type,payload,created FROM events WHERE request_id IS ? AND seq>? ORDER BY seq LIMIT ?').all(id,after,limit).map(e=>({...e,payload:parse(e.payload)}));}
}

module.exports={Store,TERMINAL,REPAIRABLE_UI_CODES,APP_ENDED_CODES,uiCode,appEnds,webDevicePlatform,DEFAULT_EXTERNAL_LEASE_IDLE_MS,parseExternalIdleTimeoutMs};
