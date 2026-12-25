'use strict';
// Part of the store: what people and other services ask about the queue and its devices. Nothing here writes.
const {problem} = require('./contract');
const {parse}=require('./store_schema');
const {uiCode}=require('./failure_codes');
const withDiagnostics=Base=>class StoreDiagnostics extends Base {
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
    // CROSS JOIN keeps this order: few units are open, but nearly every request has this scope.
    const activeUnits=this.db.prepare(`SELECT coalesce(json_extract(r.payload,'$.priority'),'normal') priority, count(*) count
      FROM units u CROSS JOIN requests r ON r.id=u.request_id WHERE r.scope=? AND u.state NOT IN ('succeeded','failed','cancelled') GROUP BY 1`).all(scope);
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
        AND coalesce(json_extract(payload,'$.kind'),'') NOT IN ('dialog_dismissed','ui_dump_retry','comment_composer_closed','crash_tail')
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
};

module.exports={withDiagnostics};
