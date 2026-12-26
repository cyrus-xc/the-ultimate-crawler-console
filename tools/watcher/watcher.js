'use strict';
// Crawler watcher: one of the agent-work watchers that share the local model
// (whatever hpc serves, through the proxy; never a paid API, at most LLM_PER_HOUR).
// The model runs the phones' recovery (operator.js): after a transient phone
// failure (UI observation miss, App crash, observer detach) and a 2-5 minute
// rest it decides whether the phone returns now or rests longer, and names the
// step of our code that keeps failing. Code computes the facts, sets the limits
// (FIX_PER_DAY per phone, the day's rest after three App ends), carries the
// decision out through the service's own guarded routes, and follows the fixed
// rule (return it) while the model is down. The model also explains detections
// and writes summaries, and every three hours decides what of the overall check
// (checkup.js) people should hear. Pacing, caps and requests are never changed here. Every
// other condition (login/verification, disconnection, version mismatch, three
// failures in a row, a failed or exhausted fix) is a Feishu alert with @All.
// The guard (guard.js) may also pause a phone when a fixed input-pattern rule
// fires; it never speeds anything up.
// Every phone fault also gets one passive look at the screen (vision_eye.js), and
// every recovery action is remembered and checked 2 and 15 minutes later
// (memory.js, tools/brain). Neither can loosen a limit.
// Records share one shape across watchers: agent, at, and status.json.
// Between its five-minute rounds a quick loop acts on what the service reports (fast_loop.js).
// It runs until WATCHER_UNTIL when set, otherwise permanently.
const fs=require('node:fs'),path=require('node:path');
const Database=require('better-sqlite3');
const {incidentFacts,enrichIncident,prompt:factPrompt,parseAnswer,fallback,factLine,codeScreen,reviewOf}=require('./facts');
// The watcher returns by itself exactly the phone failures the service can repair.
const {REPAIRABLE_UI_CODES:SELF_FIX,APP_ENDED_CODES,uiCode,appEnds}=require('../../service/failure_codes');
const {APP_ENDS_PER_DAY,phoneDay}=require('../../service/connection_recovery');
const {heldUntil}=require('../../service/charge_hold');
const {isTestProcess}=require('../brain/live_guard');
const {brakedDevices,xhsPhones,outLines,XHS_FLEET}=require('./brake_report');
const operator=require('./operator');
const playbook=require('./playbook');
const {runWebAuthHealthCheck}=require('./auth-health');
const {runWeeklyReflection}=require('./reflection');
const {probePhoneProxy,auditFleetProxyIsolation,NETWORK_SUSPECT_CODES}=require('./phone_proxy');
const {planDailyRhythm}=require('./behavior_planner');
const {isQuietHours,resolveChatId,formatFeishuText,recordOvernightHeld,healOvernightHeld,defaultHoldKey}=require('./feishu_policy');
const {MIN,HOUR,DAY,OFFSET,localDay,stamp,nameOf,BAD_ACCOUNT_AUTH,DETECTION}=require('./common');
const {isAuthCode}=require('../../service/auth_risk');
const config=require('../settings');

const AGENT='crawler',FIX_PER_DAY=3,WEB_FIX_PER_DAY=2,LLM_PER_HOUR=40,SAME_QUESTION_MS=10*MIN,FAST_MS=15000,ALERT_DEDUPE_MS=45*MIN;
// Out for hours, not only until the next repair (xhsPhones in brake_report.js).
const LASTING=new Set(['BRAKED','STOPPED_TODAY','FAULTED','QUARANTINED']);
const WEB_SELF_FIX=new Set(['ECONNRESET','ETIMEDOUT','ECONNREFUSED','CRAWLER_TIMEOUT','DOUYIN_WORKER_PROTOCOL','DOUYIN_READ_FAILED']);
// Feishu readers must see who decided: the local model, or the fixed rule
// while it gives no usable answer.
function explainAlert(code){
 const [kind,detail='',result]=code.split(':');
 return ({SELF_FIX_LIMIT:`stopped: the automatic fix was already used ${FIX_PER_DAY}/${FIX_PER_DAY} times today; last error ${detail}. It stays stopped until a person looks or tomorrow.`,
  SELF_FIX_FAILED:`stopped: the automatic fix did not bring it back (${detail}${result?'; the repair answered '+result:''}).`,
  FAILED_IN_ROW_3:`stopped: 3 failures in a row (${detail}); not fixed automatically.`,
  PHONE_NEEDS_REPAIR:`stopped (${detail||'unknown'}); this error is not on the automatic-fix list.`,
  PHONE_VISION_CAPTCHA:`stopped (${detail||'unknown'}): local Vision confirmed a security verification / login wall on screen. Automatic dismiss was blocked; human clearance required.`,
  CIRCUIT_OPEN:`stopped: every automatic fix for ${detail||'this failure'} failed twice within 24 hours, so none is tried again for up to 24 hours; a person needs to look.`,
  PHONE_LOCKED:'its screen is locked, and only a person can open it. Please unlock it on the phone itself; it goes back to work within 10 minutes.',
  PACING_STOPPED:`resting for the rest of the day after a platform signal (${detail}).`,
  PACING_BRAKED:`resting after a platform signal (${detail||'unknown'}); the rest ends by itself.`,
  XHS_ANDROID_EXHAUSTED:'no XHS phone can work now. The web session still reads what it can, and follows and DMs wait. A brake or a stopped day ends by itself; please look at the phones for a login, verification or restriction notice.',
  WARMUP_FAILED:`warm-up failed (${detail}).`,
  PHONE_DISCONNECTED:'not connected for 30+ minutes: the PC cannot see it over USB. Check the cable and power, and that USB is set to "File transfer" with USB debugging on (not MIDI / charging only).',
  DEVICE_FAULT:detail==='XHS_ACCOUNT_RESTRICTED'
   ?`account risk restriction (${detail}): XHS risk control (461/300011), NOT logged out — wait out clean rest and canary-verify before resuming.`
   :`platform/device fault (${detail||'unknown'}); human review or re-login needed.`,
  DEVICE_DOWN:`unavailable/quarantined (${detail||'unknown'}) for 15+ minutes.`,
  ACCOUNT_AUTH:detail==='restricted'
   ?`account auth state is restricted (platform risk restriction, NOT logged out / re-login needed); wait for clean rest and canary verification.`
   :`account auth state is ${detail||'invalid'}; human login/verification check needed.`,
  PHONE_PROXY_UNREACHABLE:`isolated phone proxy is down/unreachable (${detail||'unknown'}); XHS is blocked by Fail-Closed Kill-Switch. Check QiyunIP node/renewal or /data/adb/xhs-proxy/start.sh — skipped app restart.`,
  PROXY_FAIL_CLOSED:`kept offline on purpose: the phone proxy was restarted but its exit could not be proven (${detail||'unknown'}). The phone's firewall keeps XHS blocked and the phone rests; check the proxy node or its renewal, and the expected exit in config/phone-proxies.json.`,
  PROXY_IP_COLLISION:`fleet phone proxy IP/endpoint collision (${detail||'unknown'}): two phones share an exit IP, relay, or direct-Wi-Fi group. Isolate each phone on its own residential IP before resuming.`}[kind])||code;
}
// The same words when it fails and on every later round: a changed text is sent again.
const fixFailed=(code,result)=>'SELF_FIX_FAILED:'+code+(result?':'+result:'');
// One tool of the automatic phone fix, next to reconnect and rest. Any that did not hold twice in 24 h is taken away (memory.js).
const RECYCLE='phone.frida_recycle';
// The repair found our own observer or its forward still on the phone: what the recycle is for.
const LEFT_BEHIND=new Set(['PHONE_OBSERVER_ACTIVE','PHONE_FORWARD_ACTIVE']);
// The phone was not free, or could not be asked. Nothing was tried, so this is no failed fix: the next
// rounds ask again, three times for one failure.
const NOT_YET=new Set([...LEFT_BEHIND,'PHONE_INPUT_ACTIVE','PHONE_PROCESS_LIST_UNAVAILABLE','PHONE_IDLE_CHECK_FAILED','DEVICE_BUSY','RECOVERY_SUPERSEDED']),NOT_YET_MAX=3;

