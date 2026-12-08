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
const {incidentFacts,prompt:factPrompt,parseAnswer,fallback,factLine,codeScreen,REVIEW,GLOSSARY}=require('./facts');
const {loadProfile}=require('../../service/pacer');
const {appEnds,uiCode,APP_ENDED_CODES}=require('../../service/store');
const {APP_ENDS_PER_DAY,phoneDay}=require('../../service/connection_recovery');
const operator=require('./operator');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,OFFSET=8*HOUR;
const localDay=ms=>Math.floor((ms+OFFSET)/DAY)*DAY-OFFSET;
const stamp=ms=>new Date(ms+OFFSET).toISOString().slice(0,16).replace('T',' ');
const AGENT='crawler',FIX_PER_DAY=3,LLM_PER_HOUR=6;
// Feishu readers know the phones by name, and must see who decided: the local
// model, or the fixed rule while it gives no usable answer.
const NAMES={'android:7e9c701e':'Redmi','android:c7dee0b3':'OPPO','web:xhs:default':'web'};
const nameOf=id=>NAMES[id]?`${NAMES[id]} (${id})`:id;
// Why a post still has no cover, in words a partner can act on.
const COVER_REASONS={POST_URL_NOT_A_NOTE:'the registered link is not a note (for example a profile link); the creator must submit the note link',
 SHORT_LINK_UNRESOLVED:'the short link does not resolve to a note yet',COVER_NOT_OBSERVED:'no read has seen this note\'s images yet',
 CRAWL_BUDGET_SPENT:'waiting for a crawler read of the note (today\'s read budget is used)',LIFECYCLE_PENDING:'the campaign is changing state',
 PLATFORM_NOT_READ:'covers are read for Xiaohongshu posts only',COVER_NOT_STORED:'ROCK-HOUSE did not store the picture'};
const coverReason=code=>COVER_REASONS[code]||(/^CRAWL_/.test(code||'')?'the crawler read of the note failed':/^COVER_/.test(code||'')?'the cover image could not be fetched':'ROCK-HOUSE refused the cover');
const HELD_REASONS={REGISTRATION_PENDING:'accepted, but not written to ROCK-HOUSE yet',ACCEPTANCE_PENDING:'found, but the next post search has not registered it yet',
 ACTUAL_NOTE_URL_REQUIRED:'no share link could be read from the post yet',BEFORE_VISIT:'published before the recorded visit; check the visit date',
 POI_CONFLICT:'its location tag is another store; a person must check it in the Watch review',EXCLUDED_VENUE_CONFLICT:'it names an excluded branch; a person must check it in the Watch review',
 RELEVANCE_REVIEW_REQUIRED:'it names the venue but its content does not fit; a person must check it in the Watch review'};
function explainAlert(code){
 const [kind,detail='']=code.split(':');
 return ({SELF_FIX_LIMIT:`stopped: the automatic fix was already used ${FIX_PER_DAY}/${FIX_PER_DAY} times today; last error ${detail}. It stays stopped until a person looks or tomorrow.`,
  SELF_FIX_FAILED:`stopped: the automatic fix did not bring it back (${detail}).`,
  FAILED_IN_ROW_3:`stopped: 3 failures in a row (${detail}); not fixed automatically.`,
  PHONE_NEEDS_REPAIR:`stopped (${detail||'unknown'}); this error is not on the automatic-fix list.`,
  PACING_STOPPED:`resting for the rest of the day after a platform signal (${detail}).`,
  WARMUP_FAILED:`warm-up failed (${detail}).`,
  PHONE_DISCONNECTED:'not connected for 30+ minutes: the PC cannot see it over USB. Check the cable and power, and that USB is set to "File transfer" with USB debugging on (not MIDI / charging only).'}[kind])||code;
}
const SELF_FIX=new Set(['PHONE_FIRST_PAGE_UNOBSERVED','PHONE_PAGE_RESPONSE_UNOBSERVED','UI_BLOCKED_BY_OVERLAY',
 'APP_MAIN_PROCESS_MISMATCH','APP_NOT_READY','OBSERVER_DETACHED','QUICK_FILTER_RESET_UNAVAILABLE',
 'FILTER_RESET_UNAVAILABLE','SORT_CONTROL_UNAVAILABLE','SORT_OPTION_UNAVAILABLE',
 'APP_WARNING_CANCEL_UNAVAILABLE','APP_WARNING_DISMISS_FAILED','ADB_COMMAND_UNSUPPORTED',
 'UI_CONTROL_AMBIGUOUS','UI_CONTROL_NOT_FOUND','SEARCH_CONTROL_UNAVAILABLE','SEARCH_INPUT_UNAVAILABLE']);
