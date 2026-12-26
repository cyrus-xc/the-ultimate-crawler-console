'use strict';
// Safety guard for the phones, run by the crawler watcher. Fixed code rules
// decide; the local model only explains. The guard can pause a phone (work
// mode "off" for 60-120 min, then the previous mode back) and send notes, and
// nothing else: it never raises pace, caps or any config.
//  (a) Hourly review per awake, active phone: a summary of the last 60 min of
//      input, checked against HUMAN_BASELINE. A rule that fires pauses the
//      phone and alerts Feishu; the model adds an explanation and one suggestion.
//      Without a rule the model may only recommend a pause, which is reported,
//      not applied. At most one model call per phone per hour.
//  (b) Pre-flight for bulk jobs: when pipeline requests arrive, estimate the
//      profile/search items each phone will get in the next hour. Above the
//      service's hourly profile cap (60 x speed level) one note goes out. The
//      note is information only; the service cap enforces.
const fs=require('node:fs'),path=require('node:path');
const {Pacer,loadProfile}=require('../../service/pacer');

const MIN=60000,HOUR=60*MIN,OFFSET=8*HOUR;
const stamp=ms=>new Date(ms+OFFSET).toISOString().slice(11,16);
const INPUT_KINDS=new Set(['tap','swipe','keyevent','open_link','launch_app','touch']);
const PROFILE_OPS=new Set(['profile.get','profile.posts']),SEARCH_OPS=new Set(['search.posts','place.search']);
const DONE=new Set(['succeeded','failed','cancelled','partial','paused']);
// Checked against four days of real input logs: inputs under 1 s apart are one
// gesture (touch+tap, BACK+deep link), so the gap rule counts gestures.
const HUMAN_BASELINE={
 // Deep links opened within any 10 minutes, above which the phone pauses.
 // It follows the service's profile-read cap (rate.per_hour x speed level):
 // max(8, ceil(cap / 6 x 1.5)), i.e. 1.5x the average 10 minutes at the cap,
 // so healthy phones at full speed pass and a 20-in-9-min burst at pace 1 fires.
 open_link_10min_min:8,
 open_link_burst_factor:1.5,
 action_merge_ms:1000,
 fast_gap_p10_s:2,       // 10th-percentile gap between gestures below 2 s ...
 fast_min_actions:30,    // ... over more than 30 gestures
 min_inputs:10,          // fewer inputs in the hour: idle, not reviewed
 pause_min:[60,120],
 profile_cap_per_pace:60,   // used only when the pacing profile has no android.rate
 note_repeat_h:6,
};

const quantile=(values,p)=>{if(!values.length)return null;const s=[...values].sort((a,b)=>a-b);return s[Math.min(s.length-1,Math.floor(p*(s.length-1)))];};
const secs=ms=>ms===null?null:Math.round(ms/100)/10;
// Stable 0..1 per key, so a pause length does not change when a cycle repeats.
const unit=key=>{let h=2166136261;for(const c of key){h^=c.charCodeAt(0);h=Math.imul(h,16777619);}return (h>>>0)/4294967296;};

// Summary of one phone's last hour of input (pure, for tests and the model).
function summarize(inputs,ops,{from,to,rules=HUMAN_BASELINE}={}){
 const list=inputs.filter(e=>INPUT_KINDS.has(e.kind)).sort((a,b)=>a.at-b.at);
 const kinds={};for(const e of list)kinds[e.kind]=(kinds[e.kind]||0)+1;
 const actions=[];for(const e of list)if(!actions.length||e.at-actions[actions.length-1]>=rules.action_merge_ms)actions.push(e.at);
 const gaps=[];for(let i=1;i<actions.length;i++)gaps.push(actions[i]-actions[i-1]);
 const links=list.filter(e=>e.kind==='open_link').map(e=>e.at);
 let run=0,runAt=null;for(let i=0,j=0;i<links.length;i++){while(links[i]-links[j]>10*MIN)j++;if(i-j+1>run){run=i-j+1;runAt=links[j];}}
 const done={};for(const a of ops){const d=done[a.op||'unknown']||(done[a.op||'unknown']={n:0,failed:0});d.n++;if(a.state==='failed')d.failed++;}
 return {window_min:Math.round((to-from)/MIN),inputs:list.length,actions:actions.length,kinds,
  gap_median_s:secs(quantile(gaps,.5)),gap_p10_s:secs(quantile(gaps,.1)),open_link_max_10min:run,open_link_burst_at:runAt,ops:done};
}
// The service's hourly profile-read cap for a speed level, as the pacer computes it.
const profileCap=(perHour,pace)=>Math.max(1,Math.floor(perHour*pace));
const burstLimit=(perHour,pace,rules=HUMAN_BASELINE)=>
 Math.max(rules.open_link_10min_min,Math.ceil(perHour*pace/6*rules.open_link_burst_factor));
