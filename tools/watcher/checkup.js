'use strict';
// The overall check, every three hours: what nobody alerts on the moment it
// happens. Until 12-08 a Claude session on a laptop did this; the owner wants
// the local model on hpc to run the crawler. Code collects the findings from
// the queue database, systemd and the food session results. The model decides
// which of them people should hear about now, says why, and names the step of
// our code that keeps failing. It cannot drop a finding marked `must`, the rest
// goes into the daily summary, and without a usable answer everything is told.
// It changes nothing: phones are returned by operator.js, pacing by nobody.
const fs=require('node:fs'),path=require('node:path'),{execFile}=require('node:child_process');
const {uiCode}=require('../../service/store');
const {GLOSSARY,PLATFORM_SIGNALS}=require('./facts');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,OFFSET=8*HOUR,EVERY=3*HOUR;
const RETRY=30*MIN;          // how long a check waits for the model before it goes without
const FOOD_TARGET=50;        // profiles a food session reads (food-creator-daily@.service)
const SERVICES={'ultimate-crawler.service':'the crawler itself','crawler-feishu-bridge.service':'the Feishu approval cards and buttons'};
const TIMERS={'food-creator-daily-am.timer':'the morning food creator session','food-creator-daily-pm.timer':'the afternoon food creator session',
 'food-creator-daily-eve.timer':'the evening food creator session','food-catalog-refresh.timer':'the food catalog refresh','crawler-posts-tick.timer':'post drafting',
 'campaign-posts-check.timer':'the campaign post check','post-cover-sweep.timer':'the post cover check','crawler-fix-draft.timer':'the fix drafts'};
const JOBS={'food-creator-daily@am.service':'the morning food creator session','food-creator-daily@pm.service':'the afternoon food creator session',
 'food-creator-daily@eve.service':'the evening food creator session','food-catalog-refresh.service':'the food catalog refresh','crawler-posts-tick.service':'post drafting','crawler-fix-draft.service':'the fix drafts'};
const NAMES={'android:7e9c701e':'Redmi','android:c7dee0b3':'OPPO','web:xhs:default':'web','web:douyin:default':'Douyin web'};
const nameOf=id=>NAMES[id]||id;
const parse=text=>{try{return JSON.parse(text);}catch{return null;}};
const times=n=>n===1?'once':`${n} times`;

// One block of Key=Value lines per unit, blocks separated by an empty line.
function parseUnits(text){
 return String(text).split(/\n\s*\n/).map(b=>Object.fromEntries(b.split('\n').filter(l=>l.includes('=')).map(l=>[l.slice(0,l.indexOf('=')),l.slice(l.indexOf('=')+1)]))).filter(u=>u.Id)
  .map(u=>({id:u.Id,enabled:u.UnitFileState==='enabled',active:u.ActiveState,result:u.Result||null,ended:/^@\d+/.test(u.ExecMainExitTimestamp||'')?+u.ExecMainExitTimestamp.slice(1)*1000:null}));
}
const readUnits=()=>new Promise(resolve=>execFile('systemctl',['--user','show','--timestamp=unix','-p','Id,UnitFileState,ActiveState,Result,ExecMainExitTimestamp',...Object.keys(SERVICES),...Object.keys(TIMERS),...Object.keys(JOBS)],
 {timeout:15000},(error,stdout)=>resolve(error&&!stdout?null:parseUnits(stdout))));

function unitFindings(units,from,now){
 const out=[];
 for(const u of units||[]){
  if(SERVICES[u.id]&&u.active!=='active')out.push({key:'service:'+u.id,must:true,lasting:true,kind:'service_down',what:`${SERVICES[u.id]} is not running (${u.id}: ${u.active})`});
  if(TIMERS[u.id]&&u.enabled&&u.active!=='active')out.push({key:'timer:'+u.id,must:true,lasting:true,kind:'schedule_stopped',what:`the schedule of ${TIMERS[u.id]} is stopped (${u.id}: ${u.active})`});
  if(JOBS[u.id]&&u.result&&u.result!=='success'&&u.ended>from&&u.ended<=now)out.push({key:`job:${u.id}:${u.ended}`,must:true,kind:'job_failed',what:`the last run of ${JOBS[u.id]} failed (${u.id}: ${u.result})`});
 }
 return out;
}

