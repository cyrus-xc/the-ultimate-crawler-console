'use strict';
const {resumePlan}=require('./resume');
// Adapters must resolve/reject only after their child processes and input writers
// have stopped. An unresolved adapter remains quarantined, never silently freed.
// The pacer's per-device filter for a request: probation, exclusions and per-op
// caps, and the day's campaign reserve that only campaign work may use.
function isAnonymousWebRequest(id,p){
  return p?.platform==='xiaohongshu'&&String(id).startsWith('web:')&&(p.operation==='link.resolve'||['share_page','mobile_metadata','mobile_detail'].includes(p.params?.native_request?.representation));
}
function pacedAccepts(pacer,{checkReady=false}={}){
  if(!pacer?.excludes)return null;
  const pinned=(id,p)=>p.routing?.device_ids?.length===1&&p.routing.device_ids[0]===id;
  return (id,p)=>{
    const priority=p.priority||'normal';
    const anonymous=isAnonymousWebRequest(id,p);
    if(checkReady&&pacer.ready&&!pacer.ready(id,undefined,{priority,platform:p.platform,anonymous}))return false;
    return !pacer.excludes(id,p.operation,undefined,{pinned:pinned(id,p),priority});
  };
}
class LocalWorker {
  constructor(store,adapters,{heartbeatMs=5000,stopTimeoutMs=10000,pacer=null}={}) {
    this.store=store;this.adapters=adapters;this.pacer=pacer;this.heartbeatMs=heartbeatMs;this.stopTimeoutMs=stopTimeoutMs;this.active=new Map();this.stoppers=new Map();this.closing=false;
  }
  dispatch() {
    if(this.closing)return 0;
    let count=0,claim;
    // A paced device receives no new item until its gap/break/sleep ends.
    const modes=this.store.modes;
    const deviceIds=[...this.adapters.keys()].filter(id=>(!this.pacer||this.pacer.ready(id,undefined,{priority:'campaign',checkFault:false}))&&(!modes||modes.takesQueue(id)));
    const accepts=pacedAccepts(this.pacer,{checkReady:true});
    while((claim=this.store.claim({deviceIds,accepts}))) {
      this.pacer?.started(claim.device_id,claim.payload.operation);
      const adapter=this.adapters.get(claim.device_id);
      if(!adapter){this.store.fail(claim,{code:'ADAPTER_UNAVAILABLE',scope:'device'});continue;}
      const attemptId=claim.attempt_id;
      const execution=this.execute(claim,adapter);this.active.set(attemptId,execution);
      execution.then(()=>this.active.delete(attemptId),error=>{this.active.delete(attemptId);this.lastError=error.code||'WORKER_FAILED';});count++;
    }
    return count;
  }
  async execute(claim,adapter) {
    const controller=new AbortController();let stopping=false,timeout,drained=false;let decisionPending=false,businessStopped=false;
    let timeoutReject;const stopDeadline=new Promise((_,reject)=>{timeoutReject=reject;});stopDeadline.catch(()=>{});
    const stop=(reason)=>{if(stopping)return;stopping=true;controller.abort(reason);
      timeout=setTimeout(()=>{
        if(drained)return;
        // Retain lease until expiry and mark unavailable immediately; supervisor
        // must confirm process death before this physical device can be reused.
        this.store.quarantine(claim.device_id);
        timeoutReject(Object.assign(Error('WORKER_STOP_TIMEOUT'),{code:'WORKER_STOP_TIMEOUT'}));
      },this.stopTimeoutMs);
    };
    this.stoppers.set(claim.attempt_id,stop);
    const guard=()=>{
      if(controller.signal.aborted)throw controller.signal.reason;
      this.store.active(claim);
      if(this.store.db.prepare('SELECT quarantined FROM devices WHERE id=?').get(claim.device_id)?.quarantined)throw Object.assign(Error('DEVICE_QUARANTINED'),{code:'DEVICE_QUARANTINED'});
      const r=this.store.request(claim.request_id);
      if(['pausing','cancelling'].includes(r.state)||this.closing){stop(Object.assign(new Error('STOP_REQUESTED'),{code:'STOP_REQUESTED'}));throw controller.signal.reason;}
      const unit=this.store.db.prepare('SELECT started FROM units WHERE id=?').get(claim.unit_id);
      if(this.store.now()-unit.started>=claim.payload.limits.execution_timeout_seconds*1000){stop(Object.assign(new Error('EXECUTION_DEADLINE'),{code:'EXECUTION_DEADLINE',scope:'item'}));throw controller.signal.reason;}
    };
    const interval=setInterval(()=>{
      if(stopping)return;
      try{guard();this.store.heartbeat(claim.lease);}catch(e){stop(e);}
    },this.heartbeatMs);
    try {
      const resume=resumePlan(claim,adapter.version);
      const context={claim,resume,signal:controller.signal,guard,
        // Check the fence immediately before EVERY input, not only before execute().
        input:async fn=>{guard();if(businessStopped)throw Object.assign(Error('BUSINESS_STOPPED'),{code:'BUSINESS_STOPPED',scope:'item'});if(decisionPending)throw Object.assign(Error('BUSINESS_DECISION_REQUIRED'),{code:'BUSINESS_DECISION_REQUIRED',scope:'item'});if(this.store.db.prepare('SELECT state FROM units WHERE id=?').get(claim.unit_id).state!=='running')throw Object.assign(Error('BUSINESS_DECISION_REQUIRED'),{code:'BUSINESS_DECISION_REQUIRED',scope:'item'});return await fn();},
        waitForDecision:async()=>{
          if(claim.payload.continuation?.mode!=='manual')return 'continue';
          guard();const d=this.store.requestDecision(claim);
          while(true){
            guard();const current=this.store.decision(d.id);if(current.action){decisionPending=false;businessStopped=current.action==='stop';return current.phase==='page'?current.action:{action:current.action,capture_share:current.capture_share,phase:current.phase,subject_id:current.subject_id};}
            if(current.deadline<=this.store.now())throw Object.assign(Error('BUSINESS_DECISION_TIMEOUT'),{code:'BUSINESS_DECISION_TIMEOUT',scope:'item'});
            await new Promise(resolve=>setTimeout(resolve,50));
          }
        },
        commit:page=>{guard();if(decisionPending||businessStopped)throw Object.assign(Error('BUSINESS_DECISION_REQUIRED'),{code:'BUSINESS_DECISION_REQUIRED',scope:'item'});this.store.commit(claim,{...page,done:false});decisionPending=claim.payload.continuation?.mode==='manual';}};
      // A process/device restart cannot bypass an unresolved local decision.
      if(claim.checkpoint&&claim.payload.continuation?.mode==='manual'){
        decisionPending=true;context.resumeDecision=await context.waitForDecision();
      }
      if(!businessStopped){
        const execution=Promise.resolve(adapter.execute(context));
        execution.then(()=>{drained=true;},()=>{drained=true;});
        await Promise.race([execution,stopDeadline]);
      }
      if(decisionPending)throw Object.assign(Error('BUSINESS_DECISION_REQUIRED'),{code:'BUSINESS_DECISION_REQUIRED',scope:'item'});
      drained=true;
      if(stopping)throw controller.signal.reason;
      guard();
      const checkpoint=this.store.request(claim.request_id).units.find(u=>u.id===claim.unit_id).checkpoint;
      this.store.commit(claim,{checkpoint,done:true});
    } catch(e) {
      if(e.code==='WORKER_STOP_TIMEOUT')return;
      if(e.code==='DEVICE_COMMAND_ACTIVE'){this.store.quarantine(claim.device_id,'DEVICE_COMMAND_ACTIVE');return;}
      drained=true;
      try {
        const r=this.store.request(claim.request_id);
        if(['pausing','cancelling'].includes(r.state))this.store.stopped(claim);
        else if(this.closing && e.code==='STOP_REQUESTED')this.store.yield(claim);
        else {const d=e.diagnostics&&typeof e.diagnostics==='object'?e.diagnostics:null;
          const cleanStr=(v,n=200)=>typeof v==='string'&&v.trim()?v.trim().replace(/(Bearer\s+|(?:xsec_token|token|password|secret|cookie|authorization)\s*[=:]\s*)[^\s&;,"']+/gi,'$1<redacted>').slice(0,n):null;
          const diag={};
          if(d){
            if(['configuration','attachment','capture','foreground','host','activity','navigation','session','read','parse','api','worker','proxy'].includes(d.stage))diag.stage=d.stage;
            if(/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(d.exception_type||''))diag.exception_type=d.exception_type;
            if(/^[A-Za-z0-9_.:-]{1,64}$/.test(d.raw_code||d.error_code||''))diag.raw_code=d.raw_code||d.error_code;
            const reason=cleanStr(d.reason||d.cause,240);if(reason)diag.reason=reason;
            const detail=cleanStr(d.detail||d.message||d.error,240);if(detail)diag.detail=detail;
            for(const k of ['elapsed_ms','browser_launches','browser_restarts','network_retries','deadline_ms','budget_ms','http_status']){
              if(typeof d[k]==='number'&&Number.isFinite(d[k]))diag[k]=Math.round(d[k]);
            }
            if(typeof d.biz_code==='number'&&Number.isFinite(d.biz_code))diag.biz_code=Math.round(d.biz_code);
            else if(typeof d.biz_code==='string'&&/^[A-Za-z0-9_.:-]{1,32}$/.test(d.biz_code.trim()))diag.biz_code=d.biz_code.trim();
            if(Array.isArray(d.ui_labels)){
              const labels=d.ui_labels.map(s=>cleanStr(s,80)).filter(Boolean).slice(0,20);
              if(labels.length)diag.ui_labels=labels;
            }
            if(Array.isArray(d.ui_packages)){
              const pkgs=d.ui_packages.map(s=>typeof s==='string'&&/^[A-Za-z0-9_.-]{1,80}$/.test(s.trim())?s.trim():null).filter(Boolean).slice(0,5);
              if(pkgs.length)diag.ui_packages=pkgs;
            }
            if(typeof d.page_url==='string'&&d.page_url.trim()){
              try{const u=new URL(d.page_url);diag.page_url_path=(u.origin+u.pathname).slice(0,180);}catch{const s=cleanStr(d.page_url.split('?')[0],180);if(s)diag.page_url_path=s;}
            }
          }
          if(!diag.detail&&typeof e.detail==='string'){const ed=cleanStr(e.detail,240);if(ed)diag.detail=ed;}
          this.store.fail(claim,{code:e.code||'ADAPTER_FAILED',scope:['item','device','platform'].includes(e.scope)?e.scope:'device',
            ...(Object.keys(diag).length?{diagnostics:diag}:{})});}
      }catch(lost){if(lost.code==='DEVICE_COMMAND_ACTIVE'){this.store.quarantine(claim.device_id,'DEVICE_COMMAND_ACTIVE');return;}if(!['LEASE_LOST','ATTEMPT_LOST'].includes(lost.code))throw lost;}
    } finally {clearInterval(interval);clearTimeout(timeout);this.stoppers.delete(claim.attempt_id);
      if(this.pacer){try{const row=this.store.db.prepare('SELECT error FROM attempts WHERE id=?').get(claim.attempt_id);
        this.pacer.finished(claim.device_id,row?.error?JSON.parse(row.error).code:null,undefined,claim.payload.operation);}catch{/* pacing never blocks cleanup */}}}
  }
  async close(){this.closing=true;for(const stop of this.stoppers.values())stop(Object.assign(Error('STOP_REQUESTED'),{code:'STOP_REQUESTED'}));await Promise.all(this.active.values());}
}
module.exports={LocalWorker,pacedAccepts};