// The fixed rules. Each hit names the number and the limit it crossed.
function check(s,rules=HUMAN_BASELINE,{linkLimit=rules.open_link_10min_min,cap=null}={}){
 const hits=[];
 if(s.open_link_max_10min>linkLimit)
  hits.push({code:'OPEN_LINK_BURST',limit:linkLimit,text:`${s.open_link_max_10min} deep links opened within 10 min (limit ${linkLimit}`+
   (cap?`, from the service cap ${cap}/h`:'')+')'});
 if(s.actions>rules.fast_min_actions&&s.gap_p10_s!==null&&s.gap_p10_s<rules.fast_gap_p10_s)
  hits.push({code:'FAST_INPUT',text:`10% of gaps between ${s.actions} gestures were under ${s.gap_p10_s}s (limit ${rules.fast_gap_p10_s}s)`});
 return hits;
}
// Only call the local model on clean hours (hits=[]) when approaching >=70% of
// a threshold or after >=3 failed ops, eliminating ~80% of boilerplate 'ok' calls.
function isNearThreshold(s,rules=HUMAN_BASELINE,{linkLimit=rules.open_link_10min_min,cap=null}={}){
 const ratio=rules.near_threshold_ratio??0.7;
 if(s.open_link_max_10min>=Math.max(2,Math.ceil(linkLimit*ratio)))return true;
 if(s.actions>Math.floor(rules.fast_min_actions*ratio)&&s.gap_p10_s!==null&&s.gap_p10_s<=rules.fast_gap_p10_s/ratio)return true;
 const opsTotal=Object.values(s.ops||{}).reduce((a,o)=>a+(o?.n||0),0);
 const opsFailed=Object.values(s.ops||{}).reduce((a,o)=>a+(o?.failed||0),0);
 if(cap&&opsTotal>=Math.ceil(cap*ratio))return true;
 if(opsFailed>=3)return true;
 return false;
}
const describe=s=>`${s.inputs} inputs (${Object.entries(s.kinds).map(([k,n])=>k+' '+n).join(', ')||'none'}), gesture gap median ${s.gap_median_s??'-'}s / p10 ${s.gap_p10_s??'-'}s, `+
 `max ${s.open_link_max_10min} deep links in 10 min, items ${Object.entries(s.ops).map(([op,o])=>`${op} ${o.n}${o.failed?` (${o.failed} failed)`:''}`).join(', ')||'none'}`;
// Only the free text of the model is used, shortened; nothing in it is acted on.
function parseAdvice(text){
 if(!text)return null;
 const line=key=>(text.match(new RegExp('^\\s*'+key+'\\s*:\\s*(.+)$','im'))||[])[1]?.trim().slice(0,300)||null;
 const verdict=(line('VERDICT')||'').toLowerCase().startsWith('pause')?'pause':'ok';
 return {verdict,why:line('WHY')||text.trim().slice(0,300),suggest:line('SUGGEST')};
}