class Watcher {
 constructor({runtime,env=process.env,until=Infinity,intervalMs=5*MIN,fastIntervalMs=FAST_MS,now=Date.now,fetchImpl=fetch,startedAt,service}){
  Object.assign(this,{runtime,settings:env,until,intervalMs,fastIntervalMs,now,fetchImpl,serviceOverride:service});
  this.dir=path.join(runtime,'watcher');fs.mkdirSync(this.dir,{recursive:true,mode:0o700});
  this.stateFile=path.join(this.dir,'state.json');
  this.state={cursor:0,eventCursor:0,inputOffsets:{},alerts:{},heldAlerts:{},alertCooldowns:{},summaries:{},fixes:{},llm:[],startedAt:startedAt||now(),...this.load()};
  this.state.fixes=this.state.fixes||{};this.state.llm=this.state.llm||[];this.state.heldAlerts=this.state.heldAlerts||{};this.state.alertCooldowns=this.state.alertCooldowns||{};
  this.overnightHeldFile=path.join(this.dir,'overnight-held.json');
  this.dailySummaryFile=path.join(this.dir,'daily-summary-latest.json');
  this.lastFeishuResult=null;
  this.db=new Database(path.join(runtime,'queue.db'),{readonly:true,fileMustExist:true});
  this.db.pragma('query_only = ON');
  // The first start watches from now: history is not re-analysed.
  if(this.state.cursor===0&&!fs.existsSync(this.stateFile)){
   this.state.cursor=this.db.prepare('SELECT coalesce(max(rowid),0) n FROM attempts').get().n;
   this.state.inputOffsets=this.logSizes();
  }
  this._fastOffsets=this.logSizes();
  if(this.has('events'))this.fastEvents();
 }
 has(table){return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);}
 load(){try{return JSON.parse(fs.readFileSync(this.stateFile,'utf8'));}catch{return {};}}
 save(){fs.writeFileSync(this.stateFile+'.tmp',JSON.stringify(this.state));fs.renameSync(this.stateFile+'.tmp',this.stateFile);}
 append(name,line){fs.appendFileSync(path.join(this.dir,name),line,{mode:0o600});}
 journal(title,body){this.append('journal.md',`\n## ${stamp(this.now())} ${title}\n\n${body.trim()}\n`);}

 // ---- evidence ----
 attemptsSince(cursor){
  return this.db.prepare(`SELECT a.rowid seq,a.device_id,a.state,a.started,a.finished,a.error,json_extract(r.payload,'$.operation') op
   FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id
   WHERE a.rowid>? AND a.finished IS NOT NULL ORDER BY a.rowid`).all(cursor);
 }
 attemptsAround(device,from,to){
  return this.db.prepare(`SELECT a.started,a.finished,a.state,a.error,json_extract(r.payload,'$.operation') op FROM attempts a
   JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.device_id=? AND a.started BETWEEN ? AND ? ORDER BY a.started`).all(device,from,to);
 }
 inputs(device,from,to){
  const out=[];
  for(let day=localDay(from);day<=to;day+=DAY){
   const file=path.join(this.runtime,'input-log',new Date(day+OFFSET).toISOString().slice(0,10)+'.jsonl');
   let text;try{text=fs.readFileSync(file,'utf8');}catch{continue;}
   for(const line of text.split('\n')){if(!line)continue;let e;try{e=JSON.parse(line);}catch{continue;}if(e.device_id===device&&e.at>=from&&e.at<=to)out.push(e);}
  }
  return out;
 }
 activitiesAround(device,at){
  if(!this.has('activities'))return [];
  return this.db.prepare('SELECT id,kind,payload,state,done_at,result FROM activities WHERE device_id=? AND done_at BETWEEN ? AND ? ORDER BY done_at DESC LIMIT 10').all(device,at-30*MIN,at+2*MIN);
 }
 // Where the input logs end now: only what comes after it is new.
 logSizes(){
  const dir=path.join(this.runtime,'input-log');
  try{return Object.fromEntries(fs.readdirSync(dir).map(name=>[name,fs.statSync(path.join(dir,name)).size]));}catch{return {};}
 }
 newIncidentsFromLog(offsets=this.state.inputOffsets){
  const dir=path.join(this.runtime,'input-log'),found=[];
  let files=[];try{files=fs.readdirSync(dir).filter(f=>f.endsWith('.jsonl')).sort();}catch{return found;}
  for(const name of files){
   const file=path.join(dir,name),size=fs.statSync(file).size,offset=offsets[name]||0;
   if(size<=offset)continue;
   const fd=fs.openSync(file,'r'),buffer=Buffer.alloc(size-offset);fs.readSync(fd,buffer,0,buffer.length,offset);fs.closeSync(fd);
   const text=buffer.toString('utf8'),complete=text.lastIndexOf('\n')+1;
   for(const line of text.slice(0,complete).split('\n')){if(!line)continue;try{const e=JSON.parse(line);if(e.kind==='ui_blocked'||e.kind==='dialog_dismissed')found.push(e);}catch{}}
   offsets[name]=offset+Buffer.byteLength(text.slice(0,complete));
  }
  return found;
 }
 sequence(device,at){
  const from=at-30*MIN,attempts=this.attemptsAround(device,from,at+MIN),inputs=this.inputs(device,from,at+MIN);
  const kinds={};for(const e of inputs)kinds[e.kind]=(kinds[e.kind]||0)+1;
  const gaps=[];for(let i=1;i<attempts.length;i++)if(attempts[i-1].finished)gaps.push(Math.round((attempts[i].started-attempts[i-1].finished)/1000));
  const pacing=this.has('device_pacing')?this.db.prepare('SELECT * FROM device_pacing WHERE device_id=?').get(device)||null:null;
  return {window_min:30,items:attempts.map(a=>({t:Math.round((a.started-at)/1000),op:a.op,secs:a.finished?Math.round((a.finished-a.started)/1000):null,state:a.state,code:a.error?JSON.parse(a.error).code:null})),
   gaps_s:gaps,input_counts:kinds,last_inputs:inputs.slice(-40).map(e=>({t:Math.round((e.at-at)/1000),kind:e.kind,v:e.values||e.target||e.dialog||e.overlay})),
   pacing:pacing&&{count_today:pacing.count,burst_left:pacing.burst_left,slowed:pacing.slow_until>at,last_brake_at:pacing.last_brake_at}};
 }

 // ---- local model ----
 llmSource(){return config.localModel(this.settings);}
 // The model is shared with other agent work; keep this watcher's share small.
 takeLlmCall(){
  const now=this.now();this.state.llm=this.state.llm.filter(t=>t>now-HOUR);
  return this.state.llm.length<LLM_PER_HOUR&&!!this.state.llm.push(now);
 }
 // The same question about a device and its code within ten minutes gets the answer that is there.
 async askOnce(key,ask){
  const kept=(this.state.llmDedupe??={}),now=this.now();
  for(const [k,e] of Object.entries(kept))if(now-e.at>=SAME_QUESTION_MS)delete kept[k];
  return (kept[key]??={at:now,answer:await ask()}).answer;
 }
 // Lane "interactive" goes first at the proxy. What can wait (summaries, reflection, the day's rhythm) asks for "batch".
 async ask(system,user,{maxTokens=600,timeoutMs=300000,lane='interactive'}={}){
  const source=this.llmSource();if(!source||!this.takeLlmCall())return null;
  const started=Date.now();
  try{
   const request=this.fetchImpl(source.base_url.replace(/\/$/,'')+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json','X-LLM-Lane':lane},
    // Reasoning per sources.json ('none' by default): the qwen3.8 served on 12-04
    // spent 400+ tokens thinking even at 'low', leaving these short budgets empty.
    body:JSON.stringify({model:source.model,temperature:0.2,max_tokens:maxTokens,reasoning_effort:source.reasoning_effort||'none',messages:[{role:'system',content:system},{role:'user',content:user}]}),
    signal:AbortSignal.timeout(timeoutMs)});
   const res=await (lane==='batch'?this.meanwhile(request):request);
   if(!res.ok){process.stderr.write(`[watcher-llm] HTTP ${res.status} (${Date.now()-started}ms)\n`);return null;}
   const body=await res.json();
   return String(body.choices?.[0]?.message?.content||'').trim()||null;
  }catch(err){process.stderr.write(`[watcher-llm] failed (${Date.now()-started}ms): ${err?.name||'Error'}: ${err?.message||err}\n`);return null;}
 }

 // ---- Feishu ----
 env(){return this.settings||{};}
 alertCooldownKey(deviceId,code){return `${deviceId}|${String(code||'UNKNOWN')}`;}
 isAlertCoolingDown(deviceId,code,now=this.now()){
  const map=(this.state.alertCooldowns??={});
  for(const [k,ts] of Object.entries(map))if(now-ts>=DAY)delete map[k];
  const last=map[this.alertCooldownKey(deviceId,code)];
  return Number.isFinite(last)&&now-last<ALERT_DEDUPE_MS;
 }
 markAlertSent(deviceId,code,now=this.now()){
  (this.state.alertCooldowns??={})[this.alertCooldownKey(deviceId,code)]=now;
 }
 async feishu(text,{tier='action',all=false,key=null,source='crawler-watcher',alreadyJournaled=false}={}){
  const normTier=tier==='infra'?'infra':'action';
  const env=this.env(),now=this.now();
  const chatId=resolveChatId(normTier,env);
  if(normTier==='infra'&&!chatId){
   if(!alreadyJournaled)this.journal('Infra notice',String(text||''));
   this.lastFeishuResult={sent:false,held:false,dropped:'no_infra_chat',tier:normTier,chatId:null};
   return true;
  }
  if(isQuietHours(now,env)){
   const holdKey=key||defaultHoldKey(source,text);
   const rec=recordOvernightHeld(this.overnightHeldFile,{key:holdKey,source,tier:normTier,text:String(text||'')},now);
   if(rec.added&&!alreadyJournaled)this.journal(`Overnight held (${normTier})`,`[${holdKey}] ${String(text||'')}`);
   this.lastFeishuResult={sent:false,held:true,dropped:'quiet_hours',tier:normTier,chatId,key:holdKey};
   return true;
  }
  const secret=env.FEISHU_APP_SECRET||env.PIPELINE_AGENT_APP_SECRET;
  if(!env.FEISHU_APP_ID||!secret||!chatId){
   this.lastFeishuResult={sent:false,held:false,dropped:'unconfigured',tier:normTier,chatId};
   return false;
  }
  try{
   const O='https://open.feishu.cn/open-apis';
   const t=await (await this.fetchImpl(O+'/auth/v3/tenant_access_token/internal',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({app_id:env.FEISHU_APP_ID,app_secret:secret}),signal:AbortSignal.timeout(15000)})).json();
   if(!t.tenant_access_token){this.lastFeishuResult={sent:false,held:false,dropped:'token_failed',tier:normTier,chatId};return false;}
   const content={text:formatFeishuText(text,{all},env)};
   const r=await (await this.fetchImpl(O+'/im/v1/messages?receive_id_type=chat_id',{method:'POST',headers:{Authorization:'Bearer '+t.tenant_access_token,'Content-Type':'application/json'},
    body:JSON.stringify({receive_id:chatId,msg_type:'text',content:JSON.stringify(content)}),signal:AbortSignal.timeout(15000)})).json();
   const ok=r.code===0;
   this.lastFeishuResult={sent:ok,held:false,dropped:ok?null:'api_error',tier:normTier,chatId};
   return ok;
  }catch{
   this.lastFeishuResult={sent:false,held:false,dropped:'fetch_error',tier:normTier,chatId};
   return false;
  }
 }

 // ---- crawler service (the self-fix uses only its guarded repair route) ----
 service(){
  if(this.serviceOverride)return this.serviceOverride;
  return config.service(this.env());
 }
 webFixPlan(d,now){
  if(d.kind!=='web'||d.health!=='unavailable'||d.quarantined)return null;
  if(this.has('accounts')){
   const acc=this.db.prepare('SELECT auth_state FROM accounts WHERE device_id=?').get(d.id);
   if(acc&&BAD_ACCOUNT_AUTH.has(acc.auth_state))return null;
  }
  const last=this.db.prepare("SELECT rowid seq,state,error FROM attempts WHERE device_id=? AND finished IS NOT NULL AND NOT (state='failed' AND coalesce(json_extract(error,'$.scope'),'')='item') ORDER BY rowid DESC LIMIT 1").get(d.id);
  if(!last||last.state!=='failed')return null;
  let code=null;try{code=JSON.parse(last.error)?.code||null;}catch{}
  if(!code||!WEB_SELF_FIX.has(code)||DETECTION.has(code))return null;
  const day=localDay(now),prev=this.state.webFixes?.[d.id],fixes=prev&&prev.day===day?prev:{day,n:0,lastSeq:0};
  if(fixes.lastSeq===last.seq||fixes.n>=WEB_FIX_PER_DAY)return null;
  return {seq:last.seq,code,fixes};
 }
 // Decide for one unavailable phone: rest, fix now, or alert a person.
 fixPlan(d,now){
  // A failure of one keyword/profile (scope "item") says nothing about the
  // phone, so it neither counts toward three in a row nor hides a phone fault.
  const rows=this.db.prepare("SELECT rowid seq,state,error,finished FROM attempts WHERE device_id=? AND finished IS NOT NULL AND NOT (state='failed' AND coalesce(json_extract(error,'$.scope'),'')='item') ORDER BY rowid DESC LIMIT 3").all(d.id);
  const last=rows[0];if(!last||last.state!=='failed')return {alert:'PHONE_NEEDS_REPAIR'};
  let code=null,ended=false;try{const e=JSON.parse(last.error);code=uiCode(e);ended=APP_ENDED_CODES.has(code);}catch{}
  // User's rule, 12-07: an App that ended three times rests the phone until
  // 05:00. The service kept it, but this faster path returned the phone anyway.
  if(ended&&appEnds(this.db,d.id,phoneDay(now))>=APP_ENDS_PER_DAY)return {dayRest:code};
  // `locked`: found so by the read itself, or by the repair after another failure.
  if(code==='PHONE_LOCKED'||this.state.fixes[d.id]?.lockedSeq===last.seq)return {locked:true};
  const ask=code&&!DETECTION.has(code)?last.seq:null;   // the model explains our own failures, never a platform signal
  if(!SELF_FIX.has(code))return {alert:'PHONE_NEEDS_REPAIR:'+(code||'UNKNOWN'),ask};
  if(rows.length===3&&rows.every(r=>r.state==='failed'))return {alert:'FAILED_IN_ROW_3:'+code,ask};
  const day=localDay(now),fixes=this.state.fixes[d.id]?.day===day?this.state.fixes[d.id]:{day,n:0};
  if(fixes.lastSeq===last.seq)return {alert:fixFailed(code,fixes.lastResult),ask};
  if(fixes.n>=FIX_PER_DAY)return {alert:'SELF_FIX_LIMIT:'+code,ask};
  const rest=2*MIN+(last.seq%181)*1000;   // a 2-5 minute rest, stable per incident
  if(now-last.finished<rest)return {wait:true};
  return {fix:{seq:last.seq,code,fixes}};
 }
 // The model's decision for one stopped phone, or null when it gives none.
 async auditProxyIsolation({config=null,resolveExit=null,asnSeverity=undefined}={}){return auditFleetProxyIsolation(config,{db:this.db,resolveExit,asnSeverity,now:this.now()});}
 async checkPhoneProxy(d,now,{code=null,force=false}={}){
  if(!force&&!this.proxyProbe&&process.env.NODE_TEST_CONTEXT)return null;
  if(force&&code&&!NETWORK_SUSPECT_CODES.has(code))return null;
  const probe=this.proxyProbe||(process.env.NODE_TEST_CONTEXT?null:probePhoneProxy);
  if(!probe)return null;
  const store=(this.state.proxyCheck??={});
  const prev=store[d.id];
  if(!force&&prev&&now-prev.at<15*MIN)return prev.ok?{ok:true,sustained:false}:{ok:false,reason:prev.reason,sustained:(prev.streak||0)>=2};
  let res;try{res=await probe(d.id);}catch{return null;}
  if(!res||!res.configured)return null;
  const streak=res.ok?0:(prev?.streak||0)+1;
  store[d.id]={at:now,ok:res.ok,reason:res.reason||null,streak};
  return {...res,sustained:streak>=2};
 }
 async decide(d,seq,now,options,reconnectsToday=0){
  const facts=operator.caseFacts(this.db,{device:d.id,seq,now,reconnectsToday,reconnectLimit:FIX_PER_DAY});
  const memory=this.recall(d.id,facts.failure,now);
  const {system,user}=operator.prompt(facts,options,this.playbookContext(),memory);
  const decision=operator.parseDecision(await this.ask(system,user,{maxTokens:400,timeoutMs:60000}),options,facts);
  this.append('operator.jsonl',JSON.stringify({agent:AGENT,at:now,device:d.id,seq,options,facts,memory,decision,by:decision?this.state.model?.served||'local':'rule'})+'\n');
  // A failure that keeps coming back needs our code changed, not another
  // return: the request is kept once a week per failure and operation.
  if(decision?.code_change){
   if(this.codeAsked(now,facts.failure,facts.during))decision.code_change=null;
   else this.codeRequest(now,{device:d.id,seq,failure:facts.failure,op:facts.during,request:decision.code_change,times:facts.same_failure_before_14_days.times+1});
  }
  return decision;
 }
 codeAsked(now,failure,op){return now-(this.state.codeRequests?.[failure+':'+op]??-Infinity)<7*DAY;}
 codeRequest(now,request){
  (this.state.codeRequests??={})[request.failure+':'+request.op]=now;
  this.append('code-requests.jsonl',JSON.stringify({agent:AGENT,at:now,...request})+'\n');
 }
 playbookContext(){return playbook.loadContext({runtime:this.runtime});}
 get modelName(){return operator.modelName(this.state.model?.served);}
 phoneTools(d,code,now){return this.allowedTools(d.id,code,['reconnect',...(this.healer&&code.startsWith('OBSERVER_')?[RECYCLE]:[]),...(this.guard?['rest']:[])],now);}
 // A locked phone waits for a person, who hears of it at once. Every round asks the phone again; that needs
 // no model and uses up no fix.
 async stillLocked(d){
  let r=await this.repair(d.id);
  if(LEFT_BEHIND.has(r.code)&&(await this.playbook(RECYCLE,{serial:d.serial},{code:'PHONE_LOCKED',why:r.code,by:'rule'})).ok)r=await this.repair(d.id);
  if(!r.ok)return true;
  this.journal(`Unlocked · ${d.id}`,'- Back to work');
  await this.feishu(`Crawler: ${nameOf(d.id)} is unlocked and back to work.`,{tier:'infra',key:'unlocked:'+d.id,source:'crawler-watcher',alreadyJournaled:true});
  return false;
 }
 async selfFix(d,plan,now){
  const {seq,code,fixes}=plan,options=this.phoneTools(d,code,now);
  if(!options.length)return 'circuit_open';
  const decision=await this.decide(d,seq,now,options,fixes.n);
  const action=decision?.action||options[0];   // the fixed rule: return it, unless that is blocked
  let minutes=0,restError=null;
  if(action==='rest'){
   const [lo,hi]=operator.REST_MIN,r=await this.guard.rest(d.id,lo+seq%(hi-lo+1),['OPERATOR_REST'],now);
   if(r.ok)minutes=r.minutes;else restError=r.code;
  }
  // A rest that could not start would be a plain reconnect, which may be blocked.
  let tool=minutes?'rest':action===RECYCLE?RECYCLE:'reconnect';
  if(!options.includes(tool))return 'circuit_open';
  // The recycle keeps its own episode; the return after it is not a second action.
  const recycle=(why,by)=>this.playbook(RECYCLE,{serial:d.serial},{code,seq,why,by});
  let recycleError=null;
  if(tool===RECYCLE){
   const r=await recycle(decision?.why,decision?this.state.model?.served||'local':'rule');
   if(!r.ok){
    if(!options.includes('reconnect'))return 'circuit_open';
    tool='reconnect';recycleError=r.code;
   }
  }
  let result=await this.repair(d.id);
  if(!result.ok&&result.code==='REPAIR_UNREACHABLE'){
   const waitMs=this.repairRetryMs??5000;
   if(waitMs>0)await new Promise(r=>setTimeout(r,waitMs));
   result=await this.repair(d.id);
  }
  if(LEFT_BEHIND.has(result.code)&&tool!==RECYCLE&&(await recycle(result.code,'rule')).ok)result=await this.repair(d.id);
  if(result.code==='PHONE_LOCKED'){this.state.fixes[d.id]={...fixes,lockedSeq:seq};return 'locked';}
  const unreachable=result.code==='REPAIR_UNREACHABLE',waits=fixes.waitSeq===seq?fixes.waits:0;
  if(unreachable||NOT_YET.has(result.code)&&waits<NOT_YET_MAX){
   if(!unreachable)this.state.fixes[d.id]={...fixes,waitSeq:seq,waits:waits+1};
   this.journal(`Auto-fix postponed · ${d.id}`,`- Cause ${code}\n- ${unreachable?'The crawler service did not answer':'The phone was not free yet'} (${result.code}); retried next cycle (still ${fixes.n}/${FIX_PER_DAY} today)`);
   return 'deferred';
  }
  this.state.fixes[d.id]={day:fixes.day,n:fixes.n+1,lastSeq:seq,lastResult:result.ok?'repaired':result.code};
  this.save();
  const record={agent:AGENT,at:this.now(),device:d.id,self_fix:code,ok:result.ok,result:result.code||'ready',fixes_today:fixes.n+1,
   decided_by:decision?'model':'rule',action,rest_min:minutes,...(restError?{rest_error:restError}:{}),...(recycleError?{recycle_error:recycleError}:{})};
  this.append('digests.jsonl',JSON.stringify(record)+'\n');
  if(tool!==RECYCLE)this.rememberAction({device:d.id,code,tool,seq,args:minutes?{minutes}:{},why:decision?.why,by:decision?this.state.model?.served||'local':'rule',ok:result.ok,result:record.result,restMin:minutes},now);
  this.journal(`Auto-fix ${result.ok?'succeeded':'failed'} · ${d.id}`,`- Cause ${code}\n- Decision (${decision?this.modelName:'fixed rule, no model answer'}): ${decision?`${decision.action}. ${decision.why}`:action}${minutes?` (rest ${minutes} min)`:''}\n${decision?.code_change?`- Code change requested: ${decision.code_change}\n`:''}- Result ${record.result}, ${record.fixes_today}/${FIX_PER_DAY} today`);
  await this.feishu(`Crawler auto-fix by ${decision?this.modelName:'the fixed rule (the local model gave no usable answer)'}: ${nameOf(d.id)} after ${code} -> `+
   `${!result.ok?'still down: '+record.result:minutes?`rests ${minutes} min, then back to work`:'back to work'} (${record.fixes_today}/${FIX_PER_DAY} today)`+
   (decision?`\nWhy: ${decision.why}`:'')+(decision?.code_change?`\nOur code to look at: ${decision.code_change}`:''),
   {tier:'infra',key:`autofix:${d.id}:${code}`,source:'crawler-watcher',alreadyJournaled:true});
  return result.ok;
 }
 async selfFixWeb(d,plan,now){
  const {seq,code,fixes}=plan,RESTART='device.recover_web_session';
  // The second time in a day a reset was not enough: the session's worker is restarted.
  const restart=this.healer&&fixes.n>0?await this.playbook(RESTART,{device_id:d.id,mode:'worker_restart'},{code,seq}):null;
  if(!restart?.ok&&!this.allowedTools(d.id,code,['recover_web'],now).length)return 'circuit_open';
  let result=restart?.ok?restart:await this.recoverWeb(d.id,code);
  if(!result.ok&&result.code==='REPAIR_UNREACHABLE'){
   const waitMs=this.repairRetryMs??5000;
   if(waitMs>0)await new Promise(r=>setTimeout(r,waitMs));
   result=await this.recoverWeb(d.id,code);
  }
  if(!result.ok&&result.code==='REPAIR_UNREACHABLE'){
   this.journal(`Web auto-fix postponed · ${d.id}`,`- Cause ${code}\n- The crawler service did not answer (REPAIR_UNREACHABLE); retried next cycle (still ${fixes.n}/${WEB_FIX_PER_DAY} today)`);
   return 'deferred';
  }
  const store=(this.state.webFixes??={});
  store[d.id]={day:fixes.day,n:fixes.n+1,lastSeq:seq,lastResult:result.ok?'recovered':result.code};
  this.save();
  const record={agent:AGENT,at:this.now(),device:d.id,self_fix:code,ok:result.ok,result:result.code||'ready',fixes_today:fixes.n+1,decided_by:'rule',action:'recover_web',...(restart?.ok?{worker_restarted:true}:{})};
  this.append('digests.jsonl',JSON.stringify(record)+'\n');
  if(!restart?.ok)this.rememberAction({device:d.id,code,tool:'recover_web',seq,ok:result.ok,result:record.result},now);
  this.journal(`Web auto-fix ${result.ok?'succeeded':'failed'} · ${d.id}`,`- Cause ${code} (transient, not an auth fault)\n- Result ${record.result}, ${record.fixes_today}/${WEB_FIX_PER_DAY} today`);
  await this.feishu(`Crawler auto-fix (web transient): ${nameOf(d.id)} after ${code} -> ${result.ok?'back to work':'still down: '+record.result} (${record.fixes_today}/${WEB_FIX_PER_DAY} today)`,
   {tier:'infra',key:`autofix-web:${d.id}:${code}`,source:'crawler-watcher',alreadyJournaled:true});
  return result.ok;
 }

 // Told once a day; the service returns the phone after 05:00.
 async dayRest(d,code,now){
  const told=(this.state.dayRest??={}),day=phoneDay(now);
  if(told[d.id]===day)return;
  this.journal(`Rest for the day · ${d.id}`,`- The App ended ${APP_ENDS_PER_DAY} times today (last ${code}); rests until 05:00`);
  if(await this.feishu(`Crawler: ${nameOf(d.id)} rests until 05:00. The XHS App ended ${APP_ENDS_PER_DAY} times under it today (last ${code}), and the rule is to leave the phone alone for the day.`,{tier:'infra',key:`dayrest:${d.id}:${day}`,source:'crawler-watcher',alreadyJournaled:true}))told[d.id]=day;
 }

 // ---- cycle ----
 async alerts(now,{incidentContext={}}={}){
  const day=localDay(now),wanted={},explain={};
  for(const d of this.db.prepare("SELECT id,serial,health,quarantined,faults FROM devices WHERE kind='android'").all()){
   const codes=[];
   let faults={};try{faults=JSON.parse(d.faults||'{}');}catch{}
   if(d.health==='unavailable'&&!d.quarantined){
    const plan=Object.keys(faults).length?{alert:'PHONE_NEEDS_REPAIR:'+Object.values(faults)[0]}:this.fixPlan(d,now);
    if(plan.alert){codes.push(plan.alert);if(plan.ask)explain[d.id]={d,seq:plan.ask};}
    else if(plan.dayRest)await this.dayRest(d,plan.dayRest,now);
    else if(plan.locked){if(await this.stillLocked(d))codes.push('PHONE_LOCKED');}
    else if(plan.fix&&!this.phoneTools(d,plan.fix.code,now).length)codes.push('CIRCUIT_OPEN:'+plan.fix.code);
    else if(plan.fix){
    const down=await this.proxyAlert(d,{...await this.checkPhoneProxy(d,now,{code:plan.fix.code,force:true})||{ok:true},sustained:true},now);
    if(down)codes.push(down);
    else{
     const vt=await this.triageIncidentVision(d,plan.fix.code,now);
     if(vt?.class==='security_captcha')codes.push('PHONE_VISION_CAPTCHA:'+plan.fix.code);
     else{
      let dr=null;
      if(vt?.class==='harmless_popup'&&(vt.dismiss_label||vt.dismiss_box)&&this.allowedTools(d.id,plan.fix.code,['vision_dismiss'],now).length){
       dr=await this.dismissVisionPopup(d,plan.fix.code,vt,now);
       // Only a real tap is an action to remember; a refused or missing target did nothing.
       if(dr?.action==='tap_node'||dr?.action==='tap_box')this.rememberAction({device:d.id,code:plan.fix.code,tool:'vision_dismiss',seq:plan.fix.seq,args:{label:dr.tapped_label||null},why:vt.reason,by:'vision',ok:!!dr.dismissed,result:dr.dismissed?'dismissed':'screen_unchanged'},now);
      }
      if(dr?.guard_blocked)codes.push('PHONE_VISION_CAPTCHA:'+plan.fix.code);
      else{
       const r=await this.selfFix(d,plan.fix,now);
       if(r===false){codes.push(fixFailed(plan.fix.code,this.state.fixes[d.id]?.lastResult));explain[d.id]={d,seq:plan.fix.seq};}
       else if(r==='circuit_open')codes.push('CIRCUIT_OPEN:'+plan.fix.code);
       else if(r==='locked')codes.push('PHONE_LOCKED');
      }
     }
    }
   }
   }else if(Object.keys(faults).length){
    const authVal=Object.values(faults).find(isAuthCode);
    if(!d.quarantined||authVal)codes.push('DEVICE_FAULT:'+(authVal||Object.values(faults)[0]));
   }
   // Not seen by adb at all (unplugged, off, or USB switched away from file
   // transfer: the OPPO came back as a MIDI device 12-02 23:28 and sat silent
   // for 10 hours). No code fix exists, so after 30 min a person is asked.
   const gone=(this.state.disconnected??={});
   // A charge hold took it off USB on purpose and brings it back (service/charge_hold.js).
   if(d.health==='disconnected'&&!heldUntil(this.db,d.id,now)){gone[d.id]??=now;if(now-gone[d.id]>=30*60e3)codes.push('PHONE_DISCONNECTED');}
   else delete gone[d.id];
   const p=this.has('device_pacing')?this.db.prepare('SELECT stopped_day,reason FROM device_pacing WHERE device_id=?').get(d.id):null;
   if(p&&p.stopped_day===day)codes.push('PACING_STOPPED:'+(p.reason||'UNKNOWN'));
   const w=this.has('phone_warmup')?this.db.prepare("SELECT state,error FROM phone_warmup WHERE device_id=? AND day=?").get(d.id,day):null;
   if(w?.state==='failed')codes.push('WARMUP_FAILED:'+(w.error||'UNKNOWN'));
   if(!codes.some(c=>c.includes('PROXY'))){
    const down=await this.proxyAlert(d,d.health==='ready'&&!d.quarantined?await this.checkPhoneProxy(d,now,{force:false}):null,now);
    if(down)codes.push(down);
   }
   if(codes.length)wanted[d.id]=codes.join(',');
  }
  // Non-android devices (web & headless) and v7 accounts table monitoring
  const downSince=(this.state.nonAndroidDown??={});
  for(const d of this.db.prepare("SELECT id,kind,health,quarantined,faults FROM devices WHERE kind IN ('web','headless')").all()){
   let faults={};try{faults=JSON.parse(d.faults||'{}');}catch{}
   const faultVals=Object.values(faults);
   if(faultVals.length){wanted[d.id]='DEVICE_FAULT:'+faultVals[0];delete downSince[d.id];}
   else if(d.quarantined||d.health!=='ready'){
    const wplan=this.webFixPlan(d,now);
    const fixed=wplan?await this.selfFixWeb(d,wplan,now):false;
    if(fixed===true){delete downSince[d.id];}
    else if(fixed!=='deferred'){
     downSince[d.id]??=now;
     if(now-downSince[d.id]>=15*MIN)wanted[d.id]='DEVICE_DOWN:'+(d.quarantined?'quarantined':d.health);
    }
   }else delete downSince[d.id];
  }
  if(this.has('accounts')){
   for(const acc of this.db.prepare('SELECT id,device_id,auth_state FROM accounts').all()){
    if(!BAD_ACCOUNT_AUTH.has(acc.auth_state))continue;
    if(acc.device_id&&wanted[acc.device_id])continue;
    wanted[acc.device_id||acc.id]='ACCOUNT_AUTH:'+acc.auth_state;
   }
  }
  // A brake alerts nobody, because it ends by itself. With every XHS phone out it is one message for all of them.
  const phones=xhsPhones(this.db,now);
  if(phones.length&&phones.every(p=>p.out&&(wanted[p.id]||LASTING.has(p.out)))&&phones.some(p=>!wanted[p.id]))wanted[XHS_FLEET]='XHS_ANDROID_EXHAUSTED';
  const held=(this.state.heldAlerts??={});
  const quiet=isQuietHours(now,this.env());
  // Phones lost in the same round have one cause, the hub or its power: one message for all of them.
  const since=this.state.disconnected||{},sameCause=id=>wanted[id]!=='PHONE_DISCONNECTED'?[id]:Object.keys(wanted).filter(x=>wanted[x]===wanted[id]&&since[x]===since[id]);
  for(const [id,value] of Object.entries(wanted)){
   if(this.state.alerts[id]===value)continue;
   if(quiet&&held[id]===value)continue;
   const ids=sameCause(id);
   const [firstKind,firstDetail]=value.split(',')[0].split(':');
   const dedupeCode=/^[A-Z][A-Z_]{3,}$/.test(firstDetail||'')?firstDetail:firstKind;
   if(ids.every(each=>this.isAlertCoolingDown(each,dedupeCode,now))){
    this.journal(`Alert deduped (45m cooldown) · ${ids.join(',')}`,`- Suppressed duplicate Feishu alert for ${dedupeCode} [${value}]`);
    for(const each of ids){this.state.alerts[each]=value;delete held[each];}
    continue;
   }
   const lines=value.split(',').map(c=>`- ${explainAlert(c)} [${c}]`).join('\n')+(ids.length>1?'\n- They went at the same time: look at the USB hub, its power supply and its cable first.':'')+(id===XHS_FLEET?'\n'+outLines(this.db,now,nameOf).join('\n'):'');
   const x=explain[id],decision=x?await this.decide(x.d,x.seq,now,['person'],this.state.fixes[id]?.day===day?this.state.fixes[id].n:0):null;
   const reading=decision?`\n${this.modelName}: ${decision.why}`+(decision.code_change?`\nOur code to look at: ${decision.code_change}`:''):'';
   const incNote=incidentContext[id]?.detailBlock?`\n${incidentContext[id].detailBlock}`:'';
   this.lastFeishuResult=null;
   const told=held[id]===value;   // held overnight and only now sent: the same request for a person
   if(await this.feishu(`Crawler watcher alert (person needed): ${ids.map(nameOf).join(', ')}\n${lines}${reading}${incNote}`,{tier:'action',all:id!==XHS_FLEET,key:`alert:${ids.join('+')}:${value}`,source:'crawler-watcher'})){
    for(const each of ids)if(this.lastFeishuResult?.held)held[each]=value;
    else{this.state.alerts[each]=value;delete held[each];this.markAlertSent(each,dedupeCode,now);}
    if(!told)for(const each of ids){
     const [kind,detail]=value.split(',')[0].split(':'),inc=incidentContext[id];
     this.rememberEscalation({device:each,code:/^[A-Z][A-Z_]{3,}$/.test(detail||'')?detail:kind,op:inc?.incident.op||null,why:decision?.why||inc?.analysis.why||null,by:decision?this.state.model?.served||'local':'rule'},now);
    }
   }
  }
  for(const id of Object.keys(this.state.alerts))if(!wanted[id])delete this.state.alerts[id];
  for(const id of Object.keys(held))if(!wanted[id])delete held[id];
 }
 async incidents(now,{deferAlert=false}={}){
  const attempts=this.attemptsSince(this.state.cursor),found=[];
  for(const a of attempts){
   this.state.cursor=Math.max(this.state.cursor,a.seq);this.save();
   let error={};try{error=a.error?JSON.parse(a.error):{};}catch{}
   const code=error.code||null;
   this.append('digests.jsonl',JSON.stringify({agent:AGENT,at:a.finished,device:a.device_id,op:a.op,secs:Math.round((a.finished-a.started)/1000),state:a.state,code})+'\n');
   if(a.state==='failed'&&error.scope!=='item')this.queueVisionFault({at:a.finished,device:a.device_id,code:uiCode(error),op:a.op,labels:error.diagnostics?.ui_labels,source:'attempt'});
   // Screen text captured by the phone adapter when the platform objected.
   if(code&&DETECTION.has(code))found.push({at:a.finished,device:a.device_id,code,op:a.op,labels:error.diagnostics?.ui_labels});
  }
  const misses={};
  for(const e of this.newIncidentsFromLog())if(e.kind==='ui_blocked'){misses[e.device_id]='UI_BLOCKED';found.push({at:e.at,device:e.device_id,code:'UI_BLOCKED',overlay:e.overlay,panel:e.panel,loading:e.loading,end:e.end,lists:e.lists,labels:e.labels});}
  else this.append('digests.jsonl',JSON.stringify({agent:AGENT,at:e.at,device:e.device_id,dialog:e.dialog})+'\n');
  for(const e of this.newEvents()){
   // A notice the phone acknowledged, or a lost web login outside collection.
   const near=found.some(f=>f.device===e.device_id&&Math.abs(f.at-e.at)<2*MIN);
   // A follow, DM or post that failed: its event comes before the login_required it may raise.
   if(e.type==='activity.failed'){
    this.queueVisionFault({at:e.at,device:e.device_id,code:e.code,op:'activity.'+e.kind,source:'activity'});
    if(DETECTION.has(e.code)&&!near)found.push({at:e.at,device:e.device_id,code:e.code,op:'activity.'+e.kind});
    continue;
   }
   if(e.type==='device.incident'&&e.kind==='control_miss')misses[e.device_id]=e.reason||'CONTROL_MISS';
   else if(e.type==='device.incident'&&e.kind==='dialog_dismissed'&&e.dialog==='xhs_notice')found.push({at:e.at,device:e.device_id,code:'XHS_NOTICE',labels:e.labels});
   else if(e.type==='device.login_required'&&!near)found.push({at:e.at,device:e.device_id,code:e.code||'LOGIN_REQUIRED'});
   else if(e.type==='discovery.failed'&&DETECTION.has(e.code)&&!near)found.push({at:e.at,device:e.device_id,code:e.code,op:e.operation||'discovery',labels:e.ui_labels});
  }
  for(const [i,f] of found.entries()){
   found[i]=enrichIncident(f,{activities:this.activitiesAround(f.device,f.at),inputs:this.inputs(f.device,f.at-30*MIN,f.at+MIN)});
   this.queueVisionFault({...found[i],source:'incident'});
  }
  this.save();
  await this.inspectFaults(now);await this.lookAtMisses(misses,now);
  const collected=[],byDevice={};
  for(const incident of found){
   const seq=this.sequence(incident.device,incident.at),seen=this.faultContextOf(incident.device,incident.code,now);
   if(seen&&Math.abs(seen.at-incident.at)<2*MIN)incident.vision=seen.vision;
   const record={agent:AGENT,...incident,sequence:seq};
   // Code first: facts, candidate causes, confidence. The model only picks a
   // candidate (or "unknown") and words it; out-of-bounds answers are dropped.
   const result=incidentFacts(incident,seq,this.inputs(incident.device,incident.at-30*MIN,incident.at+MIN),this.pacingContext(incident.device,seq,incident.at));
   const {system,user}=factPrompt(incident,result,this.reviewedIncidents(),this.recall(incident.device,incident.code,now));
   const picked=parseAnswer(await this.askOnce(incident.device+'|'+incident.code,()=>this.ask(system,user,{maxTokens:300})),result);
   const analysis=picked?{...picked,by:'model'}:fallback(result);
   analysis.screen=codeScreen(result.facts)||analysis.screen;
   const review=reviewOf(analysis.cause,incident.device);
   record.facts=result.facts;record.candidates=result.candidates;record.confidence=result.confidence;record.analysis=analysis;
   this.append('incidents.jsonl',JSON.stringify(record)+'\n');
   const screen=incident.labels?.length?incident.labels.slice(0,12).join(' | '):'';
   const causeLine=`${analysis.cause}: ${analysis.why} (confidence ${result.confidence}, set by rule; cause picked by ${analysis.by==='model'?'the local model from code-checked candidates':'code, local model unavailable or out of bounds'})`;
   this.journal(`Detection ${incident.code} · ${incident.device} · ${incident.op||''}`,
    `- Meaning: ${result.facts.meaning||'-'}\n- Facts (code): ${factLine(result.facts)}\n`+(incident.overlay?`- Overlay: ${incident.overlay}\n`:'')+(screen?`- Screen: ${screen}\n`:'')+
    `- Candidates: ${result.candidates.map(c=>c.id).join(', ')||'none'}\n- Cause: ${causeLine}\n- Value to review: ${review||'none'}`);
   const detailBlock=[
    result.facts.meaning?`Meaning: ${result.facts.meaning}`:null,
    analysis.screen?`Screen: ${analysis.screen}`:screen?`Screen: ${screen}`:null,
    `Facts (code): ${factLine(result.facts)}`,
    `Likely cause: ${causeLine}`,
    `Value to review: ${review||'none (nothing in our pacing explains it)'}. Nothing was changed automatically.`
   ].filter(Boolean).join('\n');
   const entry={incident,detailBlock,analysis};
   collected.push(entry);
   byDevice[incident.device]=entry;
  }
  if(!deferAlert)await this.dispatchIncidents(collected);
  return {collected,byDevice};
 }
 async dispatchIncidents(collected){
  const sentInBatch=new Set();
  for(const {incident,detailBlock,analysis} of collected||[]){
   const dev=incident.device;
   // Consolidate into 1 P0 alert per device: if alerts() already sent or held a person-needed alert for this device, suppress duplicate Crawler interruption.
   if(this.state.alerts?.[dev]||this.state.heldAlerts?.[dev])continue;
   const dedupKey=`${dev}:${incident.code}`;
   if(sentInBatch.has(dedupKey))continue;
   sentInBatch.add(dedupKey);
   const nowTs=this.now();
   if(this.isAlertCoolingDown(dev,incident.code,nowTs)){
    this.journal(`Incident alert deduped (45m cooldown) · ${dev}`,`- Suppressed duplicate Feishu incident alert for ${incident.code}`);
    continue;
   }
   const isNotice=incident.code==='XHS_NOTICE';
   let autoFixedOverlay=false;
   if(incident.code==='UI_BLOCKED_BY_OVERLAY'){
    try{
     const row=this.db.prepare('SELECT health,faults FROM devices WHERE id=?').get(dev);
     let f={};try{f=JSON.parse(row?.faults||'{}');}catch{}
     if(row&&row.health==='ready'&&!Object.keys(f).length)autoFixedOverlay=true;
    }catch{}
   }
   const tier=(isNotice||autoFixedOverlay)?'infra':'action';
   // Feishu is read by partners: written in English.
   const sent=await this.feishu(`Crawler interruption: ${nameOf(dev)} ${incident.code} at ${stamp(incident.at).slice(11)}`+(incident.op?` during ${incident.op}`:'')+`\n${detailBlock}`,
    {tier,key:`incident:${dev}:${incident.code}`,source:'crawler-watcher',alreadyJournaled:true});
   if(sent&&!this.lastFeishuResult?.held)this.markAlertSent(dev,incident.code,nowTs);
   if(tier==='action')this.rememberEscalation({device:dev,code:incident.code,op:incident.op||null,why:analysis?.why,by:analysis?.by==='model'?this.state.model?.served||'local':'rule'},this.now());
  }
 }
 // Past cases a person reviewed, given to the model as context only.
 reviewedIncidents(){try{return JSON.parse(fs.readFileSync(path.join(__dirname,'reviewed-incidents.json'),'utf8'));}catch{return [];}}
 newEvents(){
  if(!this.state.eventCursor)this.state.eventCursor=this.db.prepare('SELECT coalesce(max(seq),0) n FROM events').get().n;
  const rows=this.db.prepare("SELECT seq,type,created,payload FROM events WHERE seq>? AND type IN ('device.incident','device.login_required','discovery.failed','activity.failed') ORDER BY seq LIMIT 200").all(this.state.eventCursor);
  return rows.map(r=>{this.state.eventCursor=r.seq;let p={};try{p=JSON.parse(r.payload);}catch{}return {...p,type:r.type,at:r.created};});
 }
 async webAuthHealth(now){
  const s=(this.state.webAuthHealth??={});
  const svc=typeof this.service==='function'?this.service():this.service;
  await runWebAuthHealthCheck({runtime:this.runtime,service:svc,db:this.db,fetchImpl:this.fetchImpl||fetch,state:s,nowMs:now,journal:(t,b)=>this.journal(t,b)});
 }
 async weeklyReflection(now){
  const s=(this.state.reflection??={});
  await runWeeklyReflection({runtime:this.runtime,ask:(sys,u,o)=>this.ask(sys,u,o),state:s,nowMs:now,journal:(t,b)=>this.journal(t,b)});
 }
 async refreshBehaviorPlan(now){
  if(process.env.NODE_TEST_CONTEXT&&this.settings.WATCHER_ENABLE_RHYTHM_PLAN!=='1')return null;
  if(!this.has('attempts')||!this.has('device_pacing'))return null;
  try{
   const pacingCfg=JSON.parse(fs.readFileSync(path.join(__dirname,'..','..','config','pacing.json'),'utf8'));
   const outFile=path.join(this.dir,'rhythm-plan.json');
   const histFile=path.join(this.dir,'rhythm-history.jsonl');
   const res=await planDailyRhythm({db:this.db,pacingCfg,ask:(s,u,o)=>this.ask(s,u,o),model:this.state.model?.served||'local',outFile,historyFile:histFile,now});
   if(res?.planned?.length){
    this.journal('Qwen anti-bot rhythm plan',res.planned.map(p=>`- ${p.device_id} (${p.tier}): daily_cap=${p.daily_cap}, gap_x=${p.gap_multiplier}, style=${p.burst_style}, prebrake=${p.friction_prebrake} — ${p.reason}`).join('\n'));
   }
   return res;
  }catch{return null;}
 }
 async cycle(){
  const now=this.now();
  if(this._brain===null)this._brain=undefined;   // the memory could not be opened: try again
  const restored=healOvernightHeld(this.overnightHeldFile,now);
  if(restored)this.journal('Overnight alerts restored',`- ${restored} held alert(s) had been marked as reported by a wrong clock and count as unreported again`);
  await this.modelHealth(now);this.save();
  await this.refreshBehaviorPlan(now);this.save();
  // Save after each step so a stop never repeats a delivered alert or report.
  // Collect incident facts first so alerts() can emit 1 consolidated P0 alert per device with full context.
  // between() saves too, and lets the quick loop in when it is due.
  const inc=await this.incidents(now,{deferAlert:true});await this.between();
  this.verifyEpisodes(now);await this.verifyPlaybooks(now);   // before alerts(): a second strike blocks the tool this very tick
  this.checkpointMemory(now);
  await this.alerts(now,{incidentContext:inc.byDevice});this.save();
  await this.dispatchIncidents(inc.collected);await this.between();
  await this.selfHeal(now);await this.between();
  await this.batteryAlerts(now);this.save();
  await this.fixDrafts();this.save();
  await this.webAuthHealth(now);await this.between();
  if(this.checkup){await this.checkup.cycle(now);await this.between();}
  await this.weeklyReflection(now);await this.between();
  await this.summaries(now);await this.between();
  if(this.guard){await this.guard.cycle(now);await this.between();}
  // A test asks the model only for what it is about.
  await this.brainReview(now,{ask:!isTestProcess()||this.settings.WATCHER_BRAIN_REVIEW==='1'});
  if(!fs.existsSync(this.dailySummaryFile)||now-(this.state.lastSummarySnapshotAt||0)>=15*MIN){this.writeDailySummarySnapshot(now);}
  this.state.lastCycle=now;this.save();
  // One small status file per watcher, the same shape for every agent.
  const day=localDay(now),braked=brakedDevices(this.db,now),phones=xhsPhones(this.db,now),out=phones.filter(p=>p.out);
  const status={agent:AGENT,at:now,until:Number.isFinite(this.until)?this.until:null,
   // With a brake it is never empty, although a brake alerts nobody.
   open_alerts:{...Object.fromEntries(braked.map(b=>[b.device_id,'PACING_BRAKED:'+(b.reason||'UNKNOWN')])),...(phones.length&&out.length===phones.length?{[XHS_FLEET]:'XHS_ANDROID_EXHAUSTED'}:{}),...this.state.alerts},
   braked_devices:braked.map(b=>({device_id:b.device_id,reason:b.reason,brake_until:b.brake_until,repeat:b.repeat})),xhs_android:{total:phones.length,ready:phones.length-out.length,out:Object.fromEntries(out.map(p=>[p.id,p.out]))},
   self_fixes_today:Object.fromEntries(Object.entries(this.state.fixes).filter(([,f])=>f.day===day).map(([id,f])=>[id,f.n])),
   llm_calls_last_hour:this.state.llm.filter(t=>t>now-HOUR).length,model:{name:this.state.model?.served||this.llmSource()?.model||null,up:this.state.model?.up??null,down_since:this.state.model?.downSince||null},
   ...(this.checkup?{checkup:this.state.checkup?.last||null}:{}),...(this.guard?{guard:this.guard.view(now)}:{}),rss_mb:Math.round(process.memoryUsage().rss/1048576)};
  fs.writeFileSync(path.join(this.dir,'status.json.tmp'),JSON.stringify(status));fs.renameSync(path.join(this.dir,'status.json.tmp'),path.join(this.dir,'status.json'));
 }
 async run({onError=()=>{}}={}){
  this.journal('Watcher started',`Ends ${Number.isFinite(this.until)?stamp(this.until):'never (permanent)'}, every ${Math.round(this.intervalMs/MIN)} min, events within ${Math.round(this.fastIntervalMs/1000)} s, model ${this.llmSource()?.model||'none (evidence only)'}`);this.save();
  await this.drive(onError);
  this.journal('Watcher ended','The set period is over');this.save();
 }
}