// Food sessions whose summary was written in the window. Fewer reads than the
// target is normal when the searches found fewer new creators.
function readFood(analysisRoot,from,now){
 const root=path.join(analysisRoot,'runtime','kol-runs'),out=[];
 let names=[];try{names=fs.readdirSync(root).filter(n=>/^food-daily-\d{8}-\w+$/.test(n));}catch{return out;}
 for(const name of names){
  const file=path.join(root,name,'daily_summary.json');
  try{const at=fs.statSync(file).mtimeMs;if(at>from&&at<=now)out.push({name,at,...JSON.parse(fs.readFileSync(file,'utf8'))});}catch{}
 }
 return out;
}
function foodFindings(food){
 return food.flatMap(s=>{
  const expected=Math.min(FOOD_TARGET,s.new_creators??FOOD_TARGET),problems=[];
  if((s.profiles_read??0)<.8*expected)problems.push(`read ${s.profiles_read??0} of ${expected} profiles`);
  if(s.stopped)problems.push(`stopped early (${s.stopped})`);
  if(s.search_error)problems.push(`a search failed (${s.search_error})`);
  if(s.ingest!=='written')problems.push(`its creators were not written to ROCK-HOUSE (${s.ingest||'no result'})`);
  return problems.length?[{key:'food:'+s.name,kind:'food_session',must:s.ingest!=='written'&&(s.kept??0)>0,what:`food session ${s.date} ${s.session}: ${problems.join('; ')}`,
   numbers:{profiles_read:s.profiles_read??0,profiles_expected:expected,new_creators_found:s.new_creators??null,searches:s.searches??null,kept:s.kept??null,written:s.ingest==='written'}}]:[];
 });
}

function gather(db,{now,from,units=null,food=[]}){
 const rows=db.prepare(`SELECT a.device_id device,a.state,a.error,a.finished at,json_extract(r.payload,'$.operation') op FROM attempts a
  JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.finished>? AND a.finished<=? ORDER BY a.rowid`).all(now-14*DAY,now)
  .map(r=>{const e=parse(r.error);return {...r,code:r.state==='succeeded'?null:e?uiCode(e):'UNKNOWN'};});
 const findings=[...unitFindings(units,from,now),...foodFindings(food)],devices={};
 const all=db.prepare('SELECT id,kind,health,quarantined FROM devices').all();
 for(const d of all){
  const own=rows.filter(r=>r.device===d.id),win=own.filter(r=>r.at>from),last=own.at(-1);
  devices[nameOf(d.id)]={health:d.quarantined?'quarantined':d.health,reads:win.length,worked:win.filter(r=>r.state==='succeeded').length,reads_24h:own.filter(r=>r.at>now-DAY).length};
  // The phones have their own real-time alerts; the web accounts had none.
  if(d.kind==='web'&&(d.quarantined||d.health!=='ready')&&!(last?.at>now-HOUR))
   findings.push({key:'web:'+d.id,must:true,lasting:true,kind:'web_down',what:`the ${nameOf(d.id)} account is ${d.quarantined?'stopped':d.health} and has read nothing for over an hour`+(last?.code?` (last error ${last.code})`:'')});
  if(d.health==='ready'&&!d.quarantined&&d.kind!=='headless'&&d.id!=='web:douyin:default'&&own.length&&!own.some(r=>r.at>now-DAY)&&rows.filter(r=>r.at>now-DAY).length>=20)
   findings.push({key:'idle:'+d.id,kind:'no_reads',what:`${nameOf(d.id)} is ready but has read nothing for 24 hours while the others worked`,numbers:{reads_by_others_24h:rows.filter(r=>r.at>now-DAY).length}});
 }
 // Our own failures that keep coming back. A platform signal has its own alert.
 const groups=new Map();
 for(const r of rows)if(r.code&&!PLATFORM_SIGNALS.has(r.code)){const k=`${r.device}|${r.op}|${r.code}`;if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);}
 for(const [k,g] of groups){
  const now3=g.filter(r=>r.at>from).length,day=g.filter(r=>r.at>now-DAY).length;
  if(!now3||!(now3>=2||day>=3))continue;
  const {device,op,code}=g[0],same=rows.filter(r=>r.device===device&&r.op===op),after=same.filter(r=>r.at>g.at(-1).at);
  findings.push({key:'repeat:'+k,kind:'repeated_failure',device,op,code,count:g.length,
   what:`${nameOf(device)} ${op} failed with ${code} ${times(now3)} since the last check, ${times(day)} in 24 hours`,
   numbers:{meaning:GLOSSARY[code]||null,since_last_check:now3,in_24h:day,in_14_days:g.length,same_operation_worked_24h:same.filter(r=>r.state==='succeeded'&&r.at>now-DAY).length,worked_after_the_last_failure:after.filter(r=>r.state==='succeeded').length}});
 }
 // Approved follows, DMs and posts that did not happen: their card only turns red.
 const acts=!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='activities'").get()?[]:db.prepare("SELECT id,kind,device_id device,payload,state,decided,done_at at,result FROM activities WHERE done_at>? AND done_at<=? AND state IN ('done','failed','expired') AND kind IN ('follow','dm','post') ORDER BY done_at").all(now-30*DAY,now)
  .map(a=>({...a,code:a.state==='failed'?parse(a.result)?.code||'UNKNOWN':null,who:parse(a.payload)?.nickname||parse(a.payload)?.title||null}));
 const missed=acts.filter(a=>a.at>from&&a.state!=='done'&&(a.state==='failed'||a.decided)),seen=new Set();
 for(const a of missed){
  const k=a.kind==='post'?`post:${a.id}`:`${a.kind}:${a.device}:${a.code||'expired'}`;
  if(seen.has(k))continue;seen.add(k);
  const like=acts.filter(b=>b.kind===a.kind&&b.device===a.device),group=a.kind==='post'?[a]:missed.filter(b=>b.kind===a.kind&&b.device===a.device&&b.code===a.code);
  const who=group.map(b=>b.who).filter(Boolean).slice(0,5).join(', ');
  // Sent, but not seen on our own page afterwards: it may be up, so "failed" would invite a second one.
  const unseen=a.kind==='post'&&a.code==='PUBLISH_UNCONFIRMED';
  findings.push({key:'activity:'+k,ref:group.at(-1).id,kind:a.state==='expired'?'approved_but_not_sent':unseen?'post_sent_but_not_seen':a.kind+'_failed',must:a.kind==='post',device:a.device,op:a.kind,code:a.code,count:like.filter(b=>b.code===a.code&&b.state===a.state).length,
   what:unseen?`a post on ${nameOf(a.device)} was sent, but the crawler could not see it afterwards${who?': '+who:''}. It may be online: look at the account's own notes before anything is posted again`:a.state==='expired'?`${group.length} approved ${a.kind}(s) on ${nameOf(a.device)} were not sent in time and expired${who?': '+who:''}`:`${group.length} ${a.kind}(s) on ${nameOf(a.device)} failed with ${a.code}${who?': '+who:''}`,
   numbers:{same_result_30_days:like.filter(b=>b.code===a.code&&b.state===a.state).length,worked_30_days:like.filter(b=>b.state==='done').length}});
 }
 const waiting=db.prepare("SELECT count(*) n,min(queued_at) oldest FROM requests WHERE state IN ('queued','waiting_resources')").get();
 if(waiting.n&&waiting.oldest<now-4*HOUR)findings.push({key:'queue',lasting:true,kind:'work_waiting',what:`${waiting.n} read request(s) are waiting, the oldest for ${Math.floor((now-waiting.oldest)/HOUR)} hours`,numbers:{waiting:waiting.n}});
 return {window_hours:Math.round((now-from)/HOUR*10)/10,devices,waiting:waiting.n,findings};
}

