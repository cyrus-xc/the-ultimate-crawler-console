'use strict';
// Daily activity plan for the web XHS account, made by the watcher:
//  - follow proposals: up to FOLLOWS_PER_DAY creators from the newest KOL
//    lists (50k+ fans, Shanghai mention first); they run after a notice window
//    unless a person rejects them
//  - post drafts: for each new photo set in <publish root>/inbox/<set>/, the
//    local model writes a Chinese title/body/tags; nothing is posted until a
//    person approves the draft
//  - one English Feishu message with the plan and the reply commands
//  - approvals: "approve P3" / "reject F12" replies in the Feishu chat, read
//    only from FEISHU_APPROVER_OPEN_ID (needs the app's group-message read scope)
const fs=require('node:fs'),path=require('node:path'),{execFile}=require('node:child_process');
const {loadPlan}=require('../../service/web_activity');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,OFFSET=8*HOUR;
const localDay=ms=>Math.floor((ms+OFFSET)/DAY)*DAY-OFFSET;
const FOLLOWS_PER_DAY=5,PLAN_AT=9.5*HOUR,MIN_FANS=50000;
const IMAGE=/\.(jpe?g|png|webp)$/i;
const WEB='web:xhs:default';
// Accounts that follow creators; each creator goes to one account only.
const ACCOUNTS=[WEB,'android:7e9c701e','android:c7dee0b3'];
// Only the phones can message (the web session has no DM route), so the
// creators we want to reach are followed by a phone, which messages them 1-3
// days later. The web account follows only very large creators, as a fan would.
const DM_ACCOUNTS=new Set(['android:7e9c701e','android:c7dee0b3']);
// So does a phone that may not message yet ("kinds" in config/activity.json),
// from its own "fan_follow_min" on.
const FAN_FOLLOW_MIN=1e6;
// A DM whose own account never managed to follow the creator is given up after this many tries.
const DM_FOLLOW_TRIES=3;
// Monthly topic read: a phone types each seed as a #tag in the note editor and
// reads the suggestions with their view counts (never publishes). The top 30
// with 1M+ views become the crawl tags (xhs-analysis reads latest.json).
const TOPICS_EVERY=30*DAY,TOPIC_MIN_VIEWS=1e6,TOPIC_KEEP=30;
// Waiting follows kept per account (its daily average + a little).
const BUFFER={[WEB]:7,'android:7e9c701e':5,'android:c7dee0b3':3};
const hash=key=>{let h=2166136261;for(const c of key){h^=c.charCodeAt(0);h=Math.imul(h,16777619);}return (h>>>0)/4294967296;};
// A creator's note title to mention in the opening message: a food note first.
const noteTitle=c=>{const notes=c.recent_notes||[];const n=notes.find(x=>x.food&&x.title)||notes.find(x=>x.title);return n?.title||null;};