Object.assign(Watcher.prototype,...['pacing_context','daily_summary','notices','vision_eye','memory','self_heal','battery_care','fast_loop'].map(name=>require('./'+name).methods));

if(require.main===module){
 const runtime=path.resolve(process.env.CRAWLER_RUNTIME_DIR||'runtime');
 const until=process.env.WATCHER_UNTIL?Date.parse(process.env.WATCHER_UNTIL):Infinity;
 if(Number.isNaN(until)){process.stderr.write('WATCHER_UNTIL must be an ISO time when set\n');process.exit(2);}
 const watcher=new Watcher({runtime,env:config.settings(),until});
 // WATCHER_GUARD=0 turns the hourly pattern review and job pre-flight off.
 if(process.env.WATCHER_GUARD!=='0')watcher.guard=new (require('./guard').Guard)(watcher);
 // WATCHER_CHECKUP=0 turns the three-hourly overall check off.
 if(process.env.WATCHER_CHECKUP!=='0')watcher.checkup=new (require('./checkup').Checkup)(watcher);
 // WATCHER_PLAYBOOKS=0 turns the bounded self-healing playbooks off.
 if(process.env.WATCHER_PLAYBOOKS!=='0')watcher.healer=require('./self_heal').createHealer(watcher);
 watcher.run({onError:e=>process.stderr.write('[watcher] '+(e.code||e.message)+'\n')})
  .then(()=>process.exit(0),e=>{process.stderr.write(String(e)+'\n');process.exit(1);});
}
module.exports={Watcher,DETECTION,SELF_FIX,WEB_SELF_FIX,explainAlert};