function prompt(facts){
 const system='You run the overall check of a Xiaohongshu data crawler (two phones and a web account). Code found the items below since the last check; they are correct, use only them and invent nothing. '+
  'For each finding decide whether people should be told now.\n'+
  '- tell true: something stays broken or was lost unless a person or a code change deals with it. That is so when the same failure keeps coming back (in_14_days or same_result_30_days is 4 or more), when nothing worked after the last failure, or when approved work was not done.\n'+
  '- tell false: a small number beside many that worked, and it worked again afterwards. It still goes into the daily summary.\n'+
  'code_change: only for a finding with a failure code that came 4 times or more: one sentence naming the step of our adapter that keeps failing, from the code, its meaning and the operation; do not say how to fix it, and never ask for retries. Otherwise null.\n'+
  'Return only JSON: {"findings":[{"id":1,"tell":true,"why":"one plain English sentence for partners that cites a number from that finding","code_change":null}]} with one entry for every finding.';
 const user=JSON.stringify({hours_since_last_check:facts.window_hours,devices:facts.devices,findings:facts.findings.map((f,i)=>({id:i+1,kind:f.kind,what:f.what,...(f.must?{always_told:true}:{}),...(f.numbers||{})}))});
 return {system,user};
}
// One decision per finding, or null when the answer is unusable. A finding the
// model left out is told: it may not disappear by omission.
function parseDecision(text,findings){
 const list=(text?parse(String(text).match(/\{[\s\S]*\}/)?.[0]||''):null)?.findings;
 if(!Array.isArray(list)||!list.some(x=>findings[x?.id-1]&&typeof x.tell==='boolean'))return null;
 return findings.map((f,i)=>{
  const x=list.find(y=>y?.id===i+1&&typeof y.tell==='boolean'),say=v=>typeof v==='string'&&v.trim()?v.trim().slice(0,300):null;
  return {tell:!!f.must||!x||x.tell,why:say(x?.why),code_change:f.code&&f.count>=4?say(x?.code_change):null};
 });
}