const DETECTION=new Set(['VERIFICATION_REQUIRED','CRAWLER_VERIFICATION_REQUIRED','LOGIN_OR_VERIFICATION_REQUIRED','LOGIN_REQUIRED',
 'XHS_ACCESS_RESTRICTED','XHS_NOTE_IDS_ALTERED','CRAWLER_ACCESS_RESTRICTED','ACCESS_RESTRICTED','UI_BLOCKED_BY_OVERLAY','PHONE_CAPTCHA']);

function readEnv(file){
 const env={};try{for(const line of fs.readFileSync(file,'utf8').split('\n')){const m=line.match(/^([A-Z0-9_]+)=(.*)$/);if(m)env[m[1]]=m[2].trim().replace(/^"|"$/g,'');}}catch{}
 return env;
}

// The model source of the agent work; null unless it is the local one.
function localSource(analysisRoot){
 try{
  const settings=JSON.parse(fs.readFileSync(path.join(analysisRoot,'runtime','llm-settings.json'),'utf8'));
  const catalog=JSON.parse(fs.readFileSync(path.join(analysisRoot,'core','llm','sources.json'),'utf8'));
  const source=catalog[settings.agent||settings.pipeline];
  return source?.provider==='local'?source:null;   // never a metered source
 }catch{return null;}
}

class Watcher {
 constructor({runtime,analysisRoot,until=Infinity,intervalMs=5*MIN,now=Date.now,fetchImpl=fetch,startedAt,service}){
  Object.assign(this,{runtime,analysisRoot,until,intervalMs,now,fetchImpl,serviceOverride:service});
  this.dir=path.join(runtime,'watcher');fs.mkdirSync(this.dir,{recursive:true,mode:0o700});
  this.stateFile=path.join(this.dir,'state.json');
  this.state={cursor:0,eventCursor:0,inputOffsets:{},alerts:{},summaries:{},fixes:{},llm:[],startedAt:startedAt||now(),...this.load()};
  this.state.fixes=this.state.fixes||{};this.state.llm=this.state.llm||[];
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
 llmSource(){return localSource(this.analysisRoot);}
 async ask(system,user,{maxTokens=600,timeoutMs=300000}={}){
  const source=this.llmSource();if(!source)return null;
  // The model is shared with other agent work; keep this watcher's share small.
  const now=this.now();this.state.llm=this.state.llm.filter(t=>t>now-HOUR);
  if(this.state.llm.length>=LLM_PER_HOUR)return null;
  this.state.llm.push(now);
  try{
   const res=await this.fetchImpl(source.base_url.replace(/\/$/,'')+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
    // Reasoning per sources.json ('none' by default): the qwen3.8 served on 12-04
    // spent 400+ tokens thinking even at 'low', leaving these short budgets empty.
    body:JSON.stringify({model:source.model,temperature:0.2,max_tokens:maxTokens,reasoning_effort:source.reasoning_effort||'none',messages:[{role:'system',content:system},{role:'user',content:user}]}),
    signal:AbortSignal.timeout(timeoutMs)});
   if(!res.ok)return null;const body=await res.json();
   return String(body.choices?.[0]?.message?.content||'').trim()||null;
  }catch{return null;}
 }

