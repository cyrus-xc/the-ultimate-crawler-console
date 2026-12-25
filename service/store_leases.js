'use strict';
// Part of the store: who holds a device, how long, and what happens when nobody renews it.
const {randomUUID} = require('node:crypto');
const {canonical,problem,identifier} = require('./contract');
const withLeases=Base=>class StoreLeases extends Base {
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
    this.thaw();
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
  // Nobody could renew a lease while this process stood still (a frozen host, a clock set forward), so
  // nobody lost one then. Without this one stall over 30 s isolates every device that was at work.
  thaw() {
    const at=Date.now(),late=at-this.awake;   // NaN unless a scheduler runs here
    if(!(late>=this.leaseMs/3))return;
    this.awake=at;this.db.prepare('UPDATE leases SET expires=expires+?').run(late);
    this.event(null,'service.stalled',{ms:late});
  }
  expireInside() {
    this.thaw();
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
};

module.exports={withLeases};