class Guard {
 constructor(watcher,{rules=HUMAN_BASELINE,profile}={}){
  this.w=watcher;this.rules=rules;
  const s=watcher.state.guard=watcher.state.guard||{};
  s.reviews=s.reviews||{};s.pauses=s.pauses||{};s.notes=s.notes||{};
  if(s.requestCursor===undefined)s.requestCursor=this.w.db.prepare("SELECT coalesce(max(created),0) n FROM requests WHERE scope='pipeline'").get().n;
  try{
   const p=profile||loadProfile(process.env.CRAWLER_PACING_PROFILE||'human_v1');
   // Only the sleep calculation of the pacer is used: it reads the phone section, never the DB.
   this.pacer=Object.assign(Object.create(Pacer.prototype),{profile:p,section:()=>p.android});
  }catch{this.pacer=null;}
 }
 get state(){return this.w.state.guard;}
 phones(){return this.w.db.prepare("SELECT id,health,quarantined,capabilities FROM devices WHERE kind='android' ORDER BY id").all();}
 asleep(id,now){try{return !!this.pacer?.sleepWindow(id,now);}catch{return false;}}
 mode(id,now){
  const row=this.w.has('device_modes')?this.w.db.prepare('SELECT mode,projects,topics,until FROM device_modes WHERE device_id=?').get(id):null;
  if(!row||(row.until!==null&&now>=row.until))return {mode:'mixed',projects:[],topics:[],until:null,row:row||null};
  return {mode:row.mode,projects:JSON.parse(row.projects||'[]'),topics:JSON.parse(row.topics||'[]'),until:row.until,row};
 }
 pace(id){
  const row=this.w.has('device_pacing')?this.w.db.prepare('SELECT pace FROM device_pacing WHERE device_id=?').get(id):null;
  return row?.pace||1;
 }
 perHour(id,now=this.w.now()){
  const a=this.pacer?.profile?.android,dev=a?.devices?.[id];
  const base=dev?.hourly_cap||a?.rate?.per_hour||this.rules.profile_cap_per_pace;
  const hours=Number(this.pacer?.profile?.post_brake_cap?.hours)||24,factor=Number(this.pacer?.profile?.post_brake_cap?.factor)||0.65;
  if(dev&&this.w.has('device_pacing')){
   const r=this.w.db.prepare('SELECT * FROM device_pacing WHERE device_id=?').get(id);
   const hard=Math.max(r?.last_hard_brake_at||0,r?.last_brake_at||0);
   const ref=r?.brake_class==='B'?hard:Math.max(hard,r?.brake_until||0);
   if(hard>0&&now-ref<hours*HOUR)return Math.max(1,Math.round(base*factor));
  }
  return base;
 }
 // The phone's current service cap and the deep-link burst limit derived from it.
 limits(id,now=this.w.now()){const pace=this.pace(id),perHour=this.perHour(id,now);
  return {pace,cap:profileCap(perHour,pace),linkLimit:burstLimit(perHour,pace,this.rules)};}
 async setMode(body){
  const service=this.w.service();if(!service)return {ok:false,code:'SERVICE_UNCONFIGURED'};
  try{
   const res=await this.w.fetchImpl(service.url.replace(/\/$/,'')+'/v1/devices/mode',{method:'POST',
    headers:{Authorization:'Bearer '+service.token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
   const value=await res.json().catch(()=>({}));
   return res.ok?{ok:true,value}:{ok:false,code:value.error?.code||value.code||'HTTP_'+res.status};
  }catch(error){return {ok:false,code:error.name==='TimeoutError'?'MODE_TIMEOUT':'MODE_UNREACHABLE'};}
 }
 record(entry){this.w.append('guard.jsonl',JSON.stringify({agent:'crawler-guard',at:this.w.now(),...entry})+'\n');}

 // ---- (a) hourly review ----
 async review(now){
  for(const d of this.phones()){
   if(this.state.pauses[d.id])continue;
   const last=this.state.reviews[d.id];
   if(last&&now-last<HOUR)continue;
   this.state.reviews[d.id]=now;
   const mode=this.mode(d.id,now);
   if(mode.mode==='off'||this.asleep(d.id,now))continue;
   const from=now-HOUR,inputs=this.w.inputs(d.id,from,now);
   if(inputs.filter(e=>INPUT_KINDS.has(e.kind)).length<this.rules.min_inputs)continue;
   const ops=this.w.db.prepare(`SELECT a.state,json_extract(r.payload,'$.operation') op FROM attempts a JOIN units u ON u.id=a.unit_id
    JOIN requests r ON r.id=u.request_id WHERE a.device_id=? AND a.finished BETWEEN ? AND ?`).all(d.id,from,now);
   const limits=this.limits(d.id,now),summary={...summarize(inputs,ops,{from,to:now,rules:this.rules}),
    speed_level:limits.pace,profile_cap_per_hour:limits.cap,open_link_limit_10min:limits.linkLimit};
   const hits=check(summary,this.rules,limits);
   if(hits.length)await this.pauseFor(d.id,summary,hits,mode,now);
   else await this.adviseOnly(d.id,summary,now,limits);
  }
 }
 ask(summary,hits){
  const hitNote=hits.length
   ?'Fixed rules ALREADY FIRED (see rule_hits) and automatically paused this phone. Do NOT claim the fixed rules did not fire or call it a minor non-triggering deviation; explain why the rule_hits occurred and suggest one concrete mitigation. '
   :'No fixed rule fired yet, but metrics are approaching thresholds; decide whether to advise a pause (reported only, not applied). ';
  return this.w.ask('You check whether a Xiaohongshu phone account was used in a way a platform could see as automated. '+
   hitNote+'Use only the numbers given; compare last_hour metrics against human_baseline and the device caps before calling any count high or low. Answer in English in exactly three lines:\n'+
   'VERDICT: ok or pause\nWHY: one sentence on the pattern\nSUGGEST: one concrete change to how the phone is used (for example longer dwell on each profile, or a search instead of a deep link)',
   JSON.stringify({rule_hits:hits,last_hour:summary,human_baseline:this.rules}),{maxTokens:300});
 }
 // Off for some minutes, then resume() puts the previous mode back. Also the
 // operator's "rest" for a phone that stopped again soon after its return.
 async rest(id,minutes,codes,now,mode=this.mode(id,now)){
  if(mode.mode==='off'||this.state.pauses[id])return {ok:false,code:'ALREADY_OFF'};
  const result=await this.setMode({device_id:id,mode:'off',hours:minutes/60});
  if(result.ok)this.state.pauses[id]={from:now,until:now+minutes*MIN,minutes,codes,before:{mode:mode.mode,projects:mode.projects,topics:mode.topics,until:mode.until}};
  this.w.save();
  return {...result,minutes};
 }
 // A rest that can only grow: a longer rest and a person's "off" stay as they are.
 async restAtLeast(id,minutes,codes,now){
  if(now>=this.state.pauses[id]?.until)await this.resume(now);
  const p=this.state.pauses[id],until=now+minutes*MIN,mode=this.mode(id,now);
  if(!p)return mode.mode==='off'?{ok:true,changed:null,until:mode.until}:{...await this.rest(id,minutes,codes,now,mode),changed:'rested',until};
  // Our pause, but the mode is no longer ours: a person decided.
  if(mode.mode!=='off'||mode.until===null||Math.abs(mode.until-p.until)>=10*MIN)return {ok:false,code:'CHANGED_BY_PERSON'};
  if(p.until>=until)return {ok:true,changed:null,until:p.until};
  const result=await this.setMode({device_id:id,mode:'off',hours:minutes/60});
  if(!result.ok)return result;
  Object.assign(p,{until,minutes:Math.round((until-p.from)/MIN),codes:[...new Set([...p.codes,...codes])]});
  this.w.save();
  return {ok:true,changed:'extended',until};
 }
 // Ends a pause set for this one reason. A pause with any other reason runs its time.
 async liftOwn(id,code,now){
  const p=this.state.pauses[id];
  if(!p||p.codes.some(c=>c!==code)||now>=p.until)return {ok:true,changed:null};
  const mode=this.mode(id,now),b=p.before;
  if(mode.mode!=='off'||mode.until===null||Math.abs(mode.until-p.until)>=10*MIN)return {ok:true,changed:null};
  const back=b.until===null||b.until>now+MIN?b:{mode:'mixed',projects:[],topics:[],until:null};
  const result=await this.setMode({device_id:id,mode:back.mode,projects:back.projects,topics:back.topics,...(back.until?{hours:(back.until-now)/HOUR}:{})});
  if(!result.ok)return result;
  delete this.state.pauses[id];this.w.save();
  this.record({device:id,resumed:true,restored:back.mode,reason:code});
  return {ok:true,changed:'lifted'};
 }
 async pauseFor(id,summary,hits,mode,now){
  const [lo,hi]=this.rules.pause_min,minutes=Math.round(lo+unit(id+':'+Math.floor(now/HOUR))*(hi-lo)),until=now+minutes*MIN;
  const result=await this.rest(id,minutes,hits.map(h=>h.code),now,mode);
  const advice=parseAdvice(await this.ask(summary,hits));
  this.record({device:id,hits,summary,paused:result.ok?minutes:0,pause_error:result.ok?null:result.code,advice});
  const head=result.ok?`Crawler guard paused ${id} for ${minutes} min (until ${stamp(until)}).`
   :`Crawler guard could not pause ${id} (${result.code}). Please run: fleetctl set ${id} off --hours 2`;
  const text=`${head}\nRule: ${hits.map(h=>h.code+': '+h.text).join('; ')}\nLast 60 min: ${describe(summary)}`+
   (advice?`\nLocal model (explains only): ${advice.why}${advice.suggest?`\nSuggestion: ${advice.suggest}`:''}`:'\n(local model unavailable)');
  this.w.journal(`Guard pause · ${id}`,text);
  await this.w.feishu(text,{tier:'action',all:true,key:'guard:pause:'+id,source:'crawler-guard',alreadyJournaled:true});
 }
 async adviseOnly(id,summary,now,limits=this.limits(id)){
  if(!isNearThreshold(summary,this.rules,limits)){
   this.record({device:id,hits:[],summary,advice:{verdict:'ok',why:'All metrics well below 70% of automation thresholds (0-LLM fast path).',suggest:null,by:'rules'}});
   return;
  }
  const advice=parseAdvice(await this.ask(summary,[]));
  this.record({device:id,hits:[],summary,advice});
  // The model's pause wish is reported for a person to decide; it is never applied.
  if(advice?.verdict==='pause'){
   const text=`Crawler guard: the local model suggests pausing ${id} (not applied; the fixed rules did not fire).\nLast 60 min: ${describe(summary)}\nWhy: ${advice.why}`+
    (advice.suggest?`\nSuggestion: ${advice.suggest}`:'');
   this.w.journal(`Model suggests a pause · ${id}`,text);
   await this.w.feishu(text,{tier:'infra',key:'guard:advise:'+id,source:'crawler-guard',alreadyJournaled:true});
  }
 }
 // The pause ends by the service's own mode expiry (to "mixed"); the guard
 // then puts back the mode the phone had, unless a person changed it meanwhile.
 async resume(now){
  for(const [id,p] of Object.entries(this.state.pauses)){
   if(now<p.until)continue;
   const row=this.w.has('device_modes')?this.w.db.prepare('SELECT mode,until FROM device_modes WHERE device_id=?').get(id):null;
   const ours=!row||(row.mode==='off'&&row.until!==null&&Math.abs(row.until-p.until)<10*MIN);
   if(ours&&row&&now<row.until)continue;
   const b=p.before;let restored=null;
   if(ours&&b.mode!=='mixed'&&(b.until===null||b.until>now+MIN)){
    const r=await this.setMode({device_id:id,mode:b.mode,projects:b.projects,topics:b.topics,...(b.until?{hours:(b.until-now)/HOUR}:{})});
    restored=r.ok?b.mode:'failed:'+r.code;
   }
   delete this.state.pauses[id];this.state.reviews[id]=now;this.w.save();
   this.record({device:id,resumed:true,restored:restored||(ours?'mixed':'changed by a person')});
   this.w.journal(`Guard resume · ${id}`,`- The pause is over, mode ${restored||(ours?'mixed':'changed by a person (left as is)')}`);
  }
 }

 // ---- (b) pre-flight for bulk jobs ----
 job(payload){const c=payload.context||{};return c.pipeline||c.project||c.job||c.stage||null;}
 eligible(d,payload,now){
  const mode=this.mode(d.id,now);
  if(d.health!=='ready'||d.quarantined||!['crawl','mixed'].includes(mode.mode)||this.state.pauses[d.id]||this.asleep(d.id,now))return false;
  if(mode.projects.length&&!mode.projects.includes(payload.context?.pipeline)&&!mode.projects.includes(payload.context?.project))return false;
  const routing=payload.routing||{};
  if(routing.kinds&&!routing.kinds.includes('android'))return false;
  if(routing.device_ids?.length&&!routing.device_ids.includes(d.id))return false;
  let caps=[];try{caps=JSON.parse(d.capabilities||'[]');}catch{}
  return caps.some(c=>c.platform===payload.platform&&c.operation===payload.operation);
 }
 // Items a phone can at most finish in an hour at its speed level: the median
 // gap of the pacing profile plus the recent median item time.
 ceiling(id,op,pace,now){
  const gap=this.pacer?.profile?.android?.gap_s?.median||8;
  const rows=this.w.db.prepare(`SELECT a.finished-a.started ms FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id
   WHERE a.device_id=? AND json_extract(r.payload,'$.operation')=? AND a.finished>? AND a.state='succeeded' ORDER BY a.finished DESC LIMIT 50`).all(id,op,now-7*24*HOUR);
  const item=(quantile(rows.map(r=>r.ms),.5)||30000)/1000;
  return Math.floor(3600/(gap/pace+item));
 }
 async preflight(now){
  const fresh=this.w.db.prepare("SELECT id,payload,created FROM requests WHERE scope='pipeline' AND created>? ORDER BY created").all(this.state.requestCursor);
  if(!fresh.length)return;
  this.state.requestCursor=fresh[fresh.length-1].created;this.w.save();
  const jobs=new Map();
  for(const r of fresh){
   let p;try{p=JSON.parse(r.payload);}catch{continue;}
   if(!PROFILE_OPS.has(p.operation)&&!SEARCH_OPS.has(p.operation))continue;
   const key=this.job(p)||'unlabelled '+p.operation+' batch';
   (jobs.get(key)||jobs.set(key,{ids:new Set(),sample:p}).get(key)).ids.add(r.id);
  }
  if(!jobs.size)return;
  // Everything still waiting counts: a new job adds to what is queued already.
  const pending=this.w.db.prepare(`SELECT r.payload FROM units u CROSS JOIN requests r ON r.id=u.request_id
   WHERE r.scope='pipeline' AND u.state='queued' AND r.state NOT IN (${[...DONE].map(()=>'?').join(',')})`).all(...DONE);
  const phones=this.phones(),load={};
  for(const r of pending){
   let p;try{p=JSON.parse(r.payload);}catch{continue;}
   const kind=PROFILE_OPS.has(p.operation)?'profile':SEARCH_OPS.has(p.operation)?'search':null;if(!kind)continue;
   const takers=phones.filter(d=>this.eligible(d,p,now));
   for(const d of takers){const l=load[d.id]||(load[d.id]={profile:0,search:0,ops:{}});l[kind]+=1/takers.length;l.ops[p.operation]=(l.ops[p.operation]||0)+1/takers.length;}
  }
  for(const [key,job] of jobs){
   const last=this.state.notes[key];
   if(last&&now-last<this.rules.note_repeat_h*HOUR)continue;
   const lines=[];
   for(const [id,l] of Object.entries(load)){
    const {pace,cap}=this.limits(id);
    const op=Object.keys(l.ops).filter(o=>PROFILE_OPS.has(o)).sort((a,b)=>l.ops[b]-l.ops[a])[0];
    const profile=op?Math.min(Math.round(l.profile),this.ceiling(id,op,pace,now)):0;
    if(profile>cap)lines.push(`- ${id}: about ${profile} profile reads and ${Math.round(l.search)} searches in the next hour (speed level ${pace.toFixed(2)}, cap ${cap}/h)`);
   }
   if(!lines.length)continue;
   this.state.notes[key]=now;this.w.save();
   const text=`Crawler pre-flight: job "${key}" (${job.ids.size} new request${job.ids.size>1?'s':''}, ${job.sample.operation}) would push phones past the hourly profile cap.\n${lines.join('\n')}\n`+
    'The service cap holds the extra back, so the job will take longer; nothing was changed.';
   this.record({preflight:key,requests:job.ids.size,lines});
   this.w.journal(`Pre-flight check · ${key}`,text);
   await this.w.feishu(text,{tier:'infra',key:'guard:preflight:'+key,source:'crawler-guard',alreadyJournaled:true});
  }
 }
 async cycle(now){
  await this.resume(now);this.w.save();
  await this.preflight(now);this.w.save();
  await this.review(now);this.w.save();
 }
 view(now){return {pauses:Object.fromEntries(Object.entries(this.state.pauses).map(([id,p])=>[id,{until:p.until,codes:p.codes}])),reviewed:this.state.reviews};}
}
module.exports={isNearThreshold,Guard,HUMAN_BASELINE,summarize,check,parseAdvice,burstLimit,profileCap};
