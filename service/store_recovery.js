'use strict';
// Part of the store: how a device goes out of service, and what brings it back.
const {canonical,problem,identifier,PLATFORMS} = require('./contract');
const {parse}=require('./store_schema');
const {APP_ENDED_CODES,NOT_THE_ITEM,WEB_LONE_FAILURES,uiCode,repairableUiMiss,appEnds}=require('./failure_codes');
const withRecovery=Base=>class StoreRecovery extends Base {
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
  quarantine(deviceId,reason='WORKER_STOP_TIMEOUT') {
    if(!identifier(reason))throw problem('INVALID_ERROR');
    return this.tx(()=>{const device=this.db.prepare('SELECT generation FROM devices WHERE id=?').get(deviceId);if(!device)throw problem('DEVICE_NOT_FOUND',404);
      this.db.prepare('UPDATE devices SET quarantined=1 WHERE id=?').run(deviceId);
      this.event(null,'device.quarantined',{device_id:deviceId,reason,generation:device.generation});});
  }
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
    return {seq:row.seq,unit_id:row.unit_id,code:row.code,ended:APP_ENDED_CODES.has(uiCode(error)),again:NOT_THE_ITEM.has(uiCode(error))};
  }
  // How often the App ended under this phone's work since `since`.
  appEnds(id,since){return appEnds(this.db,id,since);}
  restoreProfileFailure(lease,seq){
    return this.tx(()=>{
      this.assertLease(lease,{owner:'local:connection-repair',externalOnly:true});
      this.assertNoCommand(lease.device_id);
      const failure=this.profileFailureForRepair(lease.device_id);
      if(!failure || failure.seq!==seq)return false;
      // An App that ended or an observer that did not attach says nothing about
      // the item: the repaired phone may try it once more (12-05: the repair
      // barred the only free phone from the search it had just lost to
      // APP_MAIN_PROCESS_MISMATCH). A second such failure there bars it, so
      // failure and repair cannot loop.
      const tries=this.db.prepare("SELECT count(*) n FROM attempts WHERE unit_id=? AND device_id=? AND state='failed' AND json_extract(error,'$.code')=?")
        .get(failure.unit_id,lease.device_id,failure.code).n;
      if(!(failure.again&&tries<2))this.db.prepare(`INSERT OR IGNORE INTO unit_device_exclusions(unit_id,device_id)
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
};

module.exports={withRecovery};
