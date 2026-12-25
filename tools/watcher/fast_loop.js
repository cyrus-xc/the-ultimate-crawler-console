'use strict';
// Watcher part: the quick loop beside the five-minute round (cycle() in watcher.js). Every 15 seconds, or as soon as the
// service's event stream says that something happened, it
//   reads the new events        a failed read, a control not found, a brake, a device that went or came back
//   looks at the screen         while what went wrong is still on it (vision_eye.js)
//   lets the brain work         tier 0 needs no model, tier 1 asks the local one (tools/brain/qwen_brain.js)
//   writes the health snapshot  at once when a state changed, otherwise every 45 seconds (tools/brain/health_snapshot.js)
// The two never run side by side, because both keep what they know in state.json; a long round lets the quick loop in
// between its steps. No pacing is changed here, and a healthy device is asked nothing.
const {uiCode}=require('../../service/failure_codes');
const {isTestProcess}=require('../brain/live_guard');
const {runTier0,runTier1,findAnomalies}=require('../brain/qwen_brain');
const {buildHealthSnapshot,writeHealthSnapshot,queueFacts,stateKey}=require('../brain/health_snapshot');
const {XHS_FLEET}=require('./brake_report');
const {MIN,nameOf}=require('./common');

const TYPES=['device.incident','device.presence','device.pacing_brake','discovery.failed','activity.failed','unit.failed',
 'device.recovered','device.login_required','device.quarantined','device.mode_changed'];
const EVENTS_PER_LOOK=200,FRESH_MS=5*MIN,LOOK_KEPT_MS=30*MIN,SNAPSHOT_MS=45000,QUEUE_MS=2*MIN,CASES_PER_LOOK=2;
const FLOOR_MS=1000,RETRY_MAX_MS=60000;
// Why the brain did not do it itself, for the person who is asked.
const stopped=reason=>reason==='CIRCUIT_OPEN'?'the fix for it failed twice within 24 hours, so it is not tried again today':'the step it would take is one that only a person may take';
const pause=(ms,signal)=>new Promise(resolve=>{
 const done=()=>{clearTimeout(timer);signal?.removeEventListener('abort',done);resolve();},timer=setTimeout(done,ms);
 if(signal?.aborted)done();else signal?.addEventListener('abort',done,{once:true});
});