 // ---- Feishu ----
 env(){return readEnv(path.join(this.analysisRoot,'.env'));}
 async feishuToken(){
  const env=this.env(),secret=env.FEISHU_APP_SECRET||env.PIPELINE_AGENT_APP_SECRET;
  if(!env.FEISHU_APP_ID||!secret)return null;
  try{const t=await (await this.fetchImpl('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({app_id:env.FEISHU_APP_ID,app_secret:secret}),signal:AbortSignal.timeout(15000)})).json();return t.tenant_access_token||null;}catch{return null;}
 }
 async feishu(text,{all=false}={}){
  const env=readEnv(path.join(this.analysisRoot,'.env')),secret=env.FEISHU_APP_SECRET||env.PIPELINE_AGENT_APP_SECRET;
  if(!env.FEISHU_APP_ID||!secret||!env.FEISHU_CHAT_ID)return false;
  try{
   const O='https://open.feishu.cn/open-apis';
   const t=await (await this.fetchImpl(O+'/auth/v3/tenant_access_token/internal',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({app_id:env.FEISHU_APP_ID,app_secret:secret}),signal:AbortSignal.timeout(15000)})).json();
   if(!t.tenant_access_token)return false;
   const content={text:(all?'<at user_id="all">All</at>\n':'')+text};
   const r=await (await this.fetchImpl(O+'/im/v1/messages?receive_id_type=chat_id',{method:'POST',headers:{Authorization:'Bearer '+t.tenant_access_token,'Content-Type':'application/json'},
    body:JSON.stringify({receive_id:env.FEISHU_CHAT_ID,msg_type:'text',content:JSON.stringify(content)}),signal:AbortSignal.timeout(15000)})).json();
   return r.code===0;
  }catch{return false;}
 }

 // ---- crawler service (the self-fix uses only its guarded repair route) ----
 service(){
  if(this.serviceOverride)return this.serviceOverride;
  const env=readEnv(path.join(this.analysisRoot,'.env')),home=process.env.HOME||'';
  const file=(env.CRAWLER_SERVICE_TOKEN_FILE||'').replace('$HOME',home).replace(/^~(?=\/)/,home);
  try{return env.CRAWLER_SERVICE_URL&&file?{url:env.CRAWLER_SERVICE_URL,token:fs.readFileSync(file,'utf8').trim()}:null;}catch{return null;}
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
 // Decide for one unavailable phone: rest, fix now, or alert a person.
 fixPlan(d,now){
  // A failure of one keyword/profile (scope "item") says nothing about the
  // phone, so it neither counts toward three in a row nor hides a phone fault.
  const rows=this.db.prepare("SELECT rowid seq,state,error,finished FROM attempts WHERE device_id=? AND finished IS NOT NULL AND NOT (state='failed' AND coalesce(json_extract(error,'$.scope'),'')='item') ORDER BY rowid DESC LIMIT 3").all(d.id);
  const last=rows[0];if(!last||last.state!=='failed')return {alert:'PHONE_NEEDS_REPAIR'};
  let code=null,ended=false;try{const e=JSON.parse(last.error);code=e.code;ended=APP_ENDED_CODES.has(uiCode(e));}catch{}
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
 async decide(d,seq,now,options,reconnectsToday=0){
  const facts=operator.caseFacts(this.db,{device:d.id,seq,now,reconnectsToday,reconnectLimit:FIX_PER_DAY});
  const {system,user}=operator.prompt(facts,options);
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
 get modelName(){return operator.modelName(this.state.model?.served);}
 async selfFix(d,plan,now){
  const {seq,code,fixes}=plan,decision=await this.decide(d,seq,now,this.guard?['reconnect','rest']:['reconnect'],fixes.n);
  let minutes=0,restError=null;
  if(decision?.action==='rest'){
   const [lo,hi]=operator.REST_MIN,r=await this.guard.rest(d.id,lo+seq%(hi-lo+1),['OPERATOR_REST'],now);
   if(r.ok)minutes=r.minutes;else restError=r.code;
  }
  const result=await this.repair(d.id);
  this.state.fixes[d.id]={day:fixes.day,n:fixes.n+1,lastSeq:seq,lastResult:result.ok?'repaired':result.code};
  this.save();
  const record={agent:AGENT,at:this.now(),device:d.id,self_fix:code,ok:result.ok,result:result.code||'ready',fixes_today:fixes.n+1,
   decided_by:decision?'model':'rule',action:decision?.action||'reconnect',rest_min:minutes,...(restError?{rest_error:restError}:{})};
  this.append('digests.jsonl',JSON.stringify(record)+'\n');
  this.journal(`자가 수정 ${result.ok?'성공':'실패'} · ${d.id}`,`- 원인 ${code}\n- 판단(${decision?this.modelName:'고정 규칙, 모델 답 없음'}): ${decision?`${decision.action}. ${decision.why}`:'reconnect'}${minutes?` (${minutes}분 휴식)`:''}\n${decision?.code_change?`- 코드 수정 요청: ${decision.code_change}\n`:''}- 결과 ${record.result}, 오늘 ${record.fixes_today}/${FIX_PER_DAY}회`);
  await this.feishu(`Crawler auto-fix by ${decision?this.modelName:'the fixed rule (the local model gave no usable answer)'}: ${nameOf(d.id)} after ${code} -> `+
   `${!result.ok?'still down: '+record.result:minutes?`rests ${minutes} min, then back to work`:'back to work'} (${record.fixes_today}/${FIX_PER_DAY} today)`+
   (decision?`\nWhy: ${decision.why}`:'')+(decision?.code_change?`\nOur code to look at: ${decision.code_change}`:''));
  return result.ok;
 }

 // Told once a day; the service returns the phone after 05:00.
 async dayRest(d,code,now){
  const told=(this.state.dayRest??={}),day=phoneDay(now);
  if(told[d.id]===day)return;
  this.journal(`하루 쉼 · ${d.id}`,`- 앱이 오늘 ${APP_ENDS_PER_DAY}번 꺼짐 (마지막 ${code}), 05:00까지 쉼`);
  if(await this.feishu(`Crawler: ${nameOf(d.id)} rests until 05:00. The XHS App ended ${APP_ENDS_PER_DAY} times under it today (last ${code}), and the rule is to leave the phone alone for the day.`))told[d.id]=day;
 }

 // ---- cycle ----
 async alerts(now){
  const day=localDay(now),wanted={},explain={};
  for(const d of this.db.prepare("SELECT id,health,quarantined,faults FROM devices WHERE kind='android'").all()){
   const codes=[];
   if(d.health==='unavailable'&&!d.quarantined){
    let faults={};try{faults=JSON.parse(d.faults||'{}');}catch{}
    const plan=Object.keys(faults).length?{alert:'PHONE_NEEDS_REPAIR:'+Object.values(faults)[0]}:this.fixPlan(d,now);
    if(plan.alert){codes.push(plan.alert);if(plan.ask)explain[d.id]={d,seq:plan.ask};}
    else if(plan.dayRest)await this.dayRest(d,plan.dayRest,now);
    else if(plan.fix&&!await this.selfFix(d,plan.fix,now))codes.push('SELF_FIX_FAILED:'+plan.fix.code);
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
   if(codes.length)wanted[d.id]=codes.join(',');
  }
  for(const [id,value] of Object.entries(wanted)){
   if(this.state.alerts[id]===value)continue;
   const lines=value.split(',').map(c=>`- ${explainAlert(c)} [${c}]`).join('\n');
   const x=explain[id],decision=x?await this.decide(x.d,x.seq,now,['person'],this.state.fixes[id]?.day===day?this.state.fixes[id].n:0):null;
   const reading=decision?`\n${this.modelName}: ${decision.why}`+(decision.code_change?`\nOur code to look at: ${decision.code_change}`:''):'';
   if(await this.feishu(`Crawler watcher alert (person needed): ${nameOf(id)}\n${lines}${reading}`,{all:true}))this.state.alerts[id]=value;
  }
  for(const id of Object.keys(this.state.alerts))if(!wanted[id])delete this.state.alerts[id];
 }
 async incidents(now){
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
  }
  for(const incident of found){
   const seq=this.sequence(incident.device,incident.at);
   const record={agent:AGENT,...incident,sequence:seq};
   // Code first: facts, candidate causes, confidence. The model only picks a
   // candidate (or "unknown") and words it; out-of-bounds answers are dropped.
   const result=incidentFacts(incident,seq,this.inputs(incident.device,incident.at-30*MIN,incident.at+MIN),this.pacingContext(incident.device,seq));
   const {system,user}=factPrompt(incident,result,this.reviewedIncidents());
   const picked=parseAnswer(await this.ask(system,user,{maxTokens:300}),result);
   const analysis=picked?{...picked,by:'model'}:fallback(result);
   analysis.screen=codeScreen(result.facts)||analysis.screen;
   const review=REVIEW[analysis.cause]||null;
   record.facts=result.facts;record.candidates=result.candidates;record.confidence=result.confidence;record.analysis=analysis;
   this.append('incidents.jsonl',JSON.stringify(record)+'\n');
   const screen=incident.labels?.length?incident.labels.slice(0,12).join(' | '):'';
   const causeLine=`${analysis.cause}: ${analysis.why} (confidence ${result.confidence}, set by rule; cause picked by ${analysis.by==='model'?'the local model from code-checked candidates':'code, local model unavailable or out of bounds'})`;
   this.journal(`탐지 ${incident.code} · ${incident.device} · ${incident.op||''}`,
    `- 의미: ${result.facts.meaning||'-'}\n- 사실(코드): ${factLine(result.facts)}\n`+(incident.overlay?`- 오버레이: ${incident.overlay}\n`:'')+(screen?`- 화면: ${screen}\n`:'')+
    `- 후보: ${result.candidates.map(c=>c.id).join(', ')||'없음'}\n- 원인: ${causeLine}\n- 검토할 값: ${review||'없음'}`);
   // Feishu is read by partners: written in English.
   await this.feishu(`Crawler interruption: ${nameOf(incident.device)} ${incident.code} at ${stamp(incident.at).slice(11)}`+(incident.op?` during ${incident.op}`:'')+
    (result.facts.meaning?`\nMeaning: ${result.facts.meaning}`:'')+(analysis.screen?`\nScreen: ${analysis.screen}`:screen?`\nScreen: ${screen}`:'')+
    `\nFacts (code): ${factLine(result.facts)}\nLikely cause: ${causeLine}`+
    `\nValue to review: ${review||'none (nothing in our pacing explains it)'}. Nothing was changed automatically.`);
  }
 }
 // Spacing rule and day cap of the device, for the facts.
 pacingContext(device,seq){
  let profile=null;try{profile=loadProfile(process.env.CRAWLER_PACING_PROFILE||'human_v1');}catch{}
  const kind=device.startsWith('web:')?'web':'android',p=profile?.[kind]||{};
  return {searchGapMin:p.op_caps?.['search.posts']?.gap_min?.[0]??null,dailyCap:p.devices?.[device]?.daily_cap??p.daily_cap??null,countToday:seq.pacing?.count_today??null};
 }
 // Past cases a person reviewed, given to the model as context only.
 reviewedIncidents(){try{return JSON.parse(fs.readFileSync(path.join(__dirname,'reviewed-incidents.json'),'utf8'));}catch{return [];}}
 newEvents(){
  if(!this.state.eventCursor)this.state.eventCursor=this.db.prepare('SELECT coalesce(max(seq),0) n FROM events').get().n;
  const rows=this.db.prepare("SELECT seq,type,created,payload FROM events WHERE seq>? AND type IN ('device.incident','device.login_required') ORDER BY seq LIMIT 200").all(this.state.eventCursor);
  return rows.map(r=>{this.state.eventCursor=r.seq;let p={};try{p=JSON.parse(r.payload);}catch{}return {...p,type:r.type,at:r.created};});
 }
 dayStats(from,to){
  const rows=this.db.prepare(`SELECT a.device_id,a.state,a.error FROM attempts a WHERE a.finished BETWEEN ? AND ?`).all(from,to);
  const by={};for(const r of rows){const d=by[r.device_id]||(by[r.device_id]={items:0,ok:0,codes:{}});d.items++;if(r.state==='succeeded')d.ok++;const c=r.error?JSON.parse(r.error).code:null;if(c)d.codes[c]=(d.codes[c]||0)+1;}
  const brakes=this.db.prepare("SELECT count(*) n FROM events WHERE type='device.pacing_brake' AND created BETWEEN ? AND ?").get(from,to).n;
  let incidents=[];try{incidents=fs.readFileSync(path.join(this.dir,'incidents.jsonl'),'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(i=>i.at>=from&&i.at<=to);}catch{}
  return {devices:by,brakes,incidents:incidents.map(i=>({at:stamp(i.at),device:i.device,code:i.code,analysis:i.analysis}))};
 }
 async summaries(now){
  const day=localDay(now),key=String(day);
  const local=now-day;
  if(local>=23.5*HOUR&&!this.state.summaries[key]){
   const stats=this.dayStats(day,now);
   // The model gets yesterday's numbers and what each code means, so it can
   // compare instead of guessing; it may say nothing stands out.
   const codes=new Set(Object.values(stats.devices).flatMap(d=>Object.keys(d.codes)));
   const input={today:stats,yesterday:this.dayStats(day-DAY,day).devices,code_meanings:Object.fromEntries([...codes].map(c=>[c,GLOSSARY[c]||'no description'])),
    device_names:NAMES};
   const noted=this.checkup?this.checkup.notes(day):[];
   // Feishu is read by partners: summaries and reports go out in English.
   const answer=await this.ask('You review a Xiaohongshu crawler day for partners, in English, at most 5 short lines: throughput per device against yesterday, failures by meaning (platform signal or our own UI miss), anything to check tomorrow. '+
    'Use only the numbers given; do not invent causes. If nothing stands out, say so in one line.',JSON.stringify(input));
   const text=`Crawler watcher daily summary (${stamp(now).slice(0,10)})\n`+Object.entries(stats.devices).map(([d,s])=>`- ${d}: ${s.items} items, ${s.ok} succeeded, errors ${JSON.stringify(s.codes)}`).join('\n')+`\n- Brakes ${stats.brakes}, detections ${stats.incidents.length}`+noted.map(n=>`\n- Noted: ${n}`).join('')+`\n\n${answer||''}`;
   this.journal('일일 요약',text);await this.feishu(text);
   this.state.summaries[key]=true;
  }
  for(const checkpoint of [2,7]){
   const due=this.state.startedAt+checkpoint*DAY,flag='report'+checkpoint;
   if(now>=due&&!this.state.summaries[flag]){
    const stats=this.dayStats(this.state.startedAt,now);
    const answer=await this.ask('You review Xiaohongshu crawler pacing. Write a report in English: which sequence/number combinations preceded detections, the ranges that stayed safe, and up to 5 values in config/pacing.json human_v1 to change, with reasons. Make no claim without evidence.',JSON.stringify(stats));
    const text=`Crawler watcher day-${checkpoint} report\n- Items in period: ${Object.entries(stats.devices).map(([d,s])=>`${d} ${s.items}`).join(', ')}\n- Brakes ${stats.brakes}, detections ${stats.incidents.length}\n\n${answer||'(no local model answer)'}`;
    this.journal(`${checkpoint}일차 보고`,text);await this.feishu(text);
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
   if(m.alerted)await this.feishu("Local model "+name+" is back online ("+stamp(now).slice(11)+"). Analysis and drafting resume.");
   else if(m.served&&served&&m.served!==served){
    this.journal("모델 교체",m.served+" → "+served);
    await this.feishu("Local model switched: "+m.served+" → "+served+" ("+stamp(now).slice(11)+"). Analysis, DM and post drafting now use "+served+".");
   }
   this.state.model={up:true,checked:now,served:served||m.served||null};return;
  }
  m.downSince=m.downSince||now;m.up=false;m.checked=now;
  if(!m.alerted&&now-m.downSince>=10*MIN){
   m.alerted=true;
   this.journal("모델 꺼짐",(m.served||source.model)+" 응답 없음, "+stamp(m.downSince)+"부터");
   await this.feishu("Local model "+(m.served||source.model)+" has been offline since "+stamp(m.downSince).slice(11)+". Crawling continues; incident analysis, DM and post drafting are paused until it is back.");
  }
 }
 // ---- ROCK-HOUSE post covers ----
 // xhs-analysis tools/post_cover_sweep.py (timer, every 30 min) gives every
 // registered post its cover and writes runtime/post-covers/invariant.json.
 // People hear once per set of posts still without a cover past the grace
 // period, once when every post has one again, and once when the sweep has
 // not completed for 3 hours (then the missing list itself is not trusted).
 async postCovers(now){
  let inv;try{inv=JSON.parse(fs.readFileSync(path.join(this.analysisRoot,'runtime','post-covers','invariant.json'),'utf8'));}catch{return;}
  if(inv?.schema!=='post_cover_invariant_v1')return;
  const s=(this.state.covers??={});
  const lastOk=Date.parse(inv.last_ok_at||inv.checked_at||'');
  const stale=!Number.isFinite(lastOk)||now-lastOk>=3*HOUR;
  if(stale){
   if(!s.stale&&await this.feishu(`ROCK-HOUSE post cover check has not completed since ${Number.isFinite(lastOk)?stamp(lastOk):'its start'}`+
    (inv.error?` (last error ${inv.error})`:'')+'. Covers of new posts may be missing; check post-cover-sweep.timer on the analysis host.'))s.stale=true;
   return;
  }
  if(s.stale&&await this.feishu('ROCK-HOUSE post cover check is completing again.'))s.stale=false;
  const overdue=(inv.missing||[]).filter(r=>r&&r.overdue);
  const key=overdue.map(r=>r.post_id).sort().join(',');
  if(key&&key!==s.alerted){
   const lines=overdue.slice(0,15).map(r=>`- ${r.campaign_title||r.campaign_id}: ${r.account_name||'unknown creator'} - ${coverReason(r.reason)} [${r.reason}]`);
   if(overdue.length>15)lines.push(`- and ${overdue.length-15} more`);
   if(await this.feishu(`ROCK-HOUSE post cover missing (person needed): ${overdue.length} post(s) still show no cover after ${inv.grace_hours||6} h\n${lines.join('\n')}`))s.alerted=key;
  }else if(!key&&s.alerted){
   if(await this.feishu('ROCK-HOUSE post covers: every listed post shows its cover again.'))s.alerted=null;
  }
 }
 // ---- campaign posts (owner 2026-12-07) ----
 // xhs-analysis tools/campaign_posts_check.py (timer, every 10 min) compares the
 // posts the Campaign Watch found with the ROCK-HOUSE list. Posts are registered
 // without asking; people only hear that a creator posted. They hear once about a
 // post still not registered after the grace period, about a campaign whose post
 // search keeps failing, and about a check that stopped, and once when it is over.
 async campaignPosts(now){
  let inv;try{inv=JSON.parse(fs.readFileSync(path.join(this.analysisRoot,'runtime','campaign-posts','invariant.json'),'utf8'));}catch{return;}
  if(inv?.schema!=='campaign_posts_v1')return;
  const s=(this.state.campaignPosts??={}),campaigns=inv.campaigns||[];
  // The searches are read from the local task store, so a ROCK-HOUSE outage does not hide them.
  const failing=(s.failing??={});
  for(const c of campaigns){
   const d=c.discovery||{};
   if(d.problem&&!failing[c.campaign_id]){
    const why=d.problem==='DISCOVERY_FAILING'?`failed ${d.failures} times in a row${d.code?` (${d.code})`:''}`:'has not finished on schedule';
    if(await this.feishu(`Campaign post search stopped (person needed): ${c.name}. The search for new creator posts ${why}; last success ${d.last_ok_at?stamp(Date.parse(d.last_ok_at)):'never'}. New posts of this campaign are not being found.`))failing[c.campaign_id]=now;
   }else if(!d.problem&&failing[c.campaign_id]){
    if(await this.feishu(`Campaign post search works again: ${c.name}.`))delete failing[c.campaign_id];
   }
  }
  const lastOk=Date.parse(inv.last_ok_at||'');
  if(!Number.isFinite(lastOk)||now-lastOk>=HOUR){
   if(!s.stale&&await this.feishu(`Campaign post check has not completed since ${Number.isFinite(lastOk)?stamp(lastOk):'its start'}`+
    (inv.error?` (last error ${inv.error})`:'')+'. New campaign posts are not announced until it does; check campaign-posts-check.timer on the analysis host.'))s.stale=true;
   if(s.stale)return;
  }else if(s.stale&&await this.feishu('Campaign post check is completing again.'))s.stale=false;
  // A post is known by its note; a link nobody has opened yet, by its ROCK-HOUSE id.
  const ids=p=>[p.post_id,p.note_id].filter(Boolean);
  if(!s.seen){s.seen=Object.fromEntries(campaigns.flatMap(c=>(c.posts||[]).flatMap(ids)).map(id=>[id,now]));}
  for(const c of campaigns){
   const fresh=(c.posts||[]).filter(p=>ids(p).length&&!ids(p).some(id=>s.seen[id]));
   const when=p=>p.published_at?` (${stamp(Date.parse(p.published_at)).slice(5,16)})`:'';
   const who=p=>p.creator||'A creator',title=p=>p.title?` "${p.title}"`:' a note';
   for(let i=0;i<fresh.length;i+=15){
    const part=fresh.slice(i,i+15);
    const text=part.length===1?`New campaign post: ${who(part[0])}, who joined the ${c.name} campaign, posted${title(part[0])}${when(part[0])}.\n${part[0].url||''}`.trim()
     :`New campaign posts: creators who joined the ${c.name} campaign posted ${part.length} notes.\n`+part.map(p=>`- ${who(p)}:${title(p)}${when(p)} ${p.url||''}`.trimEnd()).join('\n');
    if(!await this.feishu(text))break;
    for(const id of part.flatMap(ids))s.seen[id]=now;
   }
   // The same post keeps both its names, so a link opened later is not a new post.
   for(const p of c.posts||[])if(ids(p).some(id=>s.seen[id]))for(const id of ids(p))s.seen[id]??=now;
  }
  const late=(s.late??={}),missing=new Map(campaigns.flatMap(c=>(c.missing||[]).map(m=>[m.note_id,{...m,campaign:c.name}])));
  const fresh=[...missing.values()].filter(m=>m.overdue&&!late[m.note_id]);
  if(fresh.length){
   const lines=fresh.slice(0,15).map(m=>`- ${m.campaign}: ${m.creator||'unknown creator'}${m.title?` "${m.title}"`:''} - ${HELD_REASONS[m.reason]||'not registered'} [${m.reason}]`);
   if(fresh.length>15)lines.push(`- and ${fresh.length-15} more`);
   if(await this.feishu(`Campaign post not on ROCK-HOUSE: ${fresh.length} found post(s) still not registered after ${inv.grace_hours||2} h\n${lines.join('\n')}`))for(const m of fresh)late[m.note_id]=now;
  }
  const open=Object.keys(late);
  if(open.length&&!open.some(id=>missing.has(id))&&await this.feishu('Campaign posts: no found post is waiting for ROCK-HOUSE any more.'))s.late={};
 }
 // ---- fix drafts (tools/fixer/draft.js, its own timer) ----
 // People hear only about a draft that passed every check; the rest is journaled.
 async fixDrafts(){
  const root=path.join(this.runtime,'fix-drafts');let names=[];
  try{names=fs.readdirSync(root).sort();}catch{return;}
  const seen=(this.state.fixDrafts??={});
  for(const id of names){
   if(seen[id])continue;
   let r;try{r=JSON.parse(fs.readFileSync(path.join(root,id,'report.json'),'utf8'));}catch{continue;}
   if(r?.schema!=='fix_draft_v1')continue;
   const who=operator.modelName(r.model),where=`${r.request.failure} during ${r.request.op} on ${nameOf(r.request.device)} (${r.times} times in 14 days)`;
   if(r.status==='draft'&&!await this.feishu(`Fix draft by ${who}, not live: ${where}\nCause: ${r.cause}\nChange: ${r.change}\nFiles: ${r.files.join(', ')}\nAll tests pass, and its new test fails without the change. It can still be wrong, so a person or Claude must review it before it is used (runtime/fix-drafts/${id}).`))continue;
   this.journal(`수정 초안 ${r.status} · ${r.request.failure}`,`- ${where}\n- ${r.reason||r.cause||r.missing||'-'}\n- ${id}, ${r.turns??0}단계, ${r.seconds}초`);
   seen[id]=r.status;
  }
 }
 async cycle(){
  const now=this.now();
  await this.modelHealth(now);this.save();
  // Save after each step so a stop never repeats a delivered alert or report.
  await this.alerts(now);this.save();
  await this.postCovers(now);this.save();
  await this.campaignPosts(now);this.save();
  await this.incidents(now);this.save();
  await this.fixDrafts();this.save();
  if(this.checkup){await this.checkup.cycle(now);this.save();}
  await this.summaries(now);this.save();
  if(this.planner){await this.planner.cycle(now);this.save();}
  if(this.guard){await this.guard.cycle(now);this.save();}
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
 const analysisRoot=path.resolve(process.env.XHS_ANALYSIS_ROOT||path.join(process.env.HOME||'.','Development','xhs-analysis'));
 const until=process.env.WATCHER_UNTIL?Date.parse(process.env.WATCHER_UNTIL):Infinity;
 if(Number.isNaN(until)){process.stderr.write('WATCHER_UNTIL must be an ISO time when set\n');process.exit(2);}
 const watcher=new Watcher({runtime,analysisRoot,until});
 // WATCHER_PLAN=0 turns the daily activity plan off.
 if(process.env.WATCHER_PLAN!=='0')watcher.planner=new (require('./planner').Planner)(watcher);
 // WATCHER_GUARD=0 turns the hourly pattern review and job pre-flight off.
 if(process.env.WATCHER_GUARD!=='0')watcher.guard=new (require('./guard').Guard)(watcher);
 // WATCHER_CHECKUP=0 turns the three-hourly overall check off.
 if(process.env.WATCHER_CHECKUP!=='0')watcher.checkup=new (require('./checkup').Checkup)(watcher);
 watcher.run({onError:e=>process.stderr.write('[watcher] '+(e.code||e.message)+'\n')})
  .then(()=>process.exit(0),e=>{process.stderr.write(String(e)+'\n');process.exit(1);});
}
module.exports={Watcher,localSource,DETECTION,SELF_FIX};
