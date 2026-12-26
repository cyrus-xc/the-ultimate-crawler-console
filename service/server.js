'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {timingSafeEqual} = require('node:crypto');
const {Store} = require('./store');
const {problem,VERSION,OPERATIONS,PLATFORMS} = require('./contract');
const {readTelemetry} = require('./device_telemetry_view');
function readBuildInfo(repoRoot=path.resolve(__dirname,'..'),env=process.env){
  const git=args=>{try{return execFileSync('git',args,{cwd:repoRoot,encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:2000}).trim()||null;}catch{return null;}};
  const git_commit=(env.CRAWLER_GIT_COMMIT||'').trim()||git(['rev-parse','--short','HEAD']);
  const branch=(env.CRAWLER_GIT_BRANCH||'').trim()||git(['rev-parse','--abbrev-ref','HEAD']);
  return {git_commit,branch,started_at:new Date().toISOString()};
}
function authenticated(req,token) {
  const supplied=Buffer.from(req.headers.authorization || ''), expected=Buffer.from('Bearer '+token);
  return supplied.length===expected.length && timingSafeEqual(supplied,expected);
}
async function body(req) {
  if(!(req.headers['content-type']||'').startsWith('application/json'))throw problem('JSON_REQUIRED',415);
  const chunks=[];let length=0;
  for await(const chunk of req){length+=chunk.length;if(length>1024*1024)throw problem('BODY_TOO_LARGE',413);chunks.push(chunk);}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw problem('INVALID_JSON');}
}
// A reader that reconnects says in `Last-Event-ID` how far it came, also when its address still has the cursor it began with.
// An empty header is one that has seen nothing yet.
function cursor(url,lastEventId='') {
  return Math.max(...[url.searchParams.get('cursor')??url.searchParams.get('after')??'0',String(lastEventId||'').trim()||'0'].map(raw=>{
    if(!/^\d+$/.test(raw)||!Number.isSafeInteger(Number(raw)))throw problem('INVALID_CURSOR');
    return Number(raw);
  }));
}
const wantsStream=req=>(req.headers.accept||'').includes('text/event-stream');
// Server-sent events. `read(after)` gives the next ones, and from where to go on after them. A reader that does not keep up is let go.
// They are sent as soon as they are written (store.onChange); the clock only finds what another process wrote.
const STREAM_POLL_MS=2000;
function streamEvents(req,res,url,store,read) {
  let after=cursor(url,req.headers['last-event-id']);
  res.setHeader('Content-Type','text/event-stream');res.setHeader('X-Accel-Buffering','no');res.writeHead(200);res.flushHeaders();
  const pump=()=>{
    if(res.destroyed)return;
    if(res.writableLength>1024*1024){res.destroy();return;}
    let next;
    try{next=read(after);}catch{res.end();return;}
    for(const event of next.events)res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    after=next.after;
    // There may be more than one page: on with it, as soon as the reader has taken this one.
    if(next.events.length&&!more){more=true;const on=()=>{more=false;pump();};if(res.writableNeedDrain)res.once('drain',on);else setImmediate(on);}
  };
  let more=false;
  const unsubscribe=store.onChange(pump),interval=setInterval(pump,STREAM_POLL_MS),heartbeat=setInterval(()=>{if(!res.destroyed)res.write(': heartbeat\n\n');},10000);
  interval.unref();heartbeat.unref();res.on('close',()=>{unsubscribe();clearInterval(interval);clearInterval(heartbeat);});pump();
}
function restoreModeIn(store,id,before){
 const left=before.until?(before.until-store.now())/3600000:null;
 if(left!==null&&left<=0)return store.modes.set(id,{mode:'mixed'});
 return store.modes.set(id,{mode:before.mode,projects:before.projects,topics:before.topics,...(left?{hours:left}:{})});
}
function createServer({store,token,scope='pipeline',gateway=null,inventory=null,scheduler=null,barrier=null,displays=null,provisioner=null,connectionRecovery=null,warmup=null,pacer=null,webActivity=null,postControlProbe=null,androidProbe=null,webProbe=null,telemetryFile=null,idleSweepMs=5000,buildInfo=readBuildInfo(),phoneUtility=require('./phone_utilities').phoneUtility,linkUtility=require('./phone_utilities').linkUtility}) {
  if(typeof token!=='string'||token.length<32)throw problem('SERVICE_TOKEN_REQUIRED',500);
  const {PostControlProbe,PROBE_OWNER}=require('./post_control_probe');
  const probeRunner=postControlProbe||new PostControlProbe({store,gateway,scheduler,pacer,androidProbe,webProbe});
  const devicePacing=id=>pacer?pacer.view(id):store.devicePacingSummary(id);
  const discovery=new (require('./discovery_sessions').DiscoverySessions)({store,adapters:scheduler?.worker?.adapters||new Map(),gateway,pacer,yieldWarmup:warmup?id=>warmup.yieldDevice(id):null});
  // Phones a person took from automation: `off` meanwhile, then the mode they had before. Kept once per phone, however many
  // ask for it: the second one saved the `off` of the first, which then stayed until its hour ran out (13 times).
  const takenOver=new Map();
  const takeOver=id=>{settleTaken();const t=takenOver.get(id)||{before:store.modes.get(id),people:0};t.people++;takenOver.set(id,t);store.modes.set(id,{mode:'off',hours:1});};
  const giveBack=id=>{const t=takenOver.get(id);if(!t||--t.people)return;takenOver.delete(id);try{restoreModeIn(store,id,t.before);}catch{}};
  // A lease that ran out (a closed laptop) is never released.
  const settleTaken=()=>{for(const [token,id] of preempted)if(!store.db.prepare('SELECT 1 FROM leases WHERE token=?').get(token)){preempted.delete(token);giveBack(id);}};
  const desktopActions=new Map(),loginUploads=new Map(),phoneActions=new Map(),loginQrs=new Map(),preempted=new Map(),releasingLeases=new Map();
  const touchActivity=(lease,{userInput=true}={})=>{try{store.recordExternalActivity(lease,{userInput});}catch{}server?.touchDesktopControl?.(lease,{userInput});};
  const releaseExternalLease=(lease,{reason=null,idleMs=null,hadUserInput=null}={})=>{
    if(releasingLeases.has(lease.token))return releasingLeases.get(lease.token);
    const run=(async()=>{
      const priorAct=store.leaseActivity(lease.token);
      await drainPhone(lease);await server.retireDesktopControl?.(lease,{reason});await drainDesktop(lease);
      if(loginUploads.has(lease.token)){await require('./login_qr').removeLoginQr(gateway,lease);loginUploads.delete(lease.token);}
      if(gateway?.retire)await gateway.retire(lease);else await gateway?.cancel(lease);await gateway?.drain(lease);
      let released;
      try{released=store.releaseExternal(lease,{reason,idleMs,hadUserInput});}
      catch(err){if(reason==='IDLE_TIMEOUT'&&err?.code==='LEASE_LOST')released={released:true,reason,had_user_input:hadUserInput===true||Boolean(priorAct?.had_user_input),generation:lease.generation};else throw err;}
      gateway?.forgetReleased?.(lease);
      if(preempted.delete(lease.token))giveBack(lease.device_id);
      const hadInput=hadUserInput===true||Boolean(released?.had_user_input)||Boolean(priorAct?.had_user_input);
      if(hadInput){
        const dev=store.devices().find(d=>d.id===lease.device_id);
        if(dev&&Object.keys(dev.faults||{}).length){
          probeRunner.schedulePostControl(lease.device_id,{trigger:reason==='IDLE_TIMEOUT'?'idle_timeout':'lease_release',hadUserInput:true,releasedGeneration:released?.generation??dev.generation});
        }
      }
      return released;
    })();
    releasingLeases.set(lease.token,run);
    run.finally(()=>{if(releasingLeases.get(lease.token)===run)releasingLeases.delete(lease.token);}).catch(()=>{});
    return run;
  };
  const drainPhone=async lease=>{const action=phoneActions.get(lease.token);if(action){action.controller.abort(problem('STOP_REQUESTED',409));await action.promise.catch(()=>{});}};
  const drainDesktop=async lease=>{const active=desktopActions.get(lease.token);if(active){await active.adapter.close();await active.promise.catch(()=>{});}};
  const webDevice=id=>typeof id==='string'&&store.devices().some(d=>d.id===id&&d.kind==='web');
  const webPlatform=id=>({xhs:'xiaohongshu'})[String(id).split(':')[1]]||String(id).split(':')[1];
  const desktopAction=async(lease,action)=>{
    const held=store.assertLease(lease,{externalOnly:true});if(!held.owner.startsWith('external:'+scope+':'))throw problem('LEASE_NOT_OWNED',403);
    touchActivity(lease,{userInput:false});
    const adapter=scheduler?.worker?.adapters?.get(lease.device_id);if(!adapter?.[action])throw problem('DESKTOP_UNAVAILABLE',503);
    if(desktopActions.has(lease.token))throw problem('DEVICE_BUSY',409);
    const controller=new AbortController();const guard=()=>{if(controller.signal.aborted)throw controller.signal.reason;store.assertLease(lease,{externalOnly:true});};
    let stopping=false;const monitor=setInterval(()=>{try{guard();}catch(error){if(stopping)return;stopping=true;controller.abort(error);store.quarantine(lease.device_id,'CONTROL_LEASE_LOST');adapter.close().catch(()=>{});}},100);
    const promise=Promise.resolve().then(()=>adapter[action]({guard,signal:controller.signal}));desktopActions.set(lease.token,{adapter,promise});
    try{const result=await promise;guard();return result;}catch(error){if(/^[A-Z][A-Z0-9_]{0,100}$/.test(error.code||''))error.status=error.status||409;throw error;}finally{clearInterval(monitor);desktopActions.delete(lease.token);}
  };
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json');
    const send=(status,value)=>{res.writeHead(status);res.end(JSON.stringify(value));};
    try {
      const url=new URL(req.url,'http://127.0.0.1');
      if(url.pathname==='/health'&&req.method==='GET')return send(200,{status:'ok',schema_version:VERSION,db_user_version:store.db.pragma('user_version',{simple:true}),git_commit:buildInfo?.git_commit??null,branch:buildInfo?.branch??null,started_at:buildInfo?.started_at??null,live_adapters:!!scheduler?.worker?.adapters?.size,scheduler:!!scheduler,device_gateway:!!gateway});
      if(req.headers.origin)throw problem('DIRECT_BROWSER_ACCESS_DENIED',403);
      if(!authenticated(req,token))throw problem('UNAUTHORIZED',401);
      if(url.pathname==='/v1/capabilities'&&req.method==='GET')return send(200,{platforms:PLATFORMS,operations:OPERATIONS,devices:store.devices().map(d=>({device_id:d.id,capabilities:d.capabilities}))});
      if(url.pathname==='/v1/capacity'&&req.method==='GET')return send(200,store.capacity({scope}));
      if(url.pathname==='/v1/events'&&req.method==='GET'){
        const types=(url.searchParams.get('types')||'').split(',').map(t=>t.trim()).filter(Boolean),limit=url.searchParams.get('limit')??100;
        const read=after=>store.globalEvents(after,{limit,types,scope});
        if(!wantsStream(req)){const after=cursor(url),events=read(after);return send(200,{events,next_cursor:events.at(-1)?.seq??after});}
        // Nothing of a rare type may come for hours: what was looked through once is not read again.
        return streamEvents(req,res,url,store,after=>{
          const newest=store.db.prepare('SELECT coalesce(max(seq),0) n FROM events').get().n,events=read(after);
          return {events,after:events.at(-1)?.seq??Math.max(after,newest)};
        });
      }
      const diagDeviceRoute=url.pathname.match(/^\/v1\/diagnostics\/devices\/([^/]+)$/);
      if(diagDeviceRoute&&req.method==='GET'){
        const id=decodeURIComponent(diagDeviceRoute[1]);
        const winRaw=url.searchParams.get('window_minutes'),limRaw=url.searchParams.get('limit');
        const windowMinutes=winRaw===null?30:Number(winRaw),limit=limRaw===null?30:Number(limRaw);
        if(!Number.isInteger(windowMinutes)||windowMinutes<1||windowMinutes>1440||!Number.isInteger(limit)||limit<1||limit>200)throw problem('INVALID_PARAMS',400);
        const diag=store.deviceDiagnostics(id,{windowMinutes,limit});
        if(pacer)diag.pacing=pacer.view(id);
        if(warmup)diag.warmup=warmup.view(diag.device);
        if(store.modes)diag.mode=store.modes.get(id);
        if(diag.device.kind==='android'&&connectionRecovery)diag.recovery=connectionRecovery.describe(diag.device);
        return send(200,diag);
      }
      const diagRequestRoute=url.pathname.match(/^\/v1\/diagnostics\/requests\/([0-9a-f-]+)$/);
      if(diagRequestRoute&&req.method==='GET')return send(200,store.requestDiagnostics(diagRequestRoute[1],scope));
      const rawEvRoute=url.pathname.match(/^\/v1\/raw-evidence\/([^/]+)$/);
      if(rawEvRoute&&req.method==='GET'){
        const obsId=decodeURIComponent(rawEvRoute[1]);
        const ptr=url.searchParams.get('pointer')||'';
        const result=store.rawEvidence.readByObservationId(obsId,{pointer:ptr});
        const etag=`"${result.sha256}"`;
        res.setHeader('ETag',etag);
        const inm=(req.headers['if-none-match']||'').trim();
        if(inm===etag||inm===result.sha256){res.writeHead(304);res.end();return;}
        if(url.searchParams.get('format')==='raw'||(req.headers.accept||'').includes('application/octet-stream')){
          res.setHeader('Content-Type',result.media_type||'application/octet-stream');
          res.writeHead(200);res.end(result.bytes);return;
        }
        if(ptr){return send(200,{observation_id:result.observation_id,sha256:result.sha256,media_type:result.media_type,pointer:ptr,observation:result.observation,data:result.selected});}
        let parsed=null,isJson=false;
        if((result.media_type||'').includes('json')){try{parsed=JSON.parse(result.bytes.toString('utf8'));isJson=true;}catch{}}
        return send(200,{observation_id:result.observation_id,sha256:result.sha256,media_type:result.media_type,observation:result.observation,...(isJson?{data:parsed}:{content_base64:result.bytes.toString('base64')})});
      }
      const accountRoute=url.pathname.match(/^\/v1\/accounts(?:\/([^/]+))?$/);
      if(accountRoute){
        const accId=accountRoute[1]?decodeURIComponent(accountRoute[1]):null;
        if(!accId&&req.method==='GET')return send(200,{accounts:store.accounts({platform:url.searchParams.get('platform')||null,deviceId:url.searchParams.get('device_id')||null})});
        if(!accId&&req.method==='POST')return send(201,{account:store.createAccount(await body(req))});
        if(accId&&req.method==='GET')return send(200,{account:store.account(accId)});
        if(accId&&req.method==='PATCH')return send(200,{account:store.updateAccount(accId,await body(req))});
        throw problem('METHOD_NOT_ALLOWED',405);
      }
      if(url.pathname==='/v1/devices'&&req.method==='GET'){const telemetry=telemetryFile?readTelemetry(telemetryFile,{now:store.now()}):{};return send(200,{devices:store.devices().map(d=>{const failed=store.db.prepare("SELECT created,coalesce(json_extract(payload,'$.code'),json_extract(payload,'$.reason')) code FROM events WHERE type IN ('unit.failed','device.quarantined') AND json_extract(payload,'$.device_id')=? AND seq>coalesce((SELECT max(seq) FROM events WHERE (type='device.recovered' OR (type='device.connection_verified' AND json_extract(payload,'$.healthy')=1)) AND json_extract(payload,'$.device_id')=?),0) ORDER BY seq DESC LIMIT 1").get(d.id,d.id);
        // One deleted post is no trouble of its device: a later success closes it (web:bili:default showed one for six days and 340 reads).
        const lastError=failed&&!store.db.prepare("SELECT 1 FROM attempts WHERE started>=? AND device_id=? AND state='succeeded'").get(failed.created,d.id)?failed.code:null;
        const hasOpenIssue=Boolean(d.quarantined||d.health!=='ready'||Object.keys(d.faults||{}).length||lastError);
        const pacing=devicePacing(d.id);
        const roleView=pacing&&pacing.role?{role:pacing.role,effective_role:pacing.effective_role,warm_in_progress:pacing.warm_in_progress??null,ramp_factor:pacing.ramp_factor??1,standby_promoted:Boolean(pacing.standby_promoted),promoted_reason:pacing.promoted_reason??null}:{role:'active',effective_role:'active',warm_in_progress:null,ramp_factor:1,standby_promoted:false,promoted_reason:null};
        const device={...d,...(warmup?{warmup:warmup.view(d)}:{}),...(inventory?inventory.describe(d):{...(d.kind==='android'?{connection_state:d.health==='ready'?'device':'offline'}:{})}),...roleView,last_error:lastError,recovered_at:store.db.prepare("SELECT max(created) at FROM events WHERE type='device.recovered' AND json_extract(payload,'$.device_id')=?").get(d.id).at||null,pacing,last_incident:store.lastIncident(d.id,{open:hasOpenIssue}),last_probe:store.lastProbe(d.id,{open:hasOpenIssue})};
        if(device.kind==='android'&&connectionRecovery)device.recovery=connectionRecovery.describe(device);
        if(device.kind==='android')device.telemetry=telemetry[d.serial]||null;
        return device;})});}
      if(url.pathname==='/v1/queue'&&req.method==='GET')return send(200,{counts:store.db.prepare('SELECT state,count(*) count FROM requests WHERE scope=? GROUP BY state').all(scope)});
      if(url.pathname==='/v1/devices/warmup'&&req.method==='POST'){
        if(!warmup)throw problem('WARMUP_UNAVAILABLE',503);
        const input=await body(req);
        if(!input||typeof input.device_id!=='string'||!/^android:[-\w.:]+$/.test(input.device_id)||
          !['start','stop'].includes(input.action)||Object.keys(input).length!==2)throw problem('INVALID_WARMUP_REQUEST',400);
        return send(200,warmup.change(input.device_id,input.action==='start'));
      }
      const probeRecoverRoute=url.pathname.match(/^\/v1\/devices\/([^/]+)\/probe-recover$/);
      if(probeRecoverRoute&&req.method==='POST'){
        const id=decodeURIComponent(probeRecoverRoute[1]);
        const hasBody=Number(req.headers['content-length']||0)>0||!!req.headers['transfer-encoding'];
        const input=hasBody?await body(req):{};
        if(!input||typeof input!=='object'||Array.isArray(input))throw problem('INVALID_REQUEST',400);
        const allowed=new Set(['platform','confirmed','lease']);
        if(Object.keys(input).some(k=>!allowed.has(k)))throw problem('INVALID_REQUEST',400);
        if(input.confirmed!==undefined&&typeof input.confirmed!=='boolean')throw problem('INVALID_REQUEST',400);
        const out=await probeRunner.manualProbeRecover(id,{platform:input.platform??null,confirmed:input.confirmed===true,lease:input.lease??null,scope});
        return send(out.status,out.body);
      }
      const canaryRoute=url.pathname.match(/^\/v1\/devices\/([^/]+)\/canary-probe$/);
      if(canaryRoute&&req.method==='POST'){
        const id=decodeURIComponent(canaryRoute[1]);
        const hasBody=Number(req.headers['content-length']||0)>0||!!req.headers['transfer-encoding'];
        const input=hasBody?await body(req):{};
        if(!input||typeof input!=='object'||Array.isArray(input))throw problem('INVALID_REQUEST',400);
        const allowed=new Set(['platform','target']);
        if(Object.keys(input).some(k=>!allowed.has(k)))throw problem('INVALID_REQUEST',400);
        const platform=typeof input.platform==='string'&&PLATFORMS.includes(input.platform)?input.platform:'xiaohongshu';
        const dev=store.devices().find(d=>d.id===id);
        if(!dev)throw problem('DEVICE_NOT_FOUND',404);
        if(dev.health==='disconnected')throw problem('PHONE_DISCONNECTED',409);
        if(dev.owner)throw problem('DEVICE_BUSY',409);
        if(pacer&&pacer.state(id,store.now()).state==='brake')throw problem('CLASS_C_REST_ACTIVE',409);
        if(store.modes&&store.modes.get(id)?.mode==='off')throw problem('CLASS_C_REST_ACTIVE',409);
        const adapter=scheduler?.worker?.adapters?.get(id);
        if(!adapter||typeof adapter.execute!=='function')return send(200,{ok:false,api_ok:false,http_status:null,code:'ADAPTER_UNAVAILABLE',device_id:id,platform});
        let target=input.target&&typeof input.target==='object'&&!Array.isArray(input.target)?input.target:null;
        if(!target){
          const row=store.db.prepare("SELECT u.target FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.state='succeeded' AND json_extract(r.payload,'$.platform')=? AND json_extract(r.payload,'$.operation') IN ('profile.get','profile.posts') ORDER BY a.finished DESC LIMIT 1").get(platform);
          if(row?.target){try{target=JSON.parse(row.target);}catch{}}
          if(!target)target={user_id:process.env.CRAWLER_CANARY_XHS_UID||'5b2333b7e8ac2b1635f7b4f7'};
        }
        const lease=store.externalLease(id,'local:brain-canary');
        const controller=new AbortController();
        const timer=setTimeout(()=>controller.abort(problem('CANARY_TIMEOUT',504)),45000);
        const hb=setInterval(()=>{try{store.heartbeat(lease);}catch(e){controller.abort(e);}},5000);
        let committed=0;
        try{
          const claim={attempt_id:'canary:'+store.now(),request_id:'canary',unit_id:'canary',device_id:id,lease,target,payload:{platform,operation:'profile.get',priority:'normal',params:{max_items:1},limits:{max_pages:1,execution_timeout_seconds:45},cache:{mode:'refresh',max_age_seconds:0}}};
          const ctx={claim,resume:{mode:'fresh',binding:null,seen_ids:[]},signal:controller.signal,guard:()=>{if(controller.signal.aborted)throw controller.signal.reason;},input:async fn=>fn(),commit:({items=[]}={})=>{committed+=items.length;},waitForDecision:async()=>'stop'};
          await adapter.execute(ctx);
          if(committed<=0)return send(200,{ok:false,api_ok:false,http_status:200,committed:0,code:'CANARY_EMPTY_RESULT',device_id:id,platform});
          return send(200,{ok:true,api_ok:true,http_status:200,code:null,committed,device_id:id,platform});
        }catch(err){
          const code=err?.code||'CANARY_FAILED';
          const http_status=Number.isFinite(err?.http_status)?err.http_status:(code==='XHS_ACCOUNT_RESTRICTED'?461:code==='LOGIN_REQUIRED'?401:null);
          return send(200,{ok:false,api_ok:false,http_status,code,device_id:id,platform});
        }finally{
          clearInterval(hb);
          clearTimeout(timer);
          try{store.releaseExternal(lease,{reason:'canary_done',hadUserInput:false});}catch{}
        }
      }
      const recoverRoute=url.pathname.match(/^\/v1\/devices\/([^/]+)\/recover$/);
      if(recoverRoute&&req.method==='POST'){
        const id=decodeURIComponent(recoverRoute[1]);
        const hasBody=Number(req.headers['content-length']||0)>0||!!req.headers['transfer-encoding'];
        const input=hasBody?await body(req):{};
        if(!input||typeof input!=='object'||Array.isArray(input))throw problem('INVALID_REQUEST',400);
        const allowed=new Set(['platform','clear_faults','unquarantine','confirmed','canary_verified','by','reason']);
        if(Object.keys(input).some(k=>!allowed.has(k)))throw problem('INVALID_REQUEST',400);
        if(input.clear_faults!==undefined&&typeof input.clear_faults!=='boolean')throw problem('INVALID_REQUEST',400);
        if(input.unquarantine!==undefined&&typeof input.unquarantine!=='boolean')throw problem('INVALID_REQUEST',400);
        if(input.canary_verified!==undefined&&typeof input.canary_verified!=='boolean')throw problem('INVALID_REQUEST',400);
        const canaryConfirmed=input.canary_verified===true&&input.by==='brain-canary';
        const result=store.guardedRecover(id,{platform:input.platform??null,clearFaults:input.clear_faults??true,unquarantine:input.unquarantine??true,confirmed:input.confirmed===true||canaryConfirmed,by:typeof input.by==='string'?input.by:'api',reason:typeof input.reason==='string'?input.reason:'manual_recover'});
        gateway?.recoveryFaults?.delete(id);
        return send(200,result);
      }
      const unbrakeRoute=url.pathname.match(/^\/v1\/devices\/([^/]+)\/unbrake$/);
      if(unbrakeRoute&&req.method==='POST'){
        if(!pacer)throw problem('PACING_UNAVAILABLE',503);
        const id=decodeURIComponent(unbrakeRoute[1]);
        const hasBody=Number(req.headers['content-length']||0)>0||!!req.headers['transfer-encoding'];
        const input=hasBody?await body(req):{};
        if(!input||typeof input!=='object'||Array.isArray(input))throw problem('INVALID_REQUEST',400);
        const allowed=new Set(['confirmed','by','reason']);
        if(Object.keys(input).some(k=>!allowed.has(k)))throw problem('INVALID_REQUEST',400);
        if(input.confirmed!==true)throw problem('HUMAN_CONFIRMATION_REQUIRED',409);
        const by=typeof input.by==='string'&&input.by.trim()?input.by.trim().slice(0,60):'operator';
        const reason=typeof input.reason==='string'&&input.reason.trim()?input.reason.trim().slice(0,200):'manual_unbrake';
        return send(200,pacer.clearBrake(id,{by,reason}));
      }
      const planRoute=url.pathname.match(/^\/v1\/devices\/([^/]+)\/plan$/);
      if(planRoute&&req.method==='GET'){
        if(!pacer)throw problem('PACING_UNAVAILABLE',503);
        const id=decodeURIComponent(planRoute[1]);
        const device=store.devices().find(d=>d.id===id);
        if(!device)throw problem('DEVICE_NOT_FOUND',404);
        const plan=pacer.plan(id);
        const warm=warmup?.latest?.(id);
        return send(200,{device_id:id,...plan,used_ms:warm?.elapsed_ms??null,counts:{},activity:{enabled:false,mode:'pure_crawl'}});
      }
      if(url.pathname==='/v1/dm/threads'&&req.method==='GET'){
        return send(200,{threads:[],disabled:true,mode:'pure_crawl'});
      }
      if(['/v1/dm/reply','/v1/dm/annotate','/v1/activities/decide','/v1/activities/cleanup'].includes(url.pathname)&&req.method==='POST'){
        throw problem('ACTIVITY_DISABLED',410);
      }
      const activityRoute=url.pathname.match(/^\/v1\/activities(?:\/(\d+)\/(approve|reject)|\/(propose))?$/);
      if(activityRoute){
        const [,id]=activityRoute;
        if(!id&&req.method==='GET')return send(200,{activities:[],disabled:true,mode:'pure_crawl'});
        throw problem('ACTIVITY_DISABLED',410);
      }
      if(url.pathname==='/v1/devices/modes'&&req.method==='GET'){
        if(!store.modes)throw problem('MODES_UNAVAILABLE',503);
        return send(200,{devices:store.modes.view()});
      }
      if(url.pathname==='/v1/devices/mode'&&req.method==='POST'){
        if(!store.modes)throw problem('MODES_UNAVAILABLE',503);
        const input=await body(req),allowed=new Set(['device_id','mode','projects','topics','hours']);
        if(!input||typeof input.device_id!=='string'||!Object.keys(input).every(k=>allowed.has(k)))throw problem('INVALID_MODE_REQUEST',400);
        const value=store.modes.set(input.device_id,input);
        if(!store.modes.warms(input.device_id))await warmup?.yieldDevice(input.device_id);
        return send(200,{device_id:input.device_id,...value});
      }
      if(url.pathname==='/v1/devices/repair-connection'&&req.method==='POST'){
        if(!connectionRecovery)throw problem('CONNECTION_REPAIR_UNAVAILABLE',503);
        const input=await body(req);
        if(!input||typeof input.device_id!=='string'||!/^android:[-\w.:]+$/.test(input.device_id)||Object.keys(input).length!==1)throw problem('INVALID_DEVICE_ID',400);
        await warmup?.yieldDevice(input.device_id);
        return send(200,await connectionRecovery.repair(input.device_id));
      }
      if(url.pathname==='/v1/discovery-sessions'&&req.method==='POST'){const input=await body(req),controller=new AbortController();const disconnect=()=>{if(!res.writableEnded)controller.abort();};res.once('close',disconnect);try{return send(201,await discovery.open(input,scope,controller.signal));}finally{res.removeListener('close',disconnect);}}
      const discoveryRoute=url.pathname.match(/^\/v1\/discovery-sessions\/([0-9a-f-]+)\/(complete|cancel)$/);
      if(discoveryRoute&&req.method==='POST'){const input=await body(req);return send(200,await (discoveryRoute[2]==='complete'?discovery.complete(discoveryRoute[1],input,scope):discovery.cancel(discoveryRoute[1],scope)));}
      if(url.pathname==='/v1/requests'&&req.method==='GET'){const q=k=>url.searchParams.get(k)||undefined;return send(200,store.requestsFor({operation:q('operation'),platform:q('platform'),target:q('target'),limit:q('limit'),scope}));}
      if(url.pathname==='/v1/requests'&&req.method==='POST')return send(202,store.submit(await body(req),scope));
      if(url.pathname==='/v1/desktop/close'&&req.method==='POST'){const input=await body(req);if(!webDevice(input.lease?.device_id))throw problem('WEB_DEVICE_REQUIRED',409);await desktopAction(input.lease,'close');return send(200,{closed:true});}
      if(url.pathname==='/v1/desktop/qr'&&req.method==='POST'){
        const input=await body(req),result=await desktopAction(input.lease,'loginQr'),key=input.lease.device_id;
        if(result.authenticated)loginQrs.delete(key);
        else if(result.png_base64){const previous=loginQrs.get(key);if(previous?.png_base64!==result.png_base64)loginQrs.set(key,{png_base64:result.png_base64,expires_at:Date.now()+600000});}
        return send(200,result);
      }
      if(url.pathname==='/v1/desktop/qr-current'&&req.method==='GET'){
        const key=url.searchParams.get('device_id');if(!webDevice(key))throw problem('WEB_DEVICE_REQUIRED',400);
        const qr=loginQrs.get(key);if(!qr)throw problem('QR_NOT_AVAILABLE',409);if(Date.now()>=qr.expires_at)throw problem('QR_EXPIRED',409);return send(200,qr);
      }
      if(url.pathname==='/v1/desktop/open'&&req.method==='POST'){
        const input=await body(req),lease=input.lease;
        const held=store.assertLease(lease,{externalOnly:true});if(!held.owner.startsWith('external:'+scope+':'))throw problem('LEASE_NOT_OWNED',403);
        await desktopAction(lease,'desktop');return send(200,{opened:true,device_id:lease.device_id});
      }
      if(url.pathname==='/v1/desktop/resume'&&req.method==='POST'){
        const input=await body(req);if(input.confirmed!==true)throw problem('HUMAN_CONFIRMATION_REQUIRED',409);
        const held=store.assertLease(input.lease,{externalOnly:true});if(!held.owner.startsWith('external:'+scope+':'))throw problem('LEASE_NOT_OWNED',403);
        const device=store.devices().find(d=>d.id===input.lease.device_id);if(device.kind!=='web'||device.quarantined)throw problem('DEVICE_RECOVERY_REQUIRED',409);
        try{await desktopAction(input.lease,'resume');}catch(error){
          if(error.code==='LOGIN_REQUIRED'){store.assertLease(input.lease,{externalOnly:true});const platform=device.capabilities?.[0]?.platform||webPlatform(device.id);store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({...device.faults,[platform]:error.code}),device.id);store.event(null,'device.login_required',{device_id:device.id,platform,code:error.code});}
          throw error;
        }
        const platform=device.capabilities?.[0]?.platform||webPlatform(device.id);
        store.clearPlatformFault(device.id,{platform,setReady:true,reason:'desktop_resume',confirmation:'operator',by:'desktop_resume'});
        return send(200,{resumed:true,pacing:devicePacing(device.id)});
      }
      if(['/v1/device-provision/chrome','/v1/device-provision/chrome-export'].includes(url.pathname)&&req.method==='POST'){
        if(!provisioner)throw problem('PHONE_PROVISIONING_DISABLED',503);const input=await body(req);const held=store.assertLease(input.lease,{externalOnly:true});if(!held.owner.startsWith('external:'+scope+':'))throw problem('LEASE_NOT_OWNED',403);
        touchActivity(input.lease);
        return send(200,await provisioner[url.pathname.endsWith('chrome-export')?'exportChrome':'installChrome'](input.lease));
      }
      if(url.pathname==='/v1/device-login-qr'&&req.method==='POST'){
        if(!gateway)throw problem('DEVICE_GATEWAY_DISABLED',503);const input=await body(req);const held=store.assertLease(input.lease,{externalOnly:true});if(!held.owner.startsWith('external:'+scope+':'))throw problem('LEASE_NOT_OWNED',403);
        touchActivity(input.lease);
        gateway.assert(input.lease);const {importLoginQr,removeLoginQr}=require('./login_qr');
        if(input.action==='remove'){await removeLoginQr(gateway,input.lease);loginUploads.delete(input.lease.token);return send(200,{removed:true});}
        loginUploads.set(input.lease.token,input.lease);return send(200,await importLoginQr(gateway,input.lease,input.png_base64));
      }
      if(url.pathname==='/v1/device-resume'&&req.method==='POST'){
        const input=await body(req);if(input.confirmed!==true||!PLATFORMS.includes(input.platform))throw problem('HUMAN_CONFIRMATION_REQUIRED',409);
        const held=store.assertLease(input.lease,{externalOnly:true});if(!held.owner.startsWith('external:'+scope+':'))throw problem('LEASE_NOT_OWNED',403);
        touchActivity(input.lease);
        const device=store.devices().find(d=>d.id===input.lease.device_id);if(device.kind!=='android'||device.quarantined)throw problem('DEVICE_RECOVERY_REQUIRED',409);
        store.assertNoCommand(device.id);
        store.clearPlatformFault(device.id,{platform:input.platform,reason:'device_resume',confirmation:'operator',by:'device_resume'});
        return send(200,{resumed:true,pacing:devicePacing(device.id)});
      }
      const displayRoute=url.pathname.match(/^\/v1\/displays(?:\/([0-9a-f-]+)(?:\/(stream|stop|heartbeat))?)?$/);
      if(displayRoute){
        if(!displays)throw problem('DISPLAY_DISABLED',503);
        const [,id,action]=displayRoute;
        if(!id&&req.method==='POST'){
          const input=await body(req);
          if(connectionRecovery?.isRepairing(input.device_id))throw problem('DEVICE_BUSY',409);
          return send(201,displays.open(input.device_id,scope));
        }
        if(id&&action==='heartbeat'&&req.method==='POST')return send(200,displays.heartbeat(id,scope));
        if(id&&action==='stop'&&req.method==='POST')return send(200,displays.stop(id,scope));
        if(id&&action==='stream'&&req.method==='GET'){await displays.stream(id,scope,res);return;}
        throw problem('METHOD_NOT_ALLOWED',405);
      }
      if(url.pathname==='/v1/link-utilities'&&req.method==='POST'){
        const input=await body(req);return send(200,await linkUtility(input.operation,input.params,AbortSignal.timeout(65000)));
      }
      if(url.pathname==='/v1/device-utilities'&&req.method==='POST'){
        if(!gateway)throw problem('DEVICE_GATEWAY_DISABLED',503);barrier?.assert();const input=await body(req),lease=input.lease;
        const current=store.assertLease(lease,{externalOnly:true});if(!current.owner.startsWith('external:'+scope+':'))throw problem('LEASE_NOT_OWNED',403);
        if(phoneActions.has(lease.token))throw problem('DEVICE_BUSY',409);
        touchActivity(lease);
        const controller=new AbortController();const guard=()=>{if(controller.signal.aborted)throw controller.signal.reason;store.assertLease(lease,{externalOnly:true});barrier?.assert();};
        const disconnect=()=>{if(!res.writableEnded)controller.abort(problem('CLIENT_DISCONNECTED',409));};res.once('close',disconnect);
        const timer=setTimeout(()=>controller.abort(problem('UTILITY_TIMEOUT',408)),240000);
        const monitor=setInterval(()=>{try{guard();}catch(e){controller.abort(e);}},250);
        const promise=Promise.resolve().then(()=>phoneUtility({store,gateway,lease,serial:input.serial,operation:input.operation,params:input.params,signal:controller.signal,guard}));
        phoneActions.set(lease.token,{controller,promise});
        try{const result=await promise;guard();touchActivity(lease);if(!res.destroyed)return send(200,result);return;}
        finally{clearTimeout(timer);clearInterval(monitor);res.removeListener('close',disconnect);await gateway.drain(lease);phoneActions.delete(lease.token);}
      }
      const leaseRoute=url.pathname.match(/^\/v1\/device-leases(?:\/(heartbeat|assert|release|command|touch))?$/);
      if(leaseRoute){
        if(req.method!=='POST')throw problem('METHOD_NOT_ALLOWED',405);
        if(leaseRoute[1]==='command'&&!gateway)throw problem('DEVICE_GATEWAY_DISABLED',503);
        barrier?.assert();
        const input=await body(req);
        if(!input||typeof input!=='object'||Array.isArray(input))throw problem('INVALID_REQUEST');
        const action=leaseRoute[1];
        if(!action){
          if(Object.keys(input).some(k=>!['serial','device_id','owner','preempt'].includes(k))||(input.preempt!==undefined&&typeof input.preempt!=='boolean')||(!input.device_id&&(typeof input.serial!=='string'||!/^[-\w.:]+$/.test(input.serial)))||typeof input.owner!=='string'||!/^[-\w.:/]{1,160}$/.test(input.owner))throw problem('INVALID_DEVICE_LEASE');
          let device=store.devices().find(d=>input.device_id?d.id===input.device_id:d.kind==='android'&&d.serial===input.serial);
          if(!device&&inventory){await inventory.refresh();device=store.devices().find(d=>d.kind==='android'&&d.serial===input.serial);}
          if(!device)throw problem('DEVICE_NOT_FOUND',404);
          if(device.owner===PROBE_OWNER)await probeRunner.cancel(device.id);
          // A person taking a busy phone: hold automation off, let the running
          // item finish (bounded), and restore the previous mode on release.
          const taking=Boolean(input.preempt&&store.modes&&device.kind==='android');
          let lease;
          if(taking)takeOver(device.id);
          try{
           if(taking)for(const end=Date.now()+120000;Date.now()<end&&!res.destroyed;){
            const owner=store.devices().find(d=>d.id===device.id)?.owner;
            if(!owner||owner==='local:phone-warmup'||owner===PROBE_OWNER)break;
            await new Promise(r=>setTimeout(r,500));
           }
           // Whoever asked is gone: nobody would keep the lease alive or give the phone back.
           if(res.destroyed)throw problem('CLIENT_DISCONNECTED',409);
           if(store.devices().find(d=>d.id===device.id)?.owner===PROBE_OWNER)await probeRunner.cancel(device.id);
           if(warmup&&device.kind==='android')await warmup.yieldDevice(device.id);
           lease=store.externalLease(device.id,'external:'+scope+':'+input.owner,{control:device.kind==='web'});
          }catch(error){if(taking)giveBack(device.id);throw error;}
          if(taking)preempted.set(lease.token,device.id);
          return send(201,{lease,device:{id:device.id,serial:device.serial,clipboard_port:device.clipboard_port},heartbeat_ms:Math.max(1,Math.floor(store.leaseMs/3))});
        }
        const lease=input.lease;
        if(!lease||typeof lease!=='object'||Array.isArray(lease)||typeof lease.device_id!=='string'||typeof lease.token!=='string'||!Number.isSafeInteger(lease.generation)||lease.generation<1)throw problem('INVALID_DEVICE_LEASE');
        const current=store.assertLease(lease,{externalOnly:true});
        if(!current.owner.startsWith('external:'+scope+':'))throw problem('LEASE_NOT_OWNED',403);
        if(action==='heartbeat'){
          const explicitActivity=input.activity===true;
          if(!explicitActivity&&store.isExternalIdleExpired(current)&&!phoneActions.has(lease.token)&&!desktopActions.has(lease.token)&&!store.hasActiveCommand(lease.device_id)){
            const act=store.leaseActivity(lease.token);
            const idleMs=act?Math.max(0,store.now()-act.last_activity_at):store.externalIdleTimeoutMs;
            await releaseExternalLease(lease,{reason:'IDLE_TIMEOUT',idleMs}).catch(()=>{});
            throw problem('IDLE_TIMEOUT',409);
          }
          return send(200,{lease:store.heartbeat(lease,{activity:explicitActivity})});
        }
        if(action==='assert')return send(200,{valid:true,expires:current.expires});
        if(action==='touch'){
          if(!displays)throw problem('DISPLAY_DISABLED',503);
          touchActivity(lease);
          const result=displays.touch(lease.device_id,input.events);
          if(input.events.some(v=>v.a==='up'))gateway?.inputLog?.(lease.device_id,{kind:'touch',values:[input.events.length]});
          return send(200,result);
        }
        if(action==='release'){
          if(input.had_user_input!==undefined&&typeof input.had_user_input!=='boolean')throw problem('INVALID_REQUEST',400);
          return send(200,await releaseExternalLease(lease,{hadUserInput:input.had_user_input??null}));
        }
        if(phoneActions.has(lease.token))throw problem('DEVICE_BUSY',409);
        touchActivity(lease);
        const controller=new AbortController();
        const disconnect=()=>{if(!res.writableEnded)controller.abort(Object.assign(Error('CLIENT_DISCONNECTED'),{code:'CLIENT_DISCONNECTED'}));};
        res.once('close',disconnect);
        try{
          const result=await gateway.execute(lease,{args:input.args,serial:input.serial},{signal:controller.signal});
          touchActivity(lease);
          if(!res.destroyed)return send(200,result);
          return;
        }finally{res.removeListener('close',disconnect);}
      }
      const decision=url.pathname.match(/^\/v1\/requests\/([0-9a-f-]+)\/decisions\/([0-9a-f-]+)$/);
      if(decision&&req.method==='POST'){
        store.request(decision[1],scope);const input=await body(req);
        return send(200,store.decide(decision[1],decision[2],input.action,input.capture_share??null));
      }
      const match=url.pathname.match(/^\/v1\/requests\/([0-9a-f-]+)(?:\/(results|events|pause|resume|cancel|retry))?$/);
      if(!match)throw problem('NOT_FOUND',404);
      const [,id,action]=match,r=store.request(id,scope);
      if(req.method==='GET'&&!action)return send(200,r);
      if(req.method==='GET'&&action==='results'){
        const items=store.results(id,cursor(url));return send(200,{items,next_cursor:items.at(-1)?.seq??cursor(url)});
      }
      if(req.method==='GET'&&action==='events'){
        if(wantsStream(req))return streamEvents(req,res,url,store,after=>{const events=store.events(id,after);return {events,after:events.at(-1)?.seq??after};});
        const events=store.events(id,cursor(url));return send(200,{events,next_cursor:events.at(-1)?.seq??cursor(url)});
      }
      if(req.method==='POST'&&['pause','resume','cancel','retry'].includes(action))return send(200,store.transition(id,action));
      throw problem('METHOD_NOT_ALLOWED',405);
    } catch(error) {
      // Never echo exception text, request bodies, access URLs, or credentials.
      if(!res.destroyed&&!res.headersSent)send(error.status||500,{error:{code:error.status?error.code:'INTERNAL_ERROR',scope:'service',...(error.discovery_diagnostics?{diagnostics:error.discovery_diagnostics}:{})}});
    }
  });
  const sweepIdleExternalLeases=()=>{
    settleTaken();
    let idle=[];try{idle=store.idleExternalLeases();}catch{return;}
    for(const row of idle){
      if(phoneActions.has(row.token)||desktopActions.has(row.token)||releasingLeases.has(row.token)||store.hasActiveCommand(row.device_id))continue;
      releaseExternalLease({device_id:row.device_id,token:row.token,generation:row.generation},{reason:'IDLE_TIMEOUT',idleMs:row.idle_ms}).catch(()=>{});
    }
  };
  const idleTimer=idleSweepMs>0?setInterval(sweepIdleExternalLeases,idleSweepMs):null;
  idleTimer?.unref();
  server.on('close',()=>{if(idleTimer)clearInterval(idleTimer);probeRunner.close().catch(()=>{});});
  server.releaseExternalLease=releaseExternalLease;
  server.sweepIdleExternalLeases=sweepIdleExternalLeases;
  server.postControlProbe=probeRunner;
  server.requestTimeout=15000;server.headersTimeout=10000;
  server.drainDesktop=async()=>{if(idleTimer)clearInterval(idleTimer);await probeRunner.close();await discovery.close();await Promise.all([...desktopActions.values()].map(async active=>{await active.adapter.close();await active.promise.catch(()=>{});}));};
  return server;
}
module.exports={createServer,readBuildInfo};
if(require.main===module)require('./main').run();
