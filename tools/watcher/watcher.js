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
// Records share one shape across watchers: agent, at, and status.json.
// It runs until WATCHER_UNTIL when set, otherwise permanently.
const fs=require('node:fs'),path=require('node:path');
const Database=require('better-sqlite3');
const {incidentFacts,prompt:factPrompt,parseAnswer,fallback,factLine,codeScreen,reviewOf,meaningOf}=require('./facts');
const {brakeReport}=require('./brake_report');
const {loadProfile}=require('../../service/pacer');
const {appEnds,uiCode,APP_ENDED_CODES}=require('../../service/store');
const {APP_ENDS_PER_DAY,phoneDay}=require('../../service/connection_recovery');
const operator=require('./operator');
const playbook=require('./playbook');
const {runWebAuthHealthCheck}=require('./auth-health');
const {runWeeklyReflection}=require('./reflection');
const {probePhoneProxy,NETWORK_SUSPECT_CODES}=require('./phone_proxy');
const {planDailyRhythm,collectFleetShare,FLEET_TARGET_SHARE,devicePlatform}=require('./behavior_planner');
const {isQuietHours,resolveChatId,formatFeishuText,readOvernightHeld,recordOvernightHeld,defaultHoldKey}=require('./feishu_policy');
const {triagePhoneError,dismissPhonePopupWithVision,TRIAGE_CODES}=require('./vision_triage');
const {AndroidAdb}=require('../../android/android_adb');
const config=require('../settings');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,OFFSET=8*HOUR;
const localDay=ms=>Math.floor((ms+OFFSET)/DAY)*DAY-OFFSET;
const stamp=ms=>new Date(ms+OFFSET).toISOString().slice(0,16).replace('T',' ');
const AGENT='crawler',FIX_PER_DAY=3,WEB_FIX_PER_DAY=2,LLM_PER_HOUR=6;
const WEB_SELF_FIX=new Set(['ECONNRESET','ETIMEDOUT','ECONNREFUSED','CRAWLER_TIMEOUT','DOUYIN_WORKER_PROTOCOL','DOUYIN_READ_FAILED']);
// Feishu readers know the phones by name, and must see who decided: the local
// model, or the fixed rule while it gives no usable answer.
const NAMES={'android:7e9c701e':'Redmi','android:c7dee0b3':'OPPO','web:xhs:default':'web','web:douyin:default':'Douyin web','web:bili:default':'Bilibili web','web:youtube:default':'YouTube web','headless:bili':'Bilibili headless','headless:youtube':'YouTube headless'};
const BAD_ACCOUNT_AUTH=new Set(['expired','verification_required','restricted','banned']);
const nameOf=id=>{if(NAMES[id])return `${NAMES[id]} (${id})`;const m=String(id||'').match(/^web:xhs:(.+)$/);return m?`XHS web (${m[1]}) (${id})`:id;};
function explainAlert(code){
 const [kind,detail='']=code.split(':');
 return ({SELF_FIX_LIMIT:`stopped: the automatic fix was already used ${FIX_PER_DAY}/${FIX_PER_DAY} times today; last error ${detail}. It stays stopped until a person looks or tomorrow.`,
  SELF_FIX_FAILED:`stopped: the automatic fix did not bring it back (${detail}).`,
  FAILED_IN_ROW_3:`stopped: 3 failures in a row (${detail}); not fixed automatically.`,
  PHONE_NEEDS_REPAIR:`stopped (${detail||'unknown'}); this error is not on the automatic-fix list.`,
  PHONE_VISION_CAPTCHA:`stopped (${detail||'unknown'}): local Vision confirmed a security verification / login wall on screen. Automatic dismiss was blocked; human clearance required.`,
  PACING_STOPPED:`resting for the rest of the day after a platform signal (${detail}).`,
  WARMUP_FAILED:`warm-up failed (${detail}).`,
  PHONE_DISCONNECTED:'not connected for 30+ minutes: the PC cannot see it over USB. Check the cable and power, and that USB is set to "File transfer" with USB debugging on (not MIDI / charging only).',
  DEVICE_FAULT:`platform/device fault (${detail||'unknown'}); human review or re-login needed.`,
  DEVICE_DOWN:`unavailable/quarantined (${detail||'unknown'}) for 15+ minutes.`,
  ACCOUNT_AUTH:`account auth state is ${detail||'invalid'}; human login/verification check needed.`,
  PHONE_PROXY_UNREACHABLE:`isolated phone proxy is down/unreachable (${detail||'unknown'}); XHS is blocked by Fail-Closed Kill-Switch. Check QiyunIP node/renewal or /data/adb/xhs-proxy/start.sh — skipped app restart.`}[kind])||code;
}
const SELF_FIX=new Set(['PHONE_FIRST_PAGE_UNOBSERVED','PHONE_PAGE_RESPONSE_UNOBSERVED','UI_BLOCKED_BY_OVERLAY',
 'APP_MAIN_PROCESS_MISMATCH','APP_NOT_READY','OBSERVER_DETACHED','OBSERVER_START_TIMEOUT','OBSERVER_ATTACH_FAILED','QUICK_FILTER_RESET_UNAVAILABLE',
 'FILTER_RESET_UNAVAILABLE','SORT_CONTROL_UNAVAILABLE','SORT_OPTION_UNAVAILABLE',
 'APP_WARNING_CANCEL_UNAVAILABLE','APP_WARNING_DISMISS_FAILED','ADB_COMMAND_UNSUPPORTED',
 'UI_CONTROL_AMBIGUOUS','UI_CONTROL_NOT_FOUND','SEARCH_CONTROL_UNAVAILABLE','SEARCH_INPUT_UNAVAILABLE','CLIPBOARD_PORT_BUSY','PROFILE_RESTORE_UNCONFIRMED']);
const DETECTION=new Set(['VERIFICATION_REQUIRED','CRAWLER_VERIFICATION_REQUIRED','LOGIN_OR_VERIFICATION_REQUIRED','LOGIN_REQUIRED',
 'XHS_ACCESS_RESTRICTED','XHS_NOTE_IDS_ALTERED','CRAWLER_ACCESS_RESTRICTED','ACCESS_RESTRICTED','UI_BLOCKED_BY_OVERLAY','PHONE_CAPTCHA']);