const methods={
 // New events since the last look, by a cursor of its own: incidents() still gets each of them for its facts and
 // messages. It begins where the watcher was started, because the first round reads what came before.
 fastEvents(){
  const tail=this.db.prepare('SELECT coalesce(max(seq),0) n FROM events').get().n,from=this._fastCursor??tail;
  const rows=tail>from?this.db.prepare(`SELECT seq,type,created,payload FROM events WHERE seq>? AND seq<=? AND type IN (${TYPES.map(()=>'?')}) ORDER BY seq LIMIT ${EVENTS_PER_LOOK}`).all(from,tail,...TYPES):[];
  this._fastCursor=rows.length===EVENTS_PER_LOOK?rows.at(-1).seq:tail;
  return rows.map(r=>{let p={};try{p=JSON.parse(r.payload);}catch{}return {...p,type:r.type,at:r.created};});
 },
 // The read behind a `unit.failed`: whose fault it was, and what was on the screen.
 failedRead(e){
  const a=this.db.prepare('SELECT error FROM attempts WHERE unit_id=? ORDER BY rowid DESC LIMIT 1').get(e.unit_id);
  const op=this.db.prepare("SELECT json_extract(r.payload,'$.operation') op FROM units u JOIN requests r ON r.id=u.request_id WHERE u.id=?").get(e.unit_id)?.op||null;
  let error={};try{error=JSON.parse(a.error)||{};}catch{}
  return {error,op};
 },
 // Faults and missed controls of the last minutes, looked at now. What is older waits for the round. Both looks keep
 // their own limits (per hour, per fault, per phone), and the round does not look again.
 async lookNow(events,now){
  const misses={};
  for(const e of events){
   if(now-e.at>=FRESH_MS)continue;
   if(e.type==='device.incident'&&e.kind==='control_miss')misses[e.device_id]=e.reason||'CONTROL_MISS';
   else if(e.type==='unit.failed'){
    const {error,op}=this.failedRead(e);
    if(error.code&&error.scope!=='item')this.queueVisionFault({at:e.at,device:e.device_id,code:uiCode(error),op,labels:error.diagnostics?.ui_labels,source:'attempt'});
   }else if(e.type==='activity.failed')this.queueVisionFault({at:e.at,device:e.device_id,code:e.code,op:'activity.'+e.kind,source:'activity'});
   else if(e.type==='discovery.failed')this.queueVisionFault({at:e.at,device:e.device_id,code:e.code,op:e.operation||'discovery',labels:e.ui_labels,source:'incident'});
  }
  for(const e of this.newIncidentsFromLog(this._fastOffsets))if(e.kind==='ui_blocked'&&now-e.at<FRESH_MS){
   misses[e.device_id]='UI_BLOCKED';events.push({...e,type:'device.incident'});
  }
  if(this.state.visionQueue?.length)await this.inspectFaults(now);
  await this.lookAtMisses(misses,now);
 },

 // ---- what the brain may use of the watcher ----
 brainCtx(){
  return {
   db:this.db,runtime:this.runtime,env:this.env(),now:()=>this.now(),healer:this.healer,steps:this,state:(this.state.qwen??={}),brain:()=>this.brain(),
   playbook:(tool,args,meta)=>this.playbook(tool,args,meta),recall:(device,code,now)=>this.recall(device,code,now),
   // Known to be down (modelHealth): the fixed rules go on at once, and nobody waits for it.
   llm:()=>this.state.model?.up===false?null:this.llmSource(),takeCall:()=>this.takeLlmCall(),fetchImpl:(url,options)=>this.fetchImpl(url,options),
   look:id=>{const c=this.state.faultContext?.[id];return c&&this.now()-c.at<LOOK_KEPT_MS?c.vision:null;},
   // What the brain saw goes where the eye keeps its own looks: the next episode of this case remembers the screen.
   saw:(id,code,vision)=>{const all=(this.state.faultContext??={}),was=all[id]?.code===code?all[id]:{op:null,ui_sig:''};all[id]={...was,at:this.now(),code,vision:{...vision,lag_s:0}};},
   findings:()=>this.state.checkup?.open||[],
   // The alerts speak for the XHS phones as a whole: one message about them, not two.
   alerted:id=>id===XHS_FLEET||!!(this.state.alerts?.[id]||this.state.heldAlerts?.[id]),escalate:problem=>this.askPerson(problem),
  };
 },
 // Tier 2: one message, never with @All, and held overnight like the others.
 async askPerson({device_id,code,summary,why,reason}){
  const text=`Crawler watcher alert (person needed): ${nameOf(device_id)}\n- ${why||'A problem that the watcher cannot mend by itself.'} [${code}]\n`+
   (reason?`  Not done automatically: ${stopped(reason)}. [${reason}]\n`:'')+`  Please: ${summary||'look at the device and at its last errors.'}`;
  if(!await this.feishu(text,{tier:'action',key:`brain:${device_id}:${code}`,source:'crawler-watcher'}))return false;
  if(!this.lastFeishuResult?.held)this.journal('Brain asked for a person',text);
  this.rememberEscalation({device:device_id,code,why:why||reason,by:'qwen4'},this.now());
  return true;
 },
 health(now){
  return buildHealthSnapshot({
   db:this.db,runtime:this.runtime,env:this.env(),brain:()=>this.brain(),powerState:id=>this.state.power?.[id]||null,
   proxyOk:id=>this.state.proxyClosed?.[id]?false:this.state.proxyCheck?.[id]?.ok??null,
   model:()=>({name:this.state.model?.served||this.llmSource()?.model,up:this.state.model?.up}),
   alerts:()=>({...this.state.heldAlerts,...this.state.alerts}),
   queue:()=>{if(!(this._queue&&now-this._queue.at<QUEUE_MS))this._queue={at:now,facts:queueFacts(this.db,now)};return this._queue.facts;},
  },now);
 },
 keepSnapshot(snapshot,now){
  const key=stateKey(snapshot),was=this._snapshot;
  if(was?.key===key&&now-was.at<SNAPSHOT_MS)return;
  // A disk that takes no file must not cost the round.
  try{writeHealthSnapshot(this,snapshot);this._snapshot={key,at:now};}catch(error){process.stderr.write(`[brain] snapshot not written: ${error.code||error.message}\n`);}
 },
 // Tier 1 on what the events and the state of the fleet show, two cases at most, and the snapshot as it is after that.
 async brainReview(now,{events=[],ask=true}={}){
  const ctx=this.brainCtx(),snapshot=this.health(now),acted=this.acted;
  let asked=0;
  if(this.healer&&ask)for(const problem of findAnomalies(ctx,snapshot,events,now)){
   if(asked>=CASES_PER_LOOK)break;
   if(!['deduped','off'].includes((await runTier1(ctx,problem,snapshot,now)).status))asked++;
  }
  this.keepSnapshot(this.acted===acted?snapshot:this.health(now),now);
 },
 async fastCycle(now=this.now()){
  this._fastAt=now;
  const events=this.fastEvents();
  await this.lookNow(events,now);
  await runTier0(this.brainCtx(),this.health(now),events,now);
  await this.brainReview(now,{events});   // of the fleet as tier 0 left it
  this.save();
 },
 // Between two steps of a round.
 async between(){
  this.save();
  if(this._onError&&this.now()-this._fastAt>=this.fastIntervalMs)try{await this.fastCycle();}catch(error){this._onError(error);}
 },

 // The quick loop goes on while an answer that can wait is waited for (the "batch" lane, up to five minutes).
 async meanwhile(work){
  let over=false;const end=work.then(()=>{over=true;},()=>{over=true;});
  while(this._onError&&!over){
   await Promise.race([end,pause(FLOOR_MS)]);
   if(!over&&this.now()-this._fastAt>=this.fastIntervalMs)await this.between();
  }
  return work;
 },

 // ---- the loops ----
 // GET /v1/events of the service. It only wakes the loop: what happened is read from the database, so a message that is
 // lost or comes twice changes nothing. Without the service the loop goes on by the clock.
 async listen(wake,signal){
  for(let wait=FLOOR_MS;!signal.aborted;wait=Math.min(wait*2,RETRY_MAX_MS)){
   const service=this.service();   // null without a token file, and never an error
   if(service)try{
    const cursor=this.db.prepare('SELECT coalesce(max(seq),0) n FROM events').get().n;
    const res=await this.fetchImpl(`${service.url.replace(/\/$/,'')}/v1/events?cursor=${cursor}&types=${TYPES}`,{headers:{Authorization:'Bearer '+service.token,Accept:'text/event-stream'},signal});
    if(!res.ok)await res.body?.cancel();
    else for await(const chunk of res.body){wait=FLOOR_MS;if(Buffer.from(chunk).includes('event: '))wake();}
   }catch{/* it restarts, or this loop ends */}
   await pause(wait,signal);
  }
 },
 // The round when its five minutes are over, the quick loop in between, until the period ends.
 async drive(onError=()=>{}){
  const end=new AbortController();
  let woken=false,wake=()=>{},round=-Infinity;
  Object.assign(this,{_onError:onError,_fastAt:this.now()});
  const listening=isTestProcess()&&!this.streamInTests?null:this.listen(()=>{woken=true;wake();},end.signal);
  try{
   while(this.now()<this.until){
    try{
     if(this.now()>=round)try{await this.cycle();}finally{round=this.now()+this.intervalMs;}
     woken=false;
     await this.fastCycle();
    }catch(error){onError(error);}
    await pause(Math.min(FLOOR_MS,Math.max(0,this.until-this.now())));
    const left=Math.min(this.fastIntervalMs-FLOOR_MS,round-this.now(),this.until-this.now());
    if(!woken&&left>0){const nap=new AbortController();wake=()=>nap.abort();await pause(left,nap.signal);wake=()=>{};}
   }
  }finally{this._onError=null;end.abort();await listening;}
 },
};
module.exports={methods,TYPES};