class Checkup {
 constructor(watcher,{units=readUnits}={}){Object.assign(this,{w:watcher,units});}
 get state(){return this.w.state.checkup??={told:{},notes:{}};}
 async cycle(now){
  const s=this.state,slot=Math.floor((now+OFFSET)/EVERY);
  if(s.slot===slot)return;
  // Everything since the last check, so a stopped watcher leaves no hole.
  const from=Math.max(s.at??now-EVERY,now-DAY);
  const units=await this.units();
  const facts=gather(this.w.db,{now,from,units,food:readFood(this.w.analysisRoot,from,now)});
  if(!units)facts.findings.push({key:'systemd',lasting:true,kind:'check_incomplete',what:'the state of the services and schedules could not be read'});
  const open=new Set(facts.findings.map(f=>f.key)),fresh=facts.findings.filter(f=>!s.told[f.key]);
  // A follow or DM that fails like one already told goes into the daily summary.
  for(const f of facts.findings)if(s.told[f.key]&&f.ref&&s.told[f.key].ref!==f.ref)s.notes[f.key+':'+f.ref]??={at:now,what:f.what};
  let decision=null;
  if(fresh.length){
   const {system,user}=prompt({...facts,findings:fresh});
   decision=parseDecision(await this.w.ask(system,user,{maxTokens:300+150*fresh.length,timeoutMs:120000}),fresh);
   // A busy model gets half an hour; a check is never skipped because of it.
   if(!decision&&this.w.state.model?.up!==false&&now-(s.waiting??=now)<RETRY)return;
  }
  delete s.waiting;
  const told=[],lines=[],requests=[];
  fresh.forEach((f,i)=>{
   const d=decision?.[i]||{tell:true,why:null,code_change:null};
   if(!d.tell){s.notes[f.key]={at:now,what:f.what,why:d.why};return;}
   const asked=d.code_change&&!this.w.codeAsked(now,f.code,f.op);
   if(asked)requests.push({device:f.device,failure:f.code,op:f.op,request:d.code_change,times:f.count});
   told.push(f);delete s.notes[f.key];
   lines.push(`- ${f.what}`+(d.why?`\n  ${this.w.modelName}: ${d.why}`:'')+(asked?`\n  Our code to look at: ${d.code_change}`:''));
  });
  const over=Object.entries(s.told).filter(([k,v])=>v.lasting&&!open.has(k));
  for(const [,v] of over)lines.push(`- Over: ${v.what}`);
  const by=!fresh.length?null:decision?this.w.state.model?.served||'local':'rule';
  if(lines.length&&!await this.w.feishu(`Crawler check${by==='rule'?' by the fixed rule (the local model gave no usable answer)':by?' by '+this.w.modelName:''}, last ${facts.window_hours} h\n${lines.join('\n')}`))return;   // sent again next cycle
  for(const r of requests)this.w.codeRequest(now,r);
  for(const f of told)s.told[f.key]={at:now,what:f.what,...(f.ref?{ref:f.ref}:{}),...(f.lasting?{lasting:true}:{})};
  for(const [k] of over)delete s.told[k];
  for(const [k,v] of Object.entries(s.told))if(!open.has(k)&&!v.lasting&&now-v.at>=DAY)delete s.told[k];
  for(const [k,v] of Object.entries(s.notes))if(now-v.at>=DAY)delete s.notes[k];
  Object.assign(s,{slot,at:now,last:{at:now,findings:facts.findings.length,told:told.length,by}});
  this.w.append('checkup.jsonl',JSON.stringify({agent:'crawler',at:now,from,by,...facts,decision,told:told.map(f=>f.key)})+'\n');
  if(lines.length)this.w.journal('전체 점검',lines.join('\n'));
 }
 // What the model kept for the daily summary instead of telling at once.
 notes(since){return Object.values(this.state.notes).filter(n=>n.at>=since).map(n=>n.what);}
}
module.exports={Checkup,gather,prompt,parseDecision,parseUnits,unitFindings,foodFindings,readUnits,EVERY};