class Planner {
 constructor(watcher,{publishRoot=process.env.XHS_PUBLISH_ROOT||path.join(process.env.HOME||'.','xhs-posts'),templatesFile=path.join(__dirname,'..','..','config','dm_templates.json'),topKols=null,seedsFile=path.join(__dirname,'..','..','config','topic_seeds.json'),plan=loadPlan()}={}){
  this.w=watcher;this.plan=plan;this.publishRoot=publishRoot;this.templatesFile=templatesFile;this.seedsFile=seedsFile;this.topKols=topKols;
  const s=watcher.state;s.plan=s.plan||{days:{},drafted:{},feishuCursor:null};
 }
 get state(){return this.w.state.plan;}
 messages(id){const k=this.plan.devices?.[id]?.kinds;return DM_ACCOUNTS.has(id)&&(!Array.isArray(k)||k.includes('dm'));}
 fanMin(id){return this.plan.devices?.[id]?.fan_follow_min??FAN_FOLLOW_MIN;}
 async api(method,route,body){
  const svc=this.w.service();if(!svc)throw Object.assign(Error('SERVICE_UNCONFIGURED'),{code:'SERVICE_UNCONFIGURED'});
  const res=await this.w.fetchImpl(svc.url.replace(/\/$/,'')+route,{method,headers:{Authorization:'Bearer '+svc.token,'Content-Type':'application/json'},
   body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(30000)});
  const value=await res.json().catch(()=>({}));
  if(!res.ok)throw Object.assign(Error(value.error?.code||'HTTP_'+res.status),{code:value.error?.code||'HTTP_'+res.status});
  return value;
 }
 // Newest decide lists from KOL runs, best candidates first.
 // The ROCK-HOUSE catalog is the one creator list (merchants see the same):
 // best-engagement 50k+ food creators first (xhs-analysis
 // tools/rockhouse_kol_ingest.py top-kols). Empty when it cannot be read.
 async dbCandidates(){
  if(this.topKols)return this.topKols();
  const root=this.w.analysisRoot,py=path.join(root||'','.venv','bin','python');
  if(!root||!fs.existsSync(py)||!fs.existsSync(path.join(root,'tools','rockhouse_kol_ingest.py')))return [];
  const out=await new Promise(res=>execFile(py,['tools/rockhouse_kol_ingest.py','top-kols','--limit','200'],{cwd:root,timeout:90000,maxBuffer:8<<20},(e,o)=>res(e?null:o)));
  let rows=[];try{rows=JSON.parse(out||'[]');}catch{}
  return (Array.isArray(rows)?rows:[]).filter(r=>/^[a-f0-9]{24}$/i.test(r?.uid||'')&&(r.followers||0)>=MIN_FANS)
   .map(r=>({uid:r.uid,nickname:r.nickname,followers:r.followers,engagement_rate:r.engagement_rate,profile_url:'https://www.xiaohongshu.com/user/profile/'+r.uid,recent_notes:[],project:'rockhouse'}));
 }
 // Catalog creators first, then the KOL run lists for anyone not in it yet.
 async pool(){
  let db=[];try{db=await this.dbCandidates();}catch{}
  const seen=new Set(db.map(c=>c.uid));
  return [...db,...this.candidates().filter(c=>!seen.has(c.uid))];
 }
 candidates(){
  const runs=path.join(this.w.analysisRoot,'runtime','kol-runs');let files=[];
  try{for(const run of fs.readdirSync(runs)){const dir=path.join(runs,run,'artifacts','decide');
   try{for(const f of fs.readdirSync(dir))if(/^list_.*\.json$/.test(f))files.push(path.join(dir,f));}catch{}}}catch{}
  files.sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs);
  const rows=[];
  for(const f of files.slice(0,5)){try{for(const r of JSON.parse(fs.readFileSync(f,'utf8')))
   if(/^[a-f0-9]{24}$/i.test(r.uid||'')&&(r.followers||0)>=MIN_FANS)rows.push({...r,project:path.basename(path.dirname(path.dirname(path.dirname(f))))});}catch{}}
  // Shanghai creators first, then mid-size before the very largest.
  const score=r=>(r.city_mentioned?0:1)*10+(r.followers>=1e6?1:0);
  return rows.sort((a,b)=>score(a)-score(b)||b.followers-a.followers);
 }
 photoSets(){
  const inbox=path.join(this.publishRoot,'inbox');let sets=[];
  try{sets=fs.readdirSync(inbox,{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name).sort();}catch{}
  return sets.filter(s=>!this.state.drafted[s]).map(name=>{
   const dir=path.join(inbox,name);
   const images=fs.readdirSync(dir).filter(f=>IMAGE.test(f)).sort().slice(0,9).map(f=>path.join(dir,f));
   let note='';try{note=fs.readFileSync(path.join(dir,'note.txt'),'utf8').slice(0,1500);}catch{}
   return {name,images,note};
  }).filter(s=>s.images.length);
 }
 async draft(set){
  const answer=await this.w.ask('你为一个上海生活方式小红书账号写笔记草稿。只用给出的信息，不编造店名、价格或经历。返回JSON：{"title":"不超过20个字","content":"150-500字，口语，分段","tags":["3到6个话题，不带#"]}。只返回JSON。',
   JSON.stringify({photos:set.images.map(p=>path.basename(p)),owner_note:set.note}),{maxTokens:1500});
  if(!answer)return null;
  try{
   const j=JSON.parse(answer.replace(/^```(?:json)?|```$/g,'').trim());
   if(typeof j.title!=='string'||typeof j.content!=='string')return null;
   return {title:[...j.title].slice(0,20).join(''),content:[...j.content].slice(0,1000).join(''),
    tags:Array.isArray(j.tags)?j.tags.filter(t=>typeof t==='string').slice(0,6):[],images:set.images,visibility:'公开可见',set:set.name};
  }catch{return null;}
 }
 templates(){
  try{const list=JSON.parse(fs.readFileSync(this.templatesFile,'utf8'));
   // A template may name one of the creator's notes ({title}) or speak of the feed in general.
   return list.filter(t=>typeof t?.text==='string'&&t.text.split('{title}').length<=2);}catch{return [];}
 }
 // Opening messages for creators followed 0-2 days ago that have none yet:
 // drafts only, every one needs a person's approval before it is sent.
 async dmDrafts(now,errors){
  const templates=this.templates();
  if(!templates.length){errors.push('DM_TEMPLATES_MISSING');return [];}
  let acts=[];
  try{acts=(await this.api('GET','/v1/activities?kind=follow,dm&limit=500')).activities;}catch(e){errors.push(e.code);return [];}
  const messaged=new Set(acts.filter(a=>a.kind==='dm'&&!['failed','expired','rejected'].includes(a.state)).map(a=>a.payload.user_id));
  const byUid=new Map((await this.pool()).map(c=>[c.uid,c]));
  const out=[];
  for(const a of acts.filter(x=>x.kind==='follow'&&x.state==='done'&&this.messages(x.device_id)&&now-x.done_at<3*DAY&&!messaged.has(x.payload.user_id))){
   const c=byUid.get(a.payload.user_id),title=c&&noteTitle(c);
   // Different wording per creator, and not the same template twice in a row on one account.
   const recent=acts.filter(x=>x.kind==='dm'&&x.device_id===a.device_id).slice(0,10).map(x=>x.payload.template_id);
   const usable=templates.filter(t=>title||!t.text.includes('{title}'));
   if(!usable.length){errors.push('DM_NO_NOTE_TITLE');continue;}
   const pool=usable.filter(t=>!recent.includes(t.id)),from=pool.length?pool:usable;
   const pick=from[Math.floor(hash(a.payload.user_id+':'+acts.filter(x=>x.kind==='dm'&&x.payload.user_id===a.payload.user_id).length)*from.length)];
   const message=pick.text.replace('{title}',title||'');
   try{out.push(await this.api('POST','/v1/activities',{kind:'dm',device_id:a.device_id,note:a.note,
    payload:{user_id:a.payload.user_id,nickname:a.payload.nickname,profile_url:c?.profile_url||null,message,template_id:pick.id,followed_activity_id:a.id}}));}
   catch(e){errors.push(e.code);}
  }
  return out;
 }
 // Approved opening messages whose own account has not followed the creator:
 // they cannot go out until it does (D27, D34, D35 waited from 12-01). A follow
 // that is waiting, or that a person rejected, is left alone.
 async dmsWithoutFollow(errors){
  let acts=[];
  try{acts=(await this.api('GET','/v1/activities?kind=follow,dm&limit=500')).activities;}catch(e){errors.push(e.code);return [];}
  return acts.filter(d=>d.kind==='dm'&&d.state==='approved'&&!d.payload.reply&&this.messages(d.device_id)).sort((a,b)=>a.id-b.id).filter(d=>{
   const own=acts.filter(f=>f.kind==='follow'&&f.device_id===d.device_id&&f.payload.user_id===d.payload.user_id);
   if(own.some(f=>!['failed','expired'].includes(f.state)))return false;
   if(own.filter(f=>f.state==='failed').length<DM_FOLLOW_TRIES)return true;
   errors.push('DM_FOLLOW_FAILED D'+d.id);return false;
  // The follower count tells the creator from namesakes (F45, F47: USER_AMBIGUOUS).
  }).map(d=>({dm:d,followers:acts.find(f=>f.kind==='follow'&&f.payload.user_id===d.payload.user_id&&f.payload.followers>0)?.payload.followers}));
 }
 async daily(now){
  const day=localDay(now),key=String(day);
  if(now-day<PLAN_AT||this.state.days[key])return null;
  const follows=[],drafts=[],errors=[];
  // Top up each account's waiting follows; never pile proposals up. The
  // service keeps one proposal per creator, so a creator lands on one account.
  let waiting=[];
  try{waiting=(await this.api('GET','/v1/activities?state=proposed,approved&kind=follow&limit=200')).activities;}catch(e){errors.push(e.code);}
  const need=new Map(ACCOUNTS.map(id=>[id,Math.max(0,BUFFER[id]-waiting.filter(a=>a.device_id===id).length)]));
  const pool=await this.pool();
  for(const {dm:d,followers} of await this.dmsWithoutFollow(errors)){
   const id=d.device_id,i=pool.findIndex(c=>c.uid===d.payload.user_id),fans=(i<0?null:pool.splice(i,1)[0].followers)||followers;
   try{
    const a=await this.api('POST','/v1/activities',{kind:'follow',device_id:id,payload:{user_id:d.payload.user_id,nickname:d.payload.nickname,...(fans?{followers:fans}:{})},note:'before D'+d.id});
    if(a.state==='proposed'&&a.created>=day){follows.push(a);need.set(id,Math.max(0,(need.get(id)||0)-1));}
   }catch(e){errors.push(e.code);}
  }
  // Round-robin over the accounts, starting with a different one every day.
  const order=[...ACCOUNTS].sort((x,y)=>hash(x+day)-hash(y+day)),slots=[];
  for(let k=0;k<Math.max(...need.values());k++)for(const id of order)if(need.get(id)>k)slots.push(id);
  for(const id of slots){
   for(let i=0;i<pool.length;){
    const c=pool[i];
    if(!this.messages(id)&&(c.followers||0)<this.fanMin(id)){i++;continue;}
    pool.splice(i,1);
    try{
     const a=await this.api('POST','/v1/activities',{kind:'follow',device_id:id,payload:{user_id:c.uid,nickname:c.nickname,followers:c.followers},note:c.project});
     if(a.state==='proposed'&&a.created>=day){follows.push(a);break;}
    }catch(e){errors.push(e.code);if(e.code==='ACTIVITY_DEVICE_REQUIRED')break;}
   }
  }
  const dms=await this.dmDrafts(now,errors);
  for(const set of this.photoSets().slice(0,1)){
   const d=await this.draft(set);
   if(!d){errors.push('DRAFT_UNAVAILABLE');continue;}
   try{drafts.push(await this.api('POST','/v1/activities',{kind:'post',device_id:WEB,payload:d,note:'set '+set.name}));this.state.drafted[set.name]=day;}
   catch(e){errors.push(e.code);}
  }
  this.state.days[key]={follows:follows.map(a=>a.id),drafts:drafts.map(a=>a.id),dms:dms.map(a=>a.id)};
  const short={[WEB]:'web','android:7e9c701e':'Redmi','android:c7dee0b3':'OPPO'};
  const when=a=>new Date(a.auto_at+OFFSET).toISOString().slice(11,16);
  const text=['Crawler activity plan for today',
   follows.length?'Follows (run automatically after the time shown unless you reply "reject F<id>"):':'Follows: none proposed today.',
   ...follows.map(a=>`- F${a.id} [${short[a.device_id]||a.device_id}] ${a.payload.nickname||''} (${Math.round((a.payload.followers||0)/1000)}k fans) after ${when(a)}`),
   ...(dms.length?['DM drafts (sent only after "approve D<id>"):',...dms.map(a=>`- D${a.id} [${short[a.device_id]||a.device_id}] to ${a.payload.nickname}: ${a.payload.message}`)]:[]),
   ...drafts.flatMap(a=>[`Post draft P${a.id} (needs "approve P${a.id}"; "reject P${a.id}" drops it):`,`  Title: ${a.payload.title}`,`  ${a.payload.content.slice(0,160).replace(/\n/g,' ')}…`,`  Tags: ${a.payload.tags.join(', ')} | ${a.payload.images.length} photos`]),
   errors.length?`Problems: ${[...new Set(errors)].join(', ')}`:'',
   'Browsing runs in the crawl breaks. Commands also work on hpc: node tools/fleetctl.js approve P<id>'].filter(Boolean).join('\n');
  this.w.journal('activity plan',text);
  // With the Feishu bridge running, people see cards with buttons instead.
  if(!this.bridge())await this.w.feishu(text);
  return {follows:follows.length,drafts:drafts.length,dms:dms.length};
 }
 // Feishu replies from the approver only. Without the read scope or approver
 // id this does nothing; fleetctl approve/reject always works.
 bridge(){return (this.w.env?this.w.env():{}).FEISHU_BRIDGE==='1';}
 async approvals(){
  if(this.bridge())return 0;   // decisions arrive through the bridge
  const env=this.w.env?this.w.env():{};
  if(!env.FEISHU_APPROVER_OPEN_ID)return 0;
  const token=await this.w.feishuToken?.();if(!token)return 0;
  const O='https://open.feishu.cn/open-apis';
  const r=await (await this.w.fetchImpl(O+'/im/v1/messages?container_id_type=chat&container_id='+env.FEISHU_CHAT_ID+'&sort_type=ByCreateTimeDesc&page_size=20',
   {headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(15000)})).json();
  if(r.code!==0)return 0;
  const items=(r.data?.items||[]).filter(m=>m.sender?.sender_type==='user'&&m.sender.id===env.FEISHU_APPROVER_OPEN_ID&&m.msg_type==='text')
   .sort((a,b)=>Number(a.create_time)-Number(b.create_time));
  const cursor=this.state.feishuCursor;let n=0;
  // First run only sets the cursor: messages from before it are never acted on.
  if(!cursor){this.state.feishuCursor=Math.max(this.w.now(),...items.map(m=>Number(m.create_time)));return 0;}
  for(const m of items){
   if(cursor&&Number(m.create_time)<=cursor)continue;
   this.state.feishuCursor=Number(m.create_time);
   let text='';try{text=JSON.parse(m.body?.content||'{}').text||'';}catch{}
   const cmd=text.trim().match(/^(approve|reject)\s+([FPD])(\d+)$/i);
   if(!cmd)continue;
   try{const a=await this.api('POST',`/v1/activities/${cmd[3]}/${cmd[1].toLowerCase()}`,{by:'feishu'});
    await this.w.feishu(`${cmd[2].toUpperCase()}${a.id} ${a.state}.`);n++;}
   catch(e){await this.w.feishu(`${cmd[2].toUpperCase()}${cmd[3]}: ${e.code}`);}
  }
  return n;
 }
 // Any photo we already have (draft or inbox) to open the editor with.
 anyPhoto(){
  const walk=(dir,depth)=>{let list=[];try{list=fs.readdirSync(dir,{withFileTypes:true});}catch{return null;}
   for(const e of list.sort((a,b)=>a.name.localeCompare(b.name))){const f=path.join(dir,e.name);
    if(e.isFile()&&IMAGE.test(e.name))return f;
    if(e.isDirectory()&&depth<3){const x=walk(f,depth+1);if(x)return x;}}
   return null;};
  return walk(this.publishRoot,0);
 }
 async topics(now){
  const s=this.state;s.topics=s.topics||{written:0};
  let acts=[];
  try{acts=(await this.api('GET','/v1/activities?kind=topics&limit=50')).activities;}catch(e){return;}
  // A finished read newer than the last one written becomes latest.json.
  const done=acts.filter(a=>a.state==='done'&&a.id>s.topics.written).sort((a,b)=>b.id-a.id)[0];
  if(done){
   const tags=(done.result?.tags||[]).filter(t=>t.views>=TOPIC_MIN_VIEWS).sort((a,b)=>b.views-a.views).slice(0,TOPIC_KEEP);
   const dir=path.join(this.w.analysisRoot,'runtime','topic-tags');fs.mkdirSync(dir,{recursive:true});
   const file={collected_at:done.done_at,device_id:done.device_id,activity_id:done.id,seen:(done.result?.tags||[]).length,tags};
   fs.writeFileSync(path.join(dir,'latest.json.tmp'),JSON.stringify(file,null,1));fs.renameSync(path.join(dir,'latest.json.tmp'),path.join(dir,'latest.json'));
   fs.writeFileSync(path.join(dir,'topics-'+done.id+'.json'),JSON.stringify(file,null,1));
   s.topics.written=done.id;
   const fmt=v=>v>=1e8?(v/1e8).toFixed(1)+'亿':Math.round(v/1e4)+'万';
   const text=`Topic tags refreshed: ${tags.length} tags with 1M+ views (of ${file.seen} seen). Top: ${tags.slice(0,8).map(t=>t.tag+' '+fmt(t.views)).join(', ')}`;
   this.w.journal('topic tags',text);await this.w.feishu?.(text);
  }
  const last=Math.max(0,...acts.filter(a=>a.state==='done').map(a=>a.done_at||0));
  if(acts.some(a=>['proposed','approved'].includes(a.state))||now-last<TOPICS_EVERY)return;
  // Not more than one try a day after a failure.
  const failed=Math.max(0,...acts.filter(a=>a.state==='failed').map(a=>a.done_at||0));
  if(now-failed<DAY)return;
  let seeds=[];try{seeds=JSON.parse(fs.readFileSync(this.seedsFile,'utf8')).filter(t=>typeof t==='string').slice(0,12);}catch{}
  const image=this.anyPhoto();
  if(!seeds.length||!image){this.w.journal('topic read skipped',!seeds.length?'TOPIC_SEEDS_MISSING':'TOPIC_PHOTO_MISSING');return;}
  for(const id of DM_ACCOUNTS){
   try{await this.api('POST','/v1/activities',{kind:'topics',device_id:id,payload:{seeds,image},note:'monthly topic read'});return;}
   catch(e){if(!['ACTIVITY_DEVICE_REQUIRED','ACTIVITY_UNSUPPORTED'].includes(e.code)){this.w.journal('topic read failed',String(e.code));return;}}
  }
 }
 // Once a day, our XHS outreach state (this queue + the desktop momo app copy)
 // goes to ROCK-HOUSE, where operators see 연락 가능 / 미접촉 (xhs-analysis
 // tools/rockhouse_contact.py sync-outreach; view creator_contact_status).
 async syncOutreach(now){
  const day=localDay(now),key=String(day),s=this.state;s.outreachSync=s.outreachSync||{};
  if(now-day<PLAN_AT||s.outreachSync[key])return null;
  if(this.syncContact){s.outreachSync[key]=await this.syncContact();return s.outreachSync[key];}
  const root=this.w.analysisRoot,py=path.join(root||'','.venv','bin','python');
  if(!root||!fs.existsSync(py)||!fs.existsSync(path.join(root,'tools','rockhouse_contact.py')))return null;
  const out=await new Promise(res=>execFile(py,['tools/rockhouse_contact.py','sync-outreach'],{cwd:root,timeout:180000,maxBuffer:4<<20},(e,o)=>res(e?{error:String(e.code||e.message).slice(0,200)}:o)));
  let result;try{result=typeof out==='string'?JSON.parse(out):out;}catch{result={error:'BAD_OUTPUT'};}
  s.outreachSync[key]={at:now,...result};
  this.w.journal('outreach sync',JSON.stringify(result));
  return result;
 }
 async cycle(now){
  try{await this.daily(now);}catch(e){this.w.journal('activity plan failed',String(e.code||e.message));}
  try{await this.syncOutreach(now);}catch(e){this.w.journal('outreach sync failed',String(e.code||e.message));}
  try{await this.topics(now);}catch(e){this.w.journal('topic read failed',String(e.code||e.message));}
  try{await this.approvals();}catch{}
 }
}
module.exports={Planner,FOLLOWS_PER_DAY};