class Watcher {
 constructor({runtime,env=process.env,until=Infinity,intervalMs=5*MIN,now=Date.now,fetchImpl=fetch,startedAt,service}){
  Object.assign(this,{runtime,settings:env,until,intervalMs,now,fetchImpl,serviceOverride:service});
  this.dir=path.join(runtime,'watcher');fs.mkdirSync(this.dir,{recursive:true,mode:0o700});
  this.stateFile=path.join(this.dir,'state.json');
  this.state={cursor:0,eventCursor:0,inputOffsets:{},alerts:{},heldAlerts:{},summaries:{},fixes:{},llm:[],startedAt:startedAt||now(),...this.load()};
  this.state.fixes=this.state.fixes||{};this.state.llm=this.state.llm||[];this.state.heldAlerts=this.state.heldAlerts||{};
  this.overnightHeldFile=path.join(this.dir,'overnight-held.json');
  this.dailySummaryFile=path.join(this.dir,'daily-summary-latest.json');
  this.lastFeishuResult=null;
  this.db=new Database(path.join(runtime,'queue.db'),{readonly:true,fileMustExist:true});
  this.db.pragma('query_only = ON');
  // The first start watches from now: history is not re-analysed.
  if(this.state.cursor===0&&!fs.existsSync(this.stateFile)){
   this.state.cursor=this.db.prepare('SELECT coalesce(max(rowid),0) n FROM attempts').get().n;
   try{for(const name of fs.readdirSync(path.join(runtime,'input-log')))this.state.inputOffsets[name]=fs.statSync(path.join(runtime,'input-log',name)).size;}catch{}
  }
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
 newIncidentsFromLog(){
  const dir=path.join(this.runtime,'input-log'),found=[];
  let files=[];try{files=fs.readdirSync(dir).filter(f=>f.endsWith('.jsonl')).sort();}catch{return found;}
  for(const name of files){
   const file=path.join(dir,name),size=fs.statSync(file).size,offset=this.state.inputOffsets[name]||0;
   if(size<=offset)continue;
   const fd=fs.openSync(file,'r'),buffer=Buffer.alloc(size-offset);fs.readSync(fd,buffer,0,buffer.length,offset);fs.closeSync(fd);
   const text=buffer.toString('utf8'),complete=text.lastIndexOf('\n')+1;
   for(const line of text.slice(0,complete).split('\n')){if(!line)continue;try{const e=JSON.parse(line);if(e.kind==='ui_blocked'||e.kind==='dialog_dismissed')found.push(e);}catch{}}
   this.state.inputOffsets[name]=offset+Buffer.byteLength(text.slice(0,complete));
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
 async ask(system,user,{maxTokens=600,timeoutMs=300000}={}){
  const source=this.llmSource();if(!source)return null;
  // The model is shared with other agent work; keep this watcher's share small.
  const now=this.now();this.state.llm=this.state.llm.filter(t=>t>now-HOUR);
  if(this.state.llm.length>=LLM_PER_HOUR)return null;
  this.state.llm.push(now);
  const started=Date.now();
  try{
   const res=await this.fetchImpl(source.base_url.replace(/\/$/,'')+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json','X-LLM-Lane':'batch'},
    // Reasoning per sources.json ('none' by default): the qwen3.8 served on 12-04
    // spent 400+ tokens thinking even at 'low', leaving these short budgets empty.
    body:JSON.stringify({model:source.model,temperature:0.2,max_tokens:maxTokens,reasoning_effort:source.reasoning_effort||'none',messages:[{role:'system',content:system},{role:'user',content:user}]}),
    signal:AbortSignal.timeout(timeoutMs)});
   if(!res.ok){process.stderr.write(`[watcher-llm] HTTP ${res.status} (${Date.now()-started}ms)\n`);return null;}
   const body=await res.json();
   return String(body.choices?.[0]?.message?.content||'').trim()||null;
  }catch(err){process.stderr.write(`[watcher-llm] failed (${Date.now()-started}ms): ${err?.name||'Error'}: ${err?.message||err}\n`);return null;}
 }

 // ---- Feishu ----
 env(){return this.settings||{};}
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
 async repair(id){
  const service=this.service();if(!service)return {ok:false,code:'SERVICE_UNCONFIGURED'};
  try{
   const res=await this.fetchImpl(service.url.replace(/\/$/,'')+'/v1/devices/repair-connection',{method:'POST',
    headers:{Authorization:'Bearer '+service.token,'Content-Type':'application/json'},body:JSON.stringify({device_id:id}),signal:AbortSignal.timeout(120000)});
   const body=await res.json().catch(()=>({}));
   return res.ok&&body.health==='ready'?{ok:true}:{ok:false,code:body.code||body.error||'HTTP_'+res.status};
  }catch(error){return {ok:false,code:error.name==='TimeoutError'?'REPAIR_TIMEOUT':'REPAIR_UNREACHABLE'};}
 }
 async recoverWeb(id,code){
  const service=this.service();if(!service)return {ok:false,code:'SERVICE_UNCONFIGURED'};
  try{
   const res=await this.fetchImpl(service.url.replace(/\/$/,'')+'/v1/devices/'+encodeURIComponent(id)+'/recover',{method:'POST',
    headers:{Authorization:'Bearer '+service.token,'Content-Type':'application/json'},
    body:JSON.stringify({confirmed:true,by:'crawler-watcher',reason:'transient_'+String(code||'socket').toLowerCase()}),
    signal:AbortSignal.timeout(30000)});
   const body=await res.json().catch(()=>({}));
   return res.ok&&(body.recovered||body.device?.health==='ready')?{ok:true}:{ok:false,code:body.code||body.error||'HTTP_'+res.status};
  }catch(error){return {ok:false,code:error.name==='TimeoutError'?'REPAIR_TIMEOUT':'REPAIR_UNREACHABLE'};}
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
  const ask=code&&!DETECTION.has(code)?last.seq:null;   // the model explains our own failures, never a platform signal
  if(!SELF_FIX.has(code))return {alert:'PHONE_NEEDS_REPAIR:'+(code||'UNKNOWN'),ask};
  if(rows.length===3&&rows.every(r=>r.state==='failed'))return {alert:'FAILED_IN_ROW_3:'+code,ask};
  const day=localDay(now),fixes=this.state.fixes[d.id]?.day===day?this.state.fixes[d.id]:{day,n:0};
  if(fixes.lastSeq===last.seq)return {alert:'SELF_FIX_FAILED:'+(fixes.lastResult||code),ask};
  if(fixes.n>=FIX_PER_DAY)return {alert:'SELF_FIX_LIMIT:'+code,ask};
  const rest=2*MIN+(last.seq%181)*1000;   // a 2-5 minute rest, stable per incident
  if(now-last.finished<rest)return {wait:true};
  return {fix:{seq:last.seq,code,fixes}};
 }
 // The model's decision for one stopped phone, or null when it gives none.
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
  const {system,user}=operator.prompt(facts,options,this.playbookContext());
  const decision=operator.parseDecision(await this.ask(system,user,{maxTokens:400,timeoutMs:60000}),options,facts);
  this.append('operator.jsonl',JSON.stringify({agent:AGENT,at:now,device:d.id,seq,options,facts,decision,by:decision?this.state.model?.served||'local':'rule'})+'\n');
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
 async selfFix(d,plan,now){
  const {seq,code,fixes}=plan,decision=await this.decide(d,seq,now,this.guard?['reconnect','rest']:['reconnect'],fixes.n);
  let minutes=0,restError=null;
  if(decision?.action==='rest'){
   const [lo,hi]=operator.REST_MIN,r=await this.guard.rest(d.id,lo+seq%(hi-lo+1),['OPERATOR_REST'],now);
   if(r.ok)minutes=r.minutes;else restError=r.code;
  }
  let result=await this.repair(d.id);
  if(!result.ok&&result.code==='REPAIR_UNREACHABLE'){
   const waitMs=this.repairRetryMs??5000;
   if(waitMs>0)await new Promise(r=>setTimeout(r,waitMs));
   result=await this.repair(d.id);
  }
  if(!result.ok&&result.code==='REPAIR_UNREACHABLE'){
   this.journal(`자가 수정 보류 · ${d.id}`,`- 원인 ${code}\n- 크롤러 서비스 일시 미응답(REPAIR_UNREACHABLE)으로 다음 주기에 재시도 (오늘 횟수 ${fixes.n}/${FIX_PER_DAY} 유지)`);
   return 'deferred';
  }
  this.state.fixes[d.id]={day:fixes.day,n:fixes.n+1,lastSeq:seq,lastResult:result.ok?'repaired':result.code};
  this.save();
  const record={agent:AGENT,at:this.now(),device:d.id,self_fix:code,ok:result.ok,result:result.code||'ready',fixes_today:fixes.n+1,
   decided_by:decision?'model':'rule',action:decision?.action||'reconnect',rest_min:minutes,...(restError?{rest_error:restError}:{})};
  this.append('digests.jsonl',JSON.stringify(record)+'\n');
  this.journal(`자가 수정 ${result.ok?'성공':'실패'} · ${d.id}`,`- 원인 ${code}\n- 판단(${decision?this.modelName:'고정 규칙, 모델 답 없음'}): ${decision?`${decision.action}. ${decision.why}`:'reconnect'}${minutes?` (${minutes}분 휴식)`:''}\n${decision?.code_change?`- 코드 수정 요청: ${decision.code_change}\n`:''}- 결과 ${record.result}, 오늘 ${record.fixes_today}/${FIX_PER_DAY}회`);
  await this.feishu(`Crawler auto-fix by ${decision?this.modelName:'the fixed rule (the local model gave no usable answer)'}: ${nameOf(d.id)} after ${code} -> `+
   `${!result.ok?'still down: '+record.result:minutes?`rests ${minutes} min, then back to work`:'back to work'} (${record.fixes_today}/${FIX_PER_DAY} today)`+
   (decision?`\nWhy: ${decision.why}`:'')+(decision?.code_change?`\nOur code to look at: ${decision.code_change}`:''),
   {tier:'infra',key:`autofix:${d.id}:${code}`,source:'crawler-watcher',alreadyJournaled:true});
  return result.ok;
 }
 async selfFixWeb(d,plan,now){
  const {seq,code,fixes}=plan;
  let result=await this.recoverWeb(d.id,code);
  if(!result.ok&&result.code==='REPAIR_UNREACHABLE'){
   const waitMs=this.repairRetryMs??5000;
   if(waitMs>0)await new Promise(r=>setTimeout(r,waitMs));
   result=await this.recoverWeb(d.id,code);
  }
  if(!result.ok&&result.code==='REPAIR_UNREACHABLE'){
   this.journal(`웹 자가 수정 보류 · ${d.id}`,`- 원인 ${code}\n- 크롤러 서비스 일시 미응답(REPAIR_UNREACHABLE)으로 다음 주기에 재시도 (오늘 횟수 ${fixes.n}/${WEB_FIX_PER_DAY} 유지)`);
   return 'deferred';
  }
  const store=(this.state.webFixes??={});
  store[d.id]={day:fixes.day,n:fixes.n+1,lastSeq:seq,lastResult:result.ok?'recovered':result.code};
  this.save();
  const record={agent:AGENT,at:this.now(),device:d.id,self_fix:code,ok:result.ok,result:result.code||'ready',fixes_today:fixes.n+1,decided_by:'rule',action:'recover_web'};
  this.append('digests.jsonl',JSON.stringify(record)+'\n');
  this.journal(`웹 자가 수정 ${result.ok?'성공':'실패'} · ${d.id}`,`- 원인 ${code} (비-인증 일시 오류)\n- 결과 ${record.result}, 오늘 ${record.fixes_today}/${WEB_FIX_PER_DAY}회`);
  await this.feishu(`Crawler auto-fix (web transient): ${nameOf(d.id)} after ${code} -> ${result.ok?'back to work':'still down: '+record.result} (${record.fixes_today}/${WEB_FIX_PER_DAY} today)`,
   {tier:'infra',key:`autofix-web:${d.id}:${code}`,source:'crawler-watcher',alreadyJournaled:true});
  return result.ok;
 }

 // Told once a day; the service returns the phone after 05:00.
 async dayRest(d,code,now){
  const told=(this.state.dayRest??={}),day=phoneDay(now);
  if(told[d.id]===day)return;
  this.journal(`하루 쉼 · ${d.id}`,`- 앱이 오늘 ${APP_ENDS_PER_DAY}번 꺼짐 (마지막 ${code}), 05:00까지 쉼`);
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
    else if(plan.fix){
    const pchk=await this.checkPhoneProxy(d,now,{code:plan.fix.code,force:true});
    if(pchk&&!pchk.ok)codes.push('PHONE_PROXY_UNREACHABLE:'+pchk.reason);
    else{
     const vt=await this.triageIncidentVision(d,plan.fix.code,now);
     if(vt?.class==='security_captcha')codes.push('PHONE_VISION_CAPTCHA:'+plan.fix.code);
     else{
      if(vt?.class==='harmless_popup'&&(vt.dismiss_label||vt.dismiss_box)){
       const dr=await this.dismissVisionPopup(d,plan.fix.code,vt,now);
       if(dr?.guard_blocked)codes.push('PHONE_VISION_CAPTCHA:'+plan.fix.code);
       else{const r=await this.selfFix(d,plan.fix,now);if(r===false)codes.push('SELF_FIX_FAILED:'+plan.fix.code);}
      }else{const r=await this.selfFix(d,plan.fix,now);if(r===false)codes.push('SELF_FIX_FAILED:'+plan.fix.code);}
     }
    }
   }
   }else if(Object.keys(faults).length){
    const authVal=Object.values(faults).find(v=>/(?:VERIFICATION|CAPTCHA|LOGIN|RELOGIN|RESTRICT|BANNED)/i.test(String(v||'')));
    if(!d.quarantined||authVal)codes.push('DEVICE_FAULT:'+(authVal||Object.values(faults)[0]));
   }
   // Not seen by adb at all (unplugged, off, or USB switched away from file
   // transfer: the OPPO came back as a MIDI device 12-02 23:28 and sat silent
   // for 10 hours). No code fix exists, so after 30 min a person is asked.
   const gone=(this.state.disconnected??={});
   if(d.health==='disconnected'){gone[d.id]??=now;if(now-gone[d.id]>=30*60e3)codes.push('PHONE_DISCONNECTED');}
   else delete gone[d.id];
   const p=this.has('device_pacing')?this.db.prepare('SELECT stopped_day,reason FROM device_pacing WHERE device_id=?').get(d.id):null;
   if(p&&p.stopped_day===day)codes.push('PACING_STOPPED:'+(p.reason||'UNKNOWN'));
   const w=this.has('phone_warmup')?this.db.prepare("SELECT state,error FROM phone_warmup WHERE device_id=? AND day=?").get(d.id,day):null;
   if(w?.state==='failed')codes.push('WARMUP_FAILED:'+(w.error||'UNKNOWN'));
   if(d.health==='ready'&&!d.quarantined){
    const pchk=await this.checkPhoneProxy(d,now,{force:false});
    if(pchk&&!pchk.ok&&pchk.sustained)codes.push('PHONE_PROXY_UNREACHABLE:'+pchk.reason);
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
  const held=(this.state.heldAlerts??={});
  const quiet=isQuietHours(now,this.env());
  for(const [id,value] of Object.entries(wanted)){
   if(this.state.alerts[id]===value)continue;
   if(quiet&&held[id]===value)continue;
   const lines=value.split(',').map(c=>`- ${explainAlert(c)} [${c}]`).join('\n');
   const x=explain[id],decision=x?await this.decide(x.d,x.seq,now,['person'],this.state.fixes[id]?.day===day?this.state.fixes[id].n:0):null;
   const reading=decision?`\n${this.modelName}: ${decision.why}`+(decision.code_change?`\nOur code to look at: ${decision.code_change}`:''):'';
   const incNote=incidentContext[id]?.detailBlock?`\n${incidentContext[id].detailBlock}`:'';
   this.lastFeishuResult=null;
   if(await this.feishu(`Crawler watcher alert (person needed): ${nameOf(id)}\n${lines}${reading}${incNote}`,{tier:'action',all:true,key:`alert:${id}:${value}`,source:'crawler-watcher'})){
    if(this.lastFeishuResult?.held)held[id]=value;
    else{this.state.alerts[id]=value;delete held[id];}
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
   // Screen text captured by the phone adapter when the platform objected.
   if(code&&DETECTION.has(code))found.push({at:a.finished,device:a.device_id,code,op:a.op,labels:error.diagnostics?.ui_labels});
  }
  for(const e of this.newIncidentsFromLog())if(e.kind==='ui_blocked')found.push({at:e.at,device:e.device_id,code:'UI_BLOCKED',overlay:e.overlay,panel:e.panel,loading:e.loading,end:e.end,lists:e.lists,labels:e.labels});
  else this.append('digests.jsonl',JSON.stringify({agent:AGENT,at:e.at,device:e.device_id,dialog:e.dialog})+'\n');
  for(const e of this.newEvents()){
   // A notice the phone acknowledged, or a lost web login outside collection.
   const near=found.some(f=>f.device===e.device_id&&Math.abs(f.at-e.at)<2*MIN);
   if(e.type==='device.incident'&&e.kind==='dialog_dismissed'&&e.dialog==='xhs_notice')found.push({at:e.at,device:e.device_id,code:'XHS_NOTICE',labels:e.labels});
   else if(e.type==='device.login_required'&&!near)found.push({at:e.at,device:e.device_id,code:e.code||'LOGIN_REQUIRED'});
   else if(e.type==='discovery.failed'&&DETECTION.has(e.code)&&!near)found.push({at:e.at,device:e.device_id,code:e.code,op:e.operation||'discovery',labels:e.ui_labels});
  }
  const collected=[],byDevice={};
  for(const incident of found){
   const seq=this.sequence(incident.device,incident.at);
   const record={agent:AGENT,...incident,sequence:seq};
   // Code first: facts, candidate causes, confidence. The model only picks a
   // candidate (or "unknown") and words it; out-of-bounds answers are dropped.
   const result=incidentFacts(incident,seq,this.inputs(incident.device,incident.at-30*MIN,incident.at+MIN),this.pacingContext(incident.device,seq,incident.at));
   const {system,user}=factPrompt(incident,result,this.reviewedIncidents());
   const picked=parseAnswer(await this.ask(system,user,{maxTokens:300}),result);
   const analysis=picked?{...picked,by:'model'}:fallback(result);
   analysis.screen=codeScreen(result.facts)||analysis.screen;
   const review=reviewOf(analysis.cause,incident.device);
   record.facts=result.facts;record.candidates=result.candidates;record.confidence=result.confidence;record.analysis=analysis;
   this.append('incidents.jsonl',JSON.stringify(record)+'\n');
   const screen=incident.labels?.length?incident.labels.slice(0,12).join(' | '):'';
   const causeLine=`${analysis.cause}: ${analysis.why} (confidence ${result.confidence}, set by rule; cause picked by ${analysis.by==='model'?'the local model from code-checked candidates':'code, local model unavailable or out of bounds'})`;
   this.journal(`탐지 ${incident.code} · ${incident.device} · ${incident.op||''}`,
    `- 의미: ${result.facts.meaning||'-'}\n- 사실(코드): ${factLine(result.facts)}\n`+(incident.overlay?`- 오버레이: ${incident.overlay}\n`:'')+(screen?`- 화면: ${screen}\n`:'')+
    `- 후보: ${result.candidates.map(c=>c.id).join(', ')||'없음'}\n- 원인: ${causeLine}\n- 검토할 값: ${review||'없음'}`);
   const detailBlock=[
    result.facts.meaning?`Meaning: ${result.facts.meaning}`:null,
    analysis.screen?`Screen: ${analysis.screen}`:screen?`Screen: ${screen}`:null,
    `Facts (code): ${factLine(result.facts)}`,
    `Likely cause: ${causeLine}`,
    `Value to review: ${review||'none (nothing in our pacing explains it)'}. Nothing was changed automatically.`
   ].filter(Boolean).join('\n');
   const entry={incident,detailBlock};
   collected.push(entry);
   byDevice[incident.device]=entry;
  }
  if(!deferAlert)await this.dispatchIncidents(collected);
  return {collected,byDevice};
 }
 async dispatchIncidents(collected){
  const sentInBatch=new Set();
  for(const {incident,detailBlock} of collected||[]){
   const dev=incident.device;
   // Consolidate into 1 P0 alert per device: if alerts() already sent or held a person-needed alert for this device, suppress duplicate Crawler interruption.
   if(this.state.alerts?.[dev]||this.state.heldAlerts?.[dev])continue;
   const dedupKey=`${dev}:${incident.code}`;
   if(sentInBatch.has(dedupKey))continue;
   sentInBatch.add(dedupKey);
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
   await this.feishu(`Crawler interruption: ${nameOf(dev)} ${incident.code} at ${stamp(incident.at).slice(11)}`+(incident.op?` during ${incident.op}`:'')+`\n${detailBlock}`,
    {tier,key:`incident:${dev}:${incident.code}`,source:'crawler-watcher',alreadyJournaled:true});
  }
 }
 // Spacing rule and day cap of the device, for the facts.
 pacingContext(device,seq,at=this.now()){
  let profile=null;try{profile=loadProfile(process.env.CRAWLER_PACING_PROFILE||'human_v1');}catch{}
  const kind=device.startsWith('web:')?'web':'android',p=profile?.[kind]||{};
  const prob=p.probation?.[device]&&at<Date.parse(p.probation[device].until)?p.probation[device]:null;
  const searchGapMin=prob?.op_caps?.['search.posts']?.gap_min?.[0]??p.devices?.[device]?.op_caps?.['search.posts']?.gap_min?.[0]??p.op_caps?.['search.posts']?.gap_min?.[0]??null;
  const rec=p.devices?.[device]?.recovery_tier;
  let inRec=false;
  if(rec?.clean_hours&&this.has('device_pacing')){
   const pr=this.db.prepare('SELECT last_brake_at,brake_until FROM device_pacing WHERE device_id=?').get(device);
   const ref=Math.max(pr?.last_brake_at||0,pr?.brake_until||0);
   if(ref>0&&at-ref<rec.clean_hours*HOUR)inRec=true;
  }
  const dailyCap=(inRec?rec?.daily_cap:null)??prob?.daily_cap??p.devices?.[device]?.daily_cap??p.daily_cap??null;
  const ctx={searchGapMin,dailyCap,countToday:seq.pacing?.count_today??null};
  try{
   const since48=at-48*3600000,since7d=at-7*86400000,since3d=at-3*86400000;
   let discTrust=0,trust48=0,bypass48=0;
   if(this.has('events')){
    const evs=this.db.prepare("SELECT type,created,payload FROM events WHERE created BETWEEN ? AND ? AND type IN ('discovery.failed','device.incident','lease.acquired')").all(since48,at+60000);
    const sleepSpec=p.sleep?.[device];
    const inSleep=ts=>{if(!sleepSpec)return false;const d=new Date(ts+8*3600000);const m=d.getUTCHours()*60+d.getUTCMinutes();const toM=t=>{const [h,mi]=t.split(':').map(Number);return h*60+mi;};const a=toM(sleepSpec[0]),b=toM(sleepSpec[1]);return a<b?(m>=a&&m<b):(m>=a||m<b);};
    for(const r of evs){
     let pl={};try{pl=JSON.parse(r.payload||'{}');}catch{}
     if(pl.device_id!==device)continue;
     if(r.type==='discovery.failed'&&DETECTION.has(pl.code)){discTrust++;trust48++;}
     else if(r.type==='device.incident'&&pl.kind==='platform_signal'&&DETECTION.has(pl.code))trust48++;
     else if(r.type==='lease.acquired'&&String(pl.owner||'').startsWith('discovery:')&&inSleep(r.created))bypass48++;
    }
   }
   ctx.discoveryTrustSignals48h=discTrust;ctx.trustSignals48h=trust48;ctx.discoveryBypass48h=bypass48;
   if(this.has('activities')){
    const aRow=this.db.prepare("SELECT count(*) n FROM activities WHERE device_id=? AND state='done' AND kind IN ('follow','dm','post') AND done_at>=?").get(device,since7d);
    ctx.socialActivities7d=Number(aRow?.n??0);
   }
   const rRows=this.db.prepare("SELECT json_extract(r.payload,'$.operation') op, count(*) n FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.device_id=? AND a.state='succeeded' AND a.started>=? GROUP BY 1").all(device,since3d);
   const tot=rRows.reduce((acc,x)=>acc+Number(x.n||0),0);
   const prof=rRows.filter(x=>x.op==='profile.posts').reduce((acc,x)=>acc+Number(x.n||0),0);
   ctx.profilePostsShare3d=tot>=5?Math.round((prof/tot)*100)/100:null;
   const since6h=at-6*3600000,since2h=at-2*3600000,since12h=at-12*3600000;
   ctx.profilePosts6h=Number(this.db.prepare("SELECT count(*) n FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.device_id=? AND a.started BETWEEN ? AND ? AND json_extract(r.payload,'$.operation')='profile.posts'").get(device,since6h,at)?.n??0);
   try{ctx.openLinks6h=this.inputs(device,since6h,at).filter(e=>e.kind==='open_link').length;}catch{ctx.openLinks6h=0;}
   if(this.has('activities')){
    ctx.dmSent2h=Number(this.db.prepare("SELECT count(*) n FROM activities WHERE device_id=? AND kind='dm' AND state='done' AND done_at BETWEEN ? AND ?").get(device,since2h,at)?.n??0);
   }
   let fi=0;
   try{
    for(const line of fs.readFileSync(path.join(this.dir,'guard.jsonl'),'utf8').split('\n').filter(Boolean).slice(-120)){
     const g=JSON.parse(line);
     if(g.device===device&&g.at>=since12h&&g.at<=at&&Array.isArray(g.hits)&&g.hits.some(h=>h.code==='FAST_INPUT'))fi++;
    }
   }catch{}
   ctx.fastInput12h=fi;
  }catch{}
  return ctx;
 }
 // Past cases a person reviewed, given to the model as context only.
 reviewedIncidents(){try{return JSON.parse(fs.readFileSync(path.join(__dirname,'reviewed-incidents.json'),'utf8'));}catch{return [];}}
 newEvents(){
  if(!this.state.eventCursor)this.state.eventCursor=this.db.prepare('SELECT coalesce(max(seq),0) n FROM events').get().n;
  const rows=this.db.prepare("SELECT seq,type,created,payload FROM events WHERE seq>? AND type IN ('device.incident','device.login_required','discovery.failed') ORDER BY seq LIMIT 200").all(this.state.eventCursor);
  return rows.map(r=>{this.state.eventCursor=r.seq;let p={};try{p=JSON.parse(r.payload);}catch{}return {...p,type:r.type,at:r.created};});
 }
 dayStats(from,to){
  const rows=this.db.prepare(`SELECT a.device_id,a.state,a.error FROM attempts a WHERE a.finished BETWEEN ? AND ?`).all(from,to);
  const by={};for(const r of rows){const d=by[r.device_id]||(by[r.device_id]={items:0,ok:0,codes:{}});d.items++;if(r.state==='succeeded')d.ok++;const c=r.error?JSON.parse(r.error).code:null;if(c)d.codes[c]=(d.codes[c]||0)+1;}
  const brakes=this.db.prepare("SELECT count(*) n FROM events WHERE type='device.pacing_brake' AND created BETWEEN ? AND ?").get(from,to).n;
  let incidents=[];try{incidents=fs.readFileSync(path.join(this.dir,'incidents.jsonl'),'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(i=>i.at>=from&&i.at<=to);}catch{}
  return {devices:by,brakes,incidents:incidents.map(i=>({at:stamp(i.at),device:i.device,code:i.code,analysis:i.analysis}))};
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
 webFaultSummary(from,to){
  const autoRecovered=[];
  try{
   for(const line of fs.readFileSync(path.join(this.dir,'digests.jsonl'),'utf8').split('\n').filter(Boolean)){
    const r=JSON.parse(line);
    if(r.action==='recover_web'&&r.at>=from&&r.at<=to)autoRecovered.push({device:r.device,code:r.self_fix,ok:!!r.ok});
   }
  }catch{}
  const rateLimitBackoffs=[];
  if(this.has('events')){
   try{
    for(const e of this.db.prepare("SELECT payload,created FROM events WHERE type='device.rate_limit_backoff' AND created BETWEEN ? AND ?").all(from,to)){
     const pl=JSON.parse(e.payload||'{}');
     rateLimitBackoffs.push({device:pl.device_id,code:pl.code||'RATE_LIMITED',repeat:!!pl.repeat});
    }
   }catch{}
  }
  return {auto_recovered:autoRecovered,rate_limit_backoffs:rateLimitBackoffs};
 }
 warmupStatus(day){
  const env=this.env();
  const phoneOff=env.CRAWLER_PHONE_WARMUP==='0'||env.CRAWLER_PHONE_WARMUP==='false';
  const webBrowseOff=String(env.CRAWLER_WEB_BROWSE_MINUTES||'')==='0';
  let phoneMin=0,webMin=0;
  try{if(this.has('phone_warmup'))phoneMin=Math.round((this.db.prepare('SELECT coalesce(sum(elapsed_ms),0) ms FROM phone_warmup WHERE day=?').get(day)?.ms||0)/MIN);}catch{}
  try{if(this.has('web_browse'))webMin=Math.round((this.db.prepare('SELECT coalesce(sum(ms),0) ms FROM web_browse WHERE day=?').get(day)?.ms||0)/MIN);}catch{}
  return {phone_warmup_off:phoneOff,web_browse_off:webBrowseOff,phone_warmup_min:phoneMin,web_browse_min:webMin};
 }
 buildDailySummarySnapshot(now=this.now(),{facts=null}={}){
  const from=now-DAY;
  const byPlatform={
   xiaohongshu:{total:0,succeeded:0,failed:0},
   douyin:{total:0,succeeded:0,failed:0},
   bili:{total:0,succeeded:0,failed:0},
   youtube:{total:0,succeeded:0,failed:0},
  };
  const byDevice={};
  let totalReads=0,totalSucceeded=0,totalFailed=0;
  let allDevices=[];
  try{allDevices=this.db.prepare('SELECT id,kind,health,quarantined,faults FROM devices ORDER BY id').all();}catch{}
  const devMap=new Map(allDevices.map(d=>[d.id,d]));
  for(const d of allDevices){
   const plat=devicePlatform(d.id);
   byDevice[d.id]={name:NAMES[d.id]||nameOf(d.id),platform:plat,health:d.quarantined?'quarantined':d.health,total:0,succeeded:0,failed:0};
  }
  let attRows=[];
  try{attRows=this.db.prepare('SELECT device_id,state FROM attempts WHERE finished>? AND finished<=?').all(from,now);}catch{}
  for(const r of attRows){
   const plat=devicePlatform(r.device_id);
   const ok=r.state==='succeeded';
   totalReads++;
   if(ok)totalSucceeded++;else totalFailed++;
   if(!byPlatform[plat])byPlatform[plat]={total:0,succeeded:0,failed:0};
   byPlatform[plat].total++;
   if(ok)byPlatform[plat].succeeded++;else byPlatform[plat].failed++;
   if(!byDevice[r.device_id]){
    const d=devMap.get(r.device_id);
    byDevice[r.device_id]={name:NAMES[r.device_id]||nameOf(r.device_id),platform:plat,health:d?(d.quarantined?'quarantined':d.health):'unknown',total:0,succeeded:0,failed:0};
   }
   byDevice[r.device_id].total++;
   if(ok)byDevice[r.device_id].succeeded++;else byDevice[r.device_id].failed++;
  }
  const fleetShare=facts?.fleet_share||collectFleetShare(this.db,now);
  const platform_share={
   target_pct:fleetShare.target_pct||{...FLEET_TARGET_SHARE},
   effective_target_pct:fleetShare.effective_target_pct||{...FLEET_TARGET_SHARE},
   excluded_platforms:Array.isArray(fleetShare.excluded_platforms)?fleetShare.excluded_platforms:[],
   actual_24h_pct:fleetShare.actual_24h?.pct||{xiaohongshu:null,douyin:null,bili:null},
   actual_7d_pct:fleetShare.actual_7d?.pct||{xiaohongshu:null,douyin:null,bili:null},
  };
  const auto_follows_24h={completed:0,failed:0,expired:0,pending_approved:0,by_device:{}};
  if(this.has('activities')){
   try{
    const fRows=this.db.prepare("SELECT device_id,state,count(*) n FROM activities WHERE kind='follow' AND state IN ('done','failed','expired') AND done_at>? AND done_at<=? GROUP BY device_id,state").all(from,now);
    for(const r of fRows){
     const n=Number(r.n||0);
     const dev=auto_follows_24h.by_device[r.device_id]||(auto_follows_24h.by_device[r.device_id]={completed:0,failed:0,expired:0});
     if(r.state==='done'){auto_follows_24h.completed+=n;dev.completed+=n;}
     else if(r.state==='failed'){auto_follows_24h.failed+=n;dev.failed+=n;}
     else if(r.state==='expired'){auto_follows_24h.expired+=n;dev.expired+=n;}
    }
    const pend=this.db.prepare("SELECT count(*) n FROM activities WHERE kind='follow' AND state='approved'").get();
    auto_follows_24h.pending_approved=Number(pend?.n||0);
   }catch{}
  }
  const auto_fixes_24h={total:0,succeeded:0,failed:0,phone:0,web:0,rate_limit_backoffs:0};
  try{
   for(const line of fs.readFileSync(path.join(this.dir,'digests.jsonl'),'utf8').split('\n').filter(Boolean)){
    let r;try{r=JSON.parse(line);}catch{continue;}
    if(!r.self_fix||!(r.at>from&&r.at<=now))continue;
    auto_fixes_24h.total++;
    if(r.ok)auto_fixes_24h.succeeded++;else auto_fixes_24h.failed++;
    if(r.action==='recover_web')auto_fixes_24h.web++;else auto_fixes_24h.phone++;
   }
  }catch{}
  if(this.has('events')){
   try{
    auto_fixes_24h.rate_limit_backoffs=Number(this.db.prepare("SELECT count(*) n FROM events WHERE type='device.rate_limit_backoff' AND created>? AND created<=?").get(from,now)?.n||0);
   }catch{}
  }
  const faultByDev=new Map();
  for(const d of allDevices){
   let df={};try{df=JSON.parse(d.faults||'{}');}catch{}
   for(const [plat,fcode] of Object.entries(df)){
    if(!fcode||faultByDev.has(d.id))continue;
    faultByDev.set(d.id,{device_id:d.id,name:NAMES[d.id]||nameOf(d.id),platform:plat,code:String(fcode),source:'device_fault'});
   }
  }
  if(this.has('accounts')){
   try{
    for(const acc of this.db.prepare('SELECT id,platform,device_id,auth_state FROM accounts').all()){
     if(!BAD_ACCOUNT_AUTH.has(acc.auth_state))continue;
     const devId=acc.device_id||acc.id;
     if(!faultByDev.has(devId))faultByDev.set(devId,{device_id:devId,name:NAMES[devId]||nameOf(devId),platform:acc.platform||devicePlatform(devId),code:`ACCOUNT_AUTH:${acc.auth_state}`,source:'account_auth'});
    }
   }catch{}
  }
  for(const [devId,val] of Object.entries({...(this.state.heldAlerts||{}),...(this.state.alerts||{})})){
   if(!faultByDev.has(devId))faultByDev.set(devId,{device_id:devId,name:NAMES[devId]||nameOf(devId),platform:devicePlatform(devId),code:String(val),source:'watcher_alert'});
  }
  const heldData=readOvernightHeld(this.overnightHeldFile);
  const notes_24h=this.checkup?this.checkup.notes(from).slice(-20):[];
  return {
   schema:'crawler_daily_summary_v1',
   generated_at:new Date(now).toISOString(),
   window_hours:24,
   reads_24h:{total:totalReads,succeeded:totalSucceeded,failed:totalFailed,by_platform:byPlatform,by_device:byDevice},
   platform_share,
   auto_follows_24h,
   auto_fixes_24h,
   active_device_faults:[...faultByDev.values()],
   ...brakeReport(this.db,now,{devices:allDevices,faulted:new Set([...faultByDev.values()].filter(f=>f.source!=='watcher_alert').map(f=>f.device_id)),nameOf:id=>NAMES[id]||nameOf(id)}),
   overnight_held_count:heldData.unreported.length,
   overnight_held_file:'overnight-held.json',
   notes_24h,
  };
 }
 writeDailySummarySnapshot(now=this.now(),opts={}){
  const snap=this.buildDailySummarySnapshot(now,opts);
  const tmp=`${this.dailySummaryFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp,JSON.stringify(snap,null,2)+'\n',{mode:0o600});
  fs.renameSync(tmp,this.dailySummaryFile);
  this.state.lastSummarySnapshotAt=now;
  return snap;
 }
 async summaries(now){
  const day=localDay(now),key=String(day);
  const local=now-day;
  if(local>=23.5*HOUR&&!this.state.summaries[key]){
   const stats=this.dayStats(day,now);
   const fleetShare=collectFleetShare(this.db,now);
   const webFaults=this.webFaultSummary(day,now);
   const warmup=this.warmupStatus(day);
   // The model gets yesterday's numbers, 65/25/10 platform share, zero-warmup state, and auto-recovered web faults.
   const codes=new Set(Object.values(stats.devices).flatMap(d=>Object.keys(d.codes)));
   const input={today:stats,yesterday:this.dayStats(day-DAY,day).devices,fleet_share:fleetShare,warmup_status:warmup,web_faults_recovered:webFaults,
    code_meanings:Object.fromEntries([...codes].map(c=>[c,[...new Set(Object.entries(stats.devices).filter(([,d])=>c in d.codes).map(([id])=>meaningOf(c,id)))].filter(Boolean).join(' / ')||'no description'])),device_names:NAMES};
   const noted=this.checkup?this.checkup.notes(day):[];
   // Feishu is read by partners: summaries and reports go out in English.
   const pb=this.playbookContext();
   const answer=await this.ask('You review a multi-platform crawler day (XHS phones/web, Douyin web, Bilibili web, YouTube) for partners, in English, at most 6 short lines: throughput per device against yesterday, actual XHS/Douyin/Bilibili platform share vs the 65/25/10 target, zero-warmup status (follow/DM/post preserved), auto-recovered Douyin/Bili/XHS web faults or Bilibili rate-limit backoffs, and anything to check tomorrow. '+
    'Platforms or devices with 0 items and 0 errors (no queued tasks, e.g. YouTube) are normal idle capacity — do not flag them as missing data or anomalies. '+
    'Use only the numbers given; do not invent causes. If nothing stands out, say so in one line.'+(pb?'\n\n'+pb:''),JSON.stringify(input));
   const pctStr=v=>v===null||v===undefined?'0%':`${v}%`;
   const p24=fleetShare.actual_24h.pct,p7=fleetShare.actual_7d.pct;
   const shareLine=`- Platform share (24h / 7d vs ${FLEET_TARGET_SHARE.xiaohongshu}/${FLEET_TARGET_SHARE.douyin}/${FLEET_TARGET_SHARE.bili} target): XHS ${pctStr(p24.xiaohongshu)} / ${pctStr(p7.xiaohongshu)}, Douyin ${pctStr(p24.douyin)} / ${pctStr(p7.douyin)}, Bilibili ${pctStr(p24.bili)} / ${pctStr(p7.bili)}`;
   const warmupLine=warmup.phone_warmup_off&&warmup.web_browse_off
    ?`- Warmup: OFF (phone=0m, web_browse=0m; follow/DM/post & putDown active)`
    :`- Warmup: phone=${warmup.phone_warmup_off?'OFF':warmup.phone_warmup_min+'m'}, web_browse=${warmup.web_browse_off?'OFF':warmup.web_browse_min+'m'}`;
   const recText=webFaults.auto_recovered.length
    ?webFaults.auto_recovered.map(r=>`${r.device}:${r.code}(${r.ok?'ok':'fail'})`).join(', ')
    :'none';
   const rlText=webFaults.rate_limit_backoffs.length
    ?webFaults.rate_limit_backoffs.map(r=>`${r.device}:${r.code}${r.repeat?'(repeat)':''}`).join(', ')
    :'none';
   const faultLine=`- Web auto-recoveries: ${recText}; rate-limit backoffs: ${rlText}`;
   const text=`Crawler watcher daily summary (${stamp(now).slice(0,10)})\n`+Object.entries(stats.devices).map(([d,s])=>`- ${d}: ${s.items} items, ${s.ok} succeeded, errors ${JSON.stringify(s.codes)}`).join('\n')+`\n${shareLine}\n${warmupLine}\n${faultLine}\n- Brakes ${stats.brakes}, detections ${stats.incidents.length}`+noted.map(n=>`\n- Noted: ${n}`).join('')+`\n\n${answer||''}`;
   this.writeDailySummarySnapshot(now);
   this.journal('일일 요약',text);
   if(this.env().WATCHER_DAILY_FEISHU==='1')await this.feishu(text,{tier:'action',key:`daily-summary:${key}`,source:'crawler-watcher',alreadyJournaled:true});
   this.state.summaries[key]=true;
  }
  for(const checkpoint of [2,7]){
   const due=this.state.startedAt+checkpoint*DAY,flag='report'+checkpoint;
   if(now>=due&&!this.state.summaries[flag]){
    const stats=this.dayStats(this.state.startedAt,now);
    const answer=await this.ask('You review Xiaohongshu crawler pacing. Write a report in English: which sequence/number combinations preceded detections, the ranges that stayed safe, and up to 5 values in config/pacing.json human_v1 to change, with reasons. Make no claim without evidence.',JSON.stringify(stats));
    const text=`Crawler watcher day-${checkpoint} report\n- Items in period: ${Object.entries(stats.devices).map(([d,s])=>`${d} ${s.items}`).join(', ')}\n- Brakes ${stats.brakes}, detections ${stats.incidents.length}\n\n${answer||'(no local model answer)'}`;
    this.journal(`${checkpoint}일차 보고`,text);
    if(this.env().WATCHER_DAILY_FEISHU==='1')await this.feishu(text,{tier:'action',key:`checkpoint:${checkpoint}`,source:'crawler-watcher',alreadyJournaled:true});
    this.state.summaries[flag]=true;
   }
  }
 }
 // The brain must not go quiet unnoticed: tell people once when the local
 // model has been unreachable for 10 minutes, and once when it is back.
 async modelHealth(now){
  const source=this.llmSource();
  if(!source)return;
  let up=false,served=null;
  try{
   const res=await this.fetchImpl(source.base_url.replace(/\/$/,"")+"/v1/models",{method:"GET",signal:AbortSignal.timeout(8000)});up=!!res.ok;
   // The local proxy names the model it serves now; deploys change it (DeepSeek-V4.1 -> hy4 on 12-04).
   if(up)try{const d=await res.json();served=d.served_model||d.data?.find(x=>x.id===source.model)?.served_model||null;}catch{}
  }catch{}
  const m=this.state.model=this.state.model||{};
  if(up){
   const name=served||m.served||source.model;
   if(m.alerted)await this.feishu("Local model "+name+" is back online ("+stamp(now).slice(11)+"). Analysis and drafting resume.",{tier:'infra',key:'model:online',source:'crawler-watcher'});
   else if(m.served&&served&&m.served!==served){
    this.journal("모델 교체",m.served+" → "+served);
    await this.feishu("Local model switched: "+m.served+" → "+served+" ("+stamp(now).slice(11)+"). Analysis, DM and post drafting now use "+served+".",{tier:'infra',key:'model:switched:'+served,source:'crawler-watcher',alreadyJournaled:true});
   }
   this.state.model={up:true,checked:now,served:served||m.served||null};return;
  }
  m.downSince=m.downSince||now;m.up=false;m.checked=now;
  if(!m.alerted&&now-m.downSince>=10*MIN){
   m.alerted=true;
   this.journal("모델 꺼짐",(m.served||source.model)+" 응답 없음, "+stamp(m.downSince)+"부터");
   await this.feishu("Local model "+(m.served||source.model)+" has been offline since "+stamp(m.downSince).slice(11)+". Crawling continues; incident analysis, DM and post drafting are paused until it is back.",{tier:'action',key:'model:offline',source:'crawler-watcher',alreadyJournaled:true});
  }
 }
 // ---- fix drafts (tools/fixer/draft.js, its own timer) ----
 // People hear only about a draft that passed every check; the rest is journaled.
 async fixDrafts(){
  const root=path.join(this.runtime,'fix-drafts');let names=[];
  try{names=fs.readdirSync(root).sort();}catch{return;}
  const seen=(this.state.fixDrafts??={});
  for(const id of names){
   let r;try{r=JSON.parse(fs.readFileSync(path.join(root,id,'report.json'),'utf8'));}catch{continue;}
   if(r?.schema!=='fix_draft_v1')continue;
   const stageKey=r.deploy_status?`${r.status}:${r.deploy_status}`:r.status;
   if(seen[id]===stageKey)continue;
   const who=operator.modelName(r.model),where=`${r.request.failure} during ${r.request.op} on ${nameOf(r.request.device)} (${r.times} times in 14 days)`;
   if(r.deploy_status==='auto_deployed'){
    if(!await this.feishu(`Auto-deployed Tier-1 fix by ${who} (${String(r.deploy_commit||'').slice(0,7)}): ${where}\nCause: ${r.cause}\nChange: ${r.change}\nFiles: ${(r.files||[]).join(', ')}\nCanary is watching the next 3 attempts and will auto-revert on regression (runtime/fix-drafts/${id}).`,{tier:'infra',key:`fixdraft:deployed:${id}`,source:'crawler-watcher'}))continue;
   }else if(r.deploy_status==='canary_reverted'){
    if(!await this.feishu(`Canary auto-reverted Tier-1 fix (${String(r.deploy_commit||'').slice(0,7)} -> ${String(r.canary?.revert_commit||'').slice(0,7)}): ${where}\nReason: ${r.canary?.verdict?.reason||'regression detected'} (runtime/fix-drafts/${id}).`,{tier:'action',all:true,key:`fixdraft:reverted:${id}`,source:'crawler-watcher'}))continue;
   }else if(r.status==='draft'&&!seen[id]){
    if(!await this.feishu(`Fix draft by ${who}, not live: ${where}\nCause: ${r.cause}\nChange: ${r.change}\nFiles: ${(r.files||[]).join(', ')}\nAll tests pass, and its new test fails without the change. It can still be wrong, so a person or supervisor (Tier ${r.tier||2}) must review it before it is used (runtime/fix-drafts/${id}).`,{tier:'infra',key:`fixdraft:draft:${id}`,source:'crawler-watcher'}))continue;
   }
   this.journal(`수정 초안 ${stageKey} · ${r.request.failure}`,`- ${where}\n- ${r.reason||r.cause||r.missing||'-'}\n- ${id}, ${r.turns??0}단계, ${r.seconds}초`);
   seen[id]=stageKey;
  }
 }
 async refreshBehaviorPlan(now){
  if(process.env.NODE_TEST_CONTEXT&&this.settings.WATCHER_ENABLE_RHYTHM_PLAN!=='1')return null;
  if(!this.has('attempts')||!this.has('device_pacing'))return null;
  try{
   const pacingCfg=JSON.parse(fs.readFileSync(path.join(__dirname,'..','..','config','pacing.json'),'utf8'));
   const outFile=path.join(this.dir,'rhythm-plan.json');
   const histFile=path.join(this.dir,'rhythm-history.jsonl');
   const res=await planDailyRhythm({db:this.db,pacingCfg,ask:(s,u,o)=>this.ask(s,u,o),outFile,historyFile:histFile,now});
   if(res?.planned?.length){
    this.journal('Qwen anti-bot rhythm plan',res.planned.map(p=>`- ${p.device_id} (${p.tier}): daily_cap=${p.daily_cap}, gap_x=${p.gap_multiplier}, style=${p.burst_style}, prebrake=${p.friction_prebrake} — ${p.reason}`).join('\n'));
   }
   return res;
  }catch{return null;}
 }
 async triageIncidentVision(device,code,now){
  if(!TRIAGE_CODES.has(code)||!device?.serial)return null;
  if(process.env.NODE_TEST_CONTEXT&&!this.visionTriage)return null;
  if(this.visionTriage)return this.visionTriage(device,code,now);
  const src=this.llmSource();if(!src)return null;
  return triagePhoneError({serial:device.serial,code,source:src,logFile:path.join(this.dir,'vision-triage.jsonl'),now}).catch(()=>null);
 }
 async dismissVisionPopup(device,code,triage,now){
  if(!device?.serial||!triage||triage.class!=='harmless_popup')return null;
  if(this.visionDismiss)return this.visionDismiss(device,code,triage,now);
  if(process.env.NODE_TEST_CONTEXT)return null;
  try{
   const adb=new AndroidAdb(device.serial);
   const res=await dismissPhonePopupWithVision({adb,serial:device.serial,code,triage,logFile:path.join(this.dir,'vision-triage.jsonl'),now});
   if(res?.dismissed){
    this.journal(`Vision 팝업 자동 해제 · ${device.id}`,`- 원인 ${code}\n- Qwen Vision 판별: harmless_popup (${triage.reason||'-'})\n- 실행: ${res.action} (${res.tapped_label||JSON.stringify(res.tapped_point)}) -> 화면 전환 확인`);
   }
   return res;
  }catch{return null;}
 }
 async cycle(){
  const now=this.now();
  await this.modelHealth(now);this.save();
  await this.refreshBehaviorPlan(now);this.save();
  // Save after each step so a stop never repeats a delivered alert or report.
  // Collect incident facts first so alerts() can emit 1 consolidated P0 alert per device with full context.
  const inc=await this.incidents(now,{deferAlert:true});this.save();
  await this.alerts(now,{incidentContext:inc.byDevice});this.save();
  await this.dispatchIncidents(inc.collected);this.save();
  await this.fixDrafts();this.save();
  await this.webAuthHealth(now);this.save();
  if(this.checkup){await this.checkup.cycle(now);this.save();}
  await this.weeklyReflection(now);this.save();
  await this.summaries(now);this.save();
  if(this.guard){await this.guard.cycle(now);this.save();}
  if(!fs.existsSync(this.dailySummaryFile)||now-(this.state.lastSummarySnapshotAt||0)>=15*MIN){this.writeDailySummarySnapshot(now);}
  this.state.lastCycle=now;this.save();
  // One small status file per watcher, the same shape for every agent.
  const day=localDay(now);
  const status={agent:AGENT,at:now,until:Number.isFinite(this.until)?this.until:null,open_alerts:this.state.alerts,
   self_fixes_today:Object.fromEntries(Object.entries(this.state.fixes).filter(([,f])=>f.day===day).map(([id,f])=>[id,f.n])),
   llm_calls_last_hour:this.state.llm.filter(t=>t>now-HOUR).length,model:{name:this.state.model?.served||this.llmSource()?.model||null,up:this.state.model?.up??null,down_since:this.state.model?.downSince||null},
   ...(this.checkup?{checkup:this.state.checkup?.last||null}:{}),...(this.guard?{guard:this.guard.view(now)}:{}),rss_mb:Math.round(process.memoryUsage().rss/1048576)};
  fs.writeFileSync(path.join(this.dir,'status.json.tmp'),JSON.stringify(status));fs.renameSync(path.join(this.dir,'status.json.tmp'),path.join(this.dir,'status.json'));
 }
 async run({onError=()=>{}}={}){
  this.journal('watcher 시작',`종료 ${Number.isFinite(this.until)?stamp(this.until):'없음(상시)'}, 주기 ${Math.round(this.intervalMs/MIN)}분, 모델 ${this.llmSource()?.model||'없음(증거만 기록)'}`);this.save();
  while(this.now()<this.until){
   try{await this.cycle();}catch(error){onError(error);}
   // Alerts and incidents are checked every 5 minutes; heavier work is throttled by state.
   await new Promise(resolve=>setTimeout(resolve,Math.min(this.intervalMs,Math.max(1000,this.until-this.now()))));
  }
  this.journal('watcher 종료','기간 만료');this.save();
 }
}

if(require.main===module){
 const runtime=path.resolve(process.env.CRAWLER_RUNTIME_DIR||'runtime');
 const until=process.env.WATCHER_UNTIL?Date.parse(process.env.WATCHER_UNTIL):Infinity;
 if(Number.isNaN(until)){process.stderr.write('WATCHER_UNTIL must be an ISO time when set\n');process.exit(2);}
 const watcher=new Watcher({runtime,env:config.settings(),until});
 // WATCHER_GUARD=0 turns the hourly pattern review and job pre-flight off.
 if(process.env.WATCHER_GUARD!=='0')watcher.guard=new (require('./guard').Guard)(watcher);
 // WATCHER_CHECKUP=0 turns the three-hourly overall check off.
 if(process.env.WATCHER_CHECKUP!=='0')watcher.checkup=new (require('./checkup').Checkup)(watcher);
 watcher.run({onError:e=>process.stderr.write('[watcher] '+(e.code||e.message)+'\n')})
  .then(()=>process.exit(0),e=>{process.stderr.write(String(e)+'\n');process.exit(1);});
}
module.exports={Watcher,DETECTION,SELF_FIX,WEB_SELF_FIX,explainAlert};
