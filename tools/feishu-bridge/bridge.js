'use strict';
// Feishu bridge: people approve crawler activities and answer KOLs from Feishu.
//  - one interactive card per pending dm / post activity, one card per batch
//    of proposed follows; a card is never sent twice (state on disk, the send
//    is recorded before it goes out)
//  - Approve / Reject buttons and "@bot ok D12" / "@bot reject D12" arrive over
//    Feishu's long connection; only FEISHU_APPROVER_OPEN_ID may decide; the
//    service records by="feishu:<open_id>" and the card shows the result
//  - a KOL reply (new inbound DM) becomes a card with the whole thread; a
//    person replies to that card with @bot and the text is queued through
//    POST /v1/dm/reply. The bridge itself never writes to KOLs, and it refuses
//    texts that ask for WeChat, phone numbers or links.
//  - reply flow: each new reply is read by the LOCAL model (class + a WeChat
//    ID written indirectly), stored on the thread, and the card offers
//    [Send the one fixed follow-up] [Save WeChat ID] [Skip]. A card nobody
//    touched gets one reminder after 6 h, and a "reply window closing" notice
//    24 h after the creator's reply.
const fs=require('node:fs'),path=require('node:path');
const cards=require('./cards');
const flowLib=require('./reply_flow');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,OFFSET=8*HOUR;
const FOLLOW_SETTLE=2*MIN,CALLBACK_BUDGET=2500,MAX_REPLY=500;
const COMMAND=/^(ok|approve|yes|reject|no)\s+([DPF])\s*(\d+)$/i;
const BARE=/^(ok|approve|yes|reject|no)$/i;
const APPROVE=/^(ok|approve|yes)$/i;
// "ok all" approves every waiting DM and follow; "ok all D" / "ok all F" one kind.
const ALL=/^(ok|approve|yes)\s+all(?:\s+([DF]))?$/i;
const CARD_KINDS=new Set(['dm','post','publish']);
const REMIND_AFTER=6*HOUR,CLOSING_AFTER=24*HOUR;

function readEnv(file){
 const env={};try{for(const line of fs.readFileSync(file,'utf8').split('\n')){const m=line.match(/^([A-Z0-9_]+)=(.*)$/);if(m)env[m[1]]=m[2].trim().replace(/^"|"$/g,'');}}catch{}
 return env;
}
const keyOf=t=>t.device_id+'|'+t.user_id;
const actOf=v=>v?.activity&&typeof v.activity==='object'?v.activity:v;

class Bridge {
 constructor({runtime,feishu,service,chatId,approvers=[],now=Date.now,log=()=>{},stateName='state.json',ask=null,contacts=null}){
  // ask: the local model (reply_flow.localAsk), null = rules only.
  // contacts: reply_flow.contactSaver (null = every save stays pending).
  Object.assign(this,{feishu,service,chatId,approvers:new Set(approvers.filter(Boolean)),now,log,ask,contacts});
  this.dir=path.join(runtime,'feishu-bridge');fs.mkdirSync(this.dir,{recursive:true,mode:0o700});
  this.file=path.join(this.dir,stateName);
  this.state={cards:{},groups:{},threads:{},threadMsgs:{},images:{},seen:[],startedAt:now(),...this.load()};
  this.syncing=null;
 }
 load(){try{return JSON.parse(fs.readFileSync(this.file,'utf8'));}catch{return {};}}
 save(){fs.writeFileSync(this.file+'.tmp',JSON.stringify(this.state),{mode:0o600});fs.renameSync(this.file+'.tmp',this.file);}

 // ---- crawler service ----
 async api(method,route,body){
  const svc=typeof this.service==='function'?this.service():this.service;
  if(!svc)throw Object.assign(Error('SERVICE_UNCONFIGURED'),{code:'SERVICE_UNCONFIGURED'});
  const res=await (svc.fetchImpl||fetch)(svc.url.replace(/\/$/,'')+route,{method,headers:{Authorization:'Bearer '+svc.token,'Content-Type':'application/json'},
   body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000)});
  const value=await res.json().catch(()=>({}));
  if(!res.ok){const code=value.error?.code||value.code||'HTTP_'+res.status;throw Object.assign(Error(code),{code,status:res.status});}
  return value;
 }
 async activities(){return ((await this.api('GET','/v1/activities')).activities||[]);}
 async decide(id,approved,openId){
  const by='feishu:'+openId;
  try{return actOf(await this.api('POST','/v1/activities/decide',{id,approved,by}));}
  catch(e){
   // Older service builds only have /v1/activities/:id/approve|reject.
   if(e.status!==404||e.code==='ACTIVITY_NOT_FOUND')throw e;
   return actOf(await this.api('POST',`/v1/activities/${id}/${approved?'approve':'reject'}`,{by}));
  }
 }

 // ---- card bookkeeping ----
 snapshot(a){const {id,kind,device_id,payload,state,note,created,auto_at,decided,decided_by,result}=a;return {id,kind,device_id,payload,state,note,created,auto_at,decided,decided_by,result};}
 render(entry){
  if(entry.group){
   const g=this.state.groups[entry.group];
   return cards.followPlanCard(g.ids.map(id=>this.state.cards[id]?.snap).filter(Boolean),{day:g.day,group:entry.group});
  }
  const a=entry.snap;
  if(a.kind==='dm')return cards.dmCard(a);
  return cards.postCard(a,(a.payload?.images||[]).map(p=>this.state.images[p]?.key||null));
 }
 async imageKeys(paths){
  for(const p of (paths||[]).slice(0,9)){
   let mtime;try{mtime=fs.statSync(p).mtimeMs;}catch{continue;}
   if(this.state.images[p]?.mtime===mtime)continue;
   try{this.state.images[p]={key:await this.feishu.uploadImage(p),mtime};this.save();}
   catch(e){this.log('image upload failed '+path.basename(p)+' '+(e.code||e.message));}
  }
 }
 // Record first, then send: a crash mid-send never leads to a second card.
 async announce(a){
  const entry={kind:a.kind,state:a.state,snap:this.snapshot(a),msg:null,sending:this.now()};
  this.state.cards[a.id]=entry;this.save();
  if(a.kind!=='dm')await this.imageKeys(a.payload?.images);
  try{entry.msg=await this.feishu.sendCard(this.chatId,this.render(entry));delete entry.sending;this.save();return true;}
  catch(e){delete this.state.cards[a.id];this.save();this.log(`card ${cards.tag(a)} not sent: ${e.code||e.message}`);return false;}
 }
 async announceFollows(list){
  const day=new Date(this.now()+OFFSET).toISOString().slice(0,10);
  const gid='g'+this.now()+'_'+list[0].id;
  this.state.groups[gid]={ids:list.map(a=>a.id),day,msg:null};
  for(const a of list)this.state.cards[a.id]={kind:'follow',state:a.state,snap:this.snapshot(a),group:gid};
  this.save();
  try{this.state.groups[gid].msg=await this.feishu.sendCard(this.chatId,this.render(this.state.cards[list[0].id]));this.save();return true;}
  catch(e){for(const a of list)delete this.state.cards[a.id];delete this.state.groups[gid];this.save();this.log('follow plan not sent: '+(e.code||e.message));return false;}
 }
 messageOf(entry){return entry.group?this.state.groups[entry.group]?.msg:entry.msg;}
 // Apply a new activity state; returns the entry when its card changed.
 apply(a){
  const entry=this.state.cards[a.id];if(!entry)return null;
  const changed=entry.state!==a.state||entry.snap.decided_by!==a.decided_by||JSON.stringify(entry.snap.result)!==JSON.stringify(a.result);
  entry.snap={...entry.snap,...this.snapshot(a),payload:a.payload||entry.snap.payload};entry.state=a.state;
  return changed?entry:null;
 }
 async refresh(entry){
  const msg=this.messageOf(entry);if(!msg)return;
  try{await this.feishu.updateCard(msg,this.render(entry));}catch(e){this.log('card update failed: '+(e.code||e.message));}
 }

 // ---- polling: new activities, state changes, KOL replies ----
 sync(){
  if(!this.syncing)this.syncing=this._sync().finally(()=>{this.syncing=null;});
  return this.syncing;
 }
 async _sync(){
  const now=this.now(),out={cards:0,updated:0,threads:0};
  const list=await this.activities();
  const fresh=[],follows=[];
  for(const a of list){
   const changed=this.apply(a);
   if(changed){await this.refresh(changed);out.updated++;}
   if(this.state.cards[a.id]||a.state!=='proposed')continue;
   if(CARD_KINDS.has(a.kind))fresh.push(a);
   else if(a.kind==='follow')follows.push(a);
  }
  this.save();
  for(const a of fresh.sort((x,y)=>x.id-y.id))if(await this.announce(a))out.cards++;
  // Proposals come in bursts: wait until the batch has settled, then one card.
  if(follows.length&&follows.every(a=>now-(a.created||0)>=FOLLOW_SETTLE)&&await this.announceFollows(follows.sort((x,y)=>x.id-y.id)))out.cards++;
  out.threads=await this.syncThreads(now);
  return out;
 }
 async syncThreads(now){
  // On the first start only replies from the last day are announced.
  const since=Math.max(this.state.startedAt-DAY,now-7*DAY);
  let threads;
  try{threads=(await this.api('GET','/v1/dm/threads?since='+since)).threads||[];}
  catch(e){if(e.status===404)return 0;throw e;}
  let n=0;
  for(const t of threads){
   const k=keyOf(t),seen=this.state.threads[k]||{lastIn:0,msgs:[]};
   const lastIn=t.last_in_at||Math.max(0,...(t.messages||[]).filter(m=>m.dir==='in').map(m=>m.at||0));
   if(!lastIn||lastIn<=seen.lastIn||lastIn<since)continue;
   const flow=await this.read(t,lastIn);
   this.state.threads[k]={...seen,lastIn,nickname:t.nickname,device_id:t.device_id,user_id:t.user_id,sending:now};this.save();
   const card=cards.threadCard(t,{activityId:seen.lastRelay,flow});
   let msg=null;
   try{
    // Later replies go under the first card, so one KOL stays one thread in Feishu.
    const first=seen.msgs[0];
    msg=first?await this.feishu.replyCard(first,card).catch(()=>this.feishu.sendCard(this.chatId,card)):await this.feishu.sendCard(this.chatId,card);
   }catch(e){this.state.threads[k]=seen;this.save();this.log('thread card not sent: '+(e.code||e.message));continue;}
   const entry=this.state.threads[k];delete entry.sending;
   // The previous card's buttons are for an older reply: say so there.
   if(seen.flow&&!seen.flow.action&&seen.flow.msg){const old={...seen.flow,action:'superseded'};await this.feishu.updateCard(seen.flow.msg,cards.threadCard(seen.snap||t,{flow:old})).catch(()=>{});}
   entry.msgs=[...seen.msgs,msg].slice(-20);this.state.threadMsgs[msg]=k;
   entry.snap=this.threadSnap(t);entry.flow={...flow,msg,cardAt:now};this.save();n++;
  }
  await this.retryPending();
  await this.remind(now);
  return n;
 }

 // ---- reply flow ----
 threadSnap(t){return {device_id:t.device_id,user_id:t.user_id,nickname:t.nickname,profile_url:t.profile_url||null,messages:(t.messages||[]).slice(-30)};}
 // Read the newest reply (local model, rules as fallback) and store it on the thread.
 async read(t,lastIn){
  let r;
  try{r=await flowLib.classify(t,{ask:this.ask});}
  catch(e){r={class:'unclassified',wechat:flowLib.extractWechat(flowLib.latestInbound(t.messages)),by:'rules'};}
  const flow={class:r.class,wechat:r.wechat||null,by:r.by,for:lastIn,action:null};
  await this.annotate(t,{reply_class:flow.class,reply_wechat:flow.wechat,reply_for:lastIn,reply_action:null}).catch(e=>this.log('annotate failed: '+(e.code||e.message)));
  return flow;
 }
 async annotate(t,fields){
  try{return await this.api('POST','/v1/dm/annotate',{device_id:t.device_id,user_id:t.user_id,fields});}
  catch(e){if(e.status===404&&e.code!=='DM_THREAD_NOT_FOUND')return null;throw e;}   // older service build
 }
 renderThread(k){const t=this.state.threads[k];return cards.threadCard(t.snap||t,{activityId:t.lastRelay,flow:t.flow});}
 async refreshThread(k){const f=this.state.threads[k]?.flow;if(f?.msg)await this.feishu.updateCard(f.msg,this.renderThread(k)).catch(e=>this.log('card update failed: '+(e.code||e.message)));}
 // A button on a reply card: dm_send / dm_save / dm_skip.
 async flowAction(op,value,form,openId){
  const k=value?.key,t=k&&this.state.threads[k],flow=t?.flow;
  if(!flow)return {ok:false,message:'This reply card is no longer tracked.'};
  if(value.for!==flow.for)return {ok:false,info:true,message:'This card is for an older reply; use the newest card.'};
  if(flow.action)return {ok:false,info:true,message:`Already handled (${flow.action}).`,key:k};
  const by='feishu:'+openId,who=t.nickname||t.user_id;
  if(op==='dm_skip'){
   await this.annotate(t,{reply_action:'skipped',reply_action_by:by}).catch(()=>{});
   Object.assign(flow,{action:'skipped',actionBy:by,actionAt:this.now(),error:null});this.save();
   return {ok:true,message:`Skipped ${who}.`,key:k};
  }
  if(op==='dm_send'){
   if(!flowLib.SEND_FOR.has(flow.class))return {ok:false,message:'The follow-up is only offered for interested replies and questions.',key:k};
   try{
    const a=actOf(await this.api('POST','/v1/dm/reply',{device_id:t.device_id,user_id:t.user_id,text:flowLib.FOLLOW_UP,by}));
    if(a?.id)t.lastRelay=a.id;
    await this.annotate(t,{reply_action:'sent',reply_action_by:by}).catch(()=>{});
    Object.assign(flow,{action:'sent',actionBy:by,actionAt:this.now(),activityId:a?.id||null,sentText:flowLib.FOLLOW_UP,error:null});this.save();
    return {ok:true,message:`Queued${a?.id?' as D'+a.id:''}: sent to ${who} in the phone's next active block.`,key:k};
   }catch(e){flow.error='Send failed: '+(e.code||e.message);this.save();return {ok:false,message:flow.error,key:k};}
  }
  if(op==='dm_save'){
   const wechat=String(form?.wechat??flow.wechat??'').trim();
   if(!flowLib.validId(wechat))return {ok:false,message:'Not a WeChat ID (6-20 letters/digits/_/-, starting with a letter) or a mobile number.'};
   const r=this.contacts?await this.contacts.save(t.user_id,wechat):{pending:true};
   // A failed write stays decided (wechat_saved_pending) and is retried hourly.
   const done=r.ok===true,error=r.ok===false?'ROCK-HOUSE write failed: '+r.code:null;
   await this.annotate(t,{reply_action:'saved',reply_action_by:by,wechat_saved:wechat,wechat_pending:done?0:1,status:done?'wechat_saved':'wechat_saved_pending'}).catch(()=>{});
   Object.assign(flow,{action:done?'saved':'pending',saved:wechat,already:!!r.already,actionBy:by,actionAt:this.now(),error,retryAt:error?this.now()+HOUR:null});this.save();
   if(error)return {ok:false,message:`${error}. Kept ${wechat} for ${who}; retried every hour.`,key:k};
   return {ok:true,message:r.pending?`Kept ${wechat} for ${who}; written to ROCK-HOUSE once the helper is installed.`:
    r.already?`${who} already has a WeChat ID in ROCK-HOUSE (not overwritten).`:`Saved ${wechat} for ${who}: now contactable.`,key:k};
  }
  return {ok:false,message:'Unknown action.'};
 }
 // Saves decided while the helper was missing go through once it exists.
 async retryPending(){
  if(!this.contacts?.available?.())return;
  for(const [k,t] of Object.entries(this.state.threads)){
   const f=t.flow;if(f?.action!=='pending'||(f.retryAt&&f.retryAt>this.now()))continue;
   const r=await this.contacts.save(t.user_id,f.saved);
   if(r.pending)continue;
   if(r.ok===false){const error='ROCK-HOUSE write failed: '+r.code,changed=f.error!==error;f.error=error;f.retryAt=this.now()+HOUR;this.save();if(changed)await this.refreshThread(k);continue;}
   Object.assign(f,{action:'saved',already:!!r.already,error:null,retryAt:null});
   await this.annotate(t,{wechat_pending:0,status:'wechat_saved'}).catch(()=>{});
   this.save();await this.refreshThread(k);
  }
 }
 // Our side is slow: one reminder after 6 h untouched, one "closing" notice at 24 h.
 async remind(now){
  for(const t of Object.values(this.state.threads)){
   const f=t.flow;if(!f||f.action||!f.msg||f.for<now-3*DAY)continue;
   const who=t.nickname||t.user_id;
   if(!f.closing&&now-f.for>=CLOSING_AFTER){
    f.closing=f.reminded=true;this.save();
    await this.feishu.replyText(f.msg,`Reply window closing: ${who} replied at ${cards.hhmm(f.for)} (24 h ago) and has had no answer from us. Send, Save or Skip on the card above.`).catch(e=>this.log('notice failed: '+(e.code||e.message)));
   }else if(!f.reminded&&now-f.cardAt>=REMIND_AFTER){
    f.reminded=true;this.save();
    await this.feishu.replyText(f.msg,`Reminder: ${who}'s reply has waited 6 h with no decision. Send, Save or Skip on the card above.`).catch(e=>this.log('reminder failed: '+(e.code||e.message)));
   }
  }
 }

 // ---- Feishu events (long connection) ----
 approver(openId){return !!openId&&this.approvers.has(openId);}
 seen(id){
  if(!id)return false;
  if(this.state.seen.includes(id))return true;
  this.state.seen=[...this.state.seen,id].slice(-500);this.save();return false;
 }
 // Card button. Must answer within 3 s; a slow service gets a toast now and
 // the card update afterwards.
 async onCardAction(data){
  const openId=data?.operator?.open_id;
  let value=data?.action?.value;if(typeof value==='string'){try{value=JSON.parse(value);}catch{value={};}}
  const id=Number(value?.id),op=value?.op;
  if(!this.approver(openId))return {toast:{type:'error',content:'Only the approver can decide.'}};
  if(typeof op==='string'&&op.startsWith('dm_')){
   const work=this.flowAction(op,value,data?.action?.form_value,openId);
   const timer=new Promise(r=>setTimeout(()=>r(null),CALLBACK_BUDGET).unref?.());
   const done=await Promise.race([work,timer]);
   if(!done){work.then(r=>r.key&&this.refreshThread(r.key)).catch(()=>{});return {toast:{type:'info',content:'Working on it…'}};}
   const out={toast:{type:done.ok?'success':done.info?'info':'error',content:done.message}};
   if(done.key)out.card={type:'raw',data:this.renderThread(done.key)};
   return out;
  }
  if(op==='approve_all'){
   const group=value?.group?String(value.group):null;
   if(!group&&value?.kind!=='dm')return {toast:{type:'error',content:'Unknown action.'}};
   const clicked=group?this.state.cards[this.state.groups[group]?.ids?.[0]]:this.state.cards[id];
   const work=this.approveAll(group?{group}:{kinds:['dm']},openId,{skip:clicked?this.messageOf(clicked):null});
   const timer=new Promise(r=>setTimeout(()=>r(null),CALLBACK_BUDGET).unref?.());
   const done=await Promise.race([work,timer]);
   if(!done){work.then(()=>clicked&&this.refresh(clicked)).catch(()=>{});return {toast:{type:'info',content:'Approving all… the cards update as each one goes through.'}};}
   const out={toast:{type:done.ok?(done.info?'info':'success'):'error',content:done.message}};
   if(clicked)out.card={type:'raw',data:this.render(clicked)};
   return out;
  }

  const work=this.decideAndShow(id,op==='approve',openId,{patch:false});
  const timer=new Promise(r=>setTimeout(()=>r(null),CALLBACK_BUDGET).unref?.());
  const done=await Promise.race([work,timer]);
  if(!done){work.then(r=>r.entry&&this.refresh(r.entry)).catch(()=>{});return {toast:{type:'info',content:'Working on it…'}};}
  const out={toast:{type:done.ok?'success':done.info?'info':'error',content:done.message}};
  if(done.entry)out.card={type:'raw',data:this.render(done.entry)};
  return out;
 }
 async decideAndShow(id,approved,openId,{patch=true}={}){
  const entry=this.state.cards[id],label=entry?cards.tag(entry.snap):'#'+id;
  if(approved&&entry?.snap?.kind==='dm'&&cards.dmBlocked(entry.snap))
   return {ok:false,blocked:true,message:`${label}: blocked, the message asks for contact details off XHS.`,entry};
  try{
   const a=await this.decide(id,approved,openId);
   const changed=a&&this.apply(a);this.save();
   if(changed&&patch)await this.refresh(changed);
   return {ok:true,message:`${a?cards.tag(a):label} ${approved?'approved':'rejected'}.`,entry:this.state.cards[id]||null};
  }catch(e){
   if(e.code==='ACTIVITY_ALREADY_DECIDED'){
    const a=(await this.activities().catch(()=>[])).find(x=>x.id===id);
    const changed=a&&this.apply(a);this.save();
    if(changed&&patch)await this.refresh(changed);
    return {ok:false,info:true,message:`${label} was already ${a?.state||'decided'}.`,entry:this.state.cards[id]||null};
   }
   return {ok:false,message:`${label}: ${e.code||e.message}`,entry:null};
  }
 }
 // ---- approve all ----
 // Cards already shown in Feishu and still waiting: a card being sent, or an
 // activity that has no card yet, waits for its own decision. Posts are never
 // approved in bulk. Returns [ids to approve, blocked DM count].
 waiting({kinds=['dm','follow'],group=null}={}){
  const open=Object.entries(this.state.cards).filter(([,e])=>e.state==='proposed'&&!e.sending&&this.messageOf(e)&&
   (group?e.group===group:kinds.includes(e.snap.kind)));
  const blocked=open.filter(([,e])=>e.snap.kind==='dm'&&cards.dmBlocked(e.snap)).length;
  return [open.filter(([,e])=>!(e.snap.kind==='dm'&&cards.dmBlocked(e.snap))).map(([id])=>Number(id)).sort((a,b)=>a-b),blocked];
 }
 // One by one through the service (each gets by=feishu:<open_id>); every card
 // that changed is updated once, except `skip` (answered in the callback).
 async approveAll(scope,openId,{skip=null}={}){
  const [ids,blocked]=this.waiting(scope);
  const plural=(k,w)=>`${k} ${w}${k===1?'':'s'}`;
  if(!ids.length)return {ok:true,info:true,message:`Nothing waiting to approve${blocked?`; ${plural(blocked,'blocked DM')} need a reject`:''}.`};
  const n={dm:0,follow:0},touched=new Map();let already=0,failed=0,error=null;
  for(const id of ids){
   const kind=this.state.cards[id]?.snap?.kind==='follow'?'follow':'dm';
   const r=await this.decideAndShow(id,true,openId,{patch:false});
   if(r.entry)touched.set(this.messageOf(r.entry),r.entry);
   if(r.ok)n[kind]++;else if(r.info)already++;else{failed++;error=error||r.message;}
  }
  for(const [msg,entry] of touched)if(msg&&msg!==skip)await this.refresh(entry);
  const done=[n.dm&&plural(n.dm,'DM'),n.follow&&plural(n.follow,'follow')].filter(Boolean).join(' and ');
  const extra=[blocked&&`${blocked} blocked (asks for contact details) skipped`,already&&`${already} already decided`,failed&&`${failed} failed (${error})`].filter(Boolean);
  return {ok:!failed,message:`Approved ${done||'nothing'}${extra.length?'; '+extra.join('; '):''}.`};
 }
 // Text that @mentions the bot. Returned for tests; never throws.
 async onMessage(data){
  const m=data?.message||{},openId=data?.sender?.sender_id?.open_id;
  if(data?.sender?.sender_type&&data.sender.sender_type!=='user')return {ignored:'sender'};
  if(this.seen(m.message_id))return {ignored:'duplicate'};
  if(m.message_type!=='text')return {ignored:'type'};
  let text='';try{text=JSON.parse(m.content||'{}').text||'';}catch{}
  text=text.replace(/@_user_\d+/g,'').replace(/\s+/g,' ').trim();
  const reply=t=>this.feishu.replyText(m.message_id,t).catch(e=>this.log('reply failed: '+(e.code||e.message)));
  const parent=m.parent_id||m.root_id;
  // The log names the sender so the approver's open_id can be found at setup.
  if(!this.approver(openId)){this.log('message from non-approver open_id '+openId);await reply('Only the approver can decide or answer KOLs from Feishu.');return {refused:'approver'};}
  const all=text.match(ALL);
  if(all){
   const only={D:['dm'],F:['follow']}[(all[2]||'').toUpperCase()];
   const r=await this.approveAll({kinds:only||['dm','follow']},openId);await reply(r.message);return {decided:r};
  }
  const cmd=text.match(COMMAND);
  if(cmd){
   const id=Number(cmd[3]),entry=this.state.cards[id];
   const want={D:'dm',P:'post',F:'follow'}[cmd[2].toUpperCase()];
   if(entry&&!(entry.snap.kind===want||(want==='post'&&entry.snap.kind==='publish'))){await reply(`${cmd[2].toUpperCase()}${id} is ${cards.tag(entry.snap)}.`);return {refused:'kind'};}
   const r=await this.decideAndShow(id,APPROVE.test(cmd[1]),openId);await reply(r.message);return {decided:r};
  }
  const threadKey=parent&&(this.state.threadMsgs[m.root_id]||this.state.threadMsgs[m.parent_id]);
  if(threadKey)return this.relay(threadKey,text,reply);
  // "ok" / "reject" as a reply to an activity card.
  const target=parent&&Object.entries(this.state.cards).find(([,e])=>!e.group&&(e.msg===m.parent_id||e.msg===m.root_id));
  if(target&&BARE.test(text)){const r=await this.decideAndShow(Number(target[0]),APPROVE.test(text),openId);await reply(r.message);return {decided:r};}
  await reply('Commands: "ok D12" / "reject D12" (D=DM, P=post, F=follow), "ok all" (every waiting DM and follow; "ok all D" / "ok all F" for one kind). To answer a KOL, reply to its "KOL replied" card.');
  return {help:true};
 }
 async relay(key,text,reply){
  const t=this.state.threads[key];
  if(!text){await reply('Empty reply: nothing sent.');return {refused:'empty'};}
  if(cards.CONTACT.test(text)){await reply('Not sent: asking for WeChat, phone numbers, QQ or links gets the XHS account restricted. Please rephrase.');return {refused:'contact'};}
  if([...text].length>MAX_REPLY){await reply(`Not sent: keep it under ${MAX_REPLY} characters.`);return {refused:'length'};}
  try{
   const a=actOf(await this.api('POST','/v1/dm/reply',{device_id:t.device_id,user_id:t.user_id,text}));
   if(a?.id){t.lastRelay=a.id;this.save();}
   // A typed answer counts as our reply: no reminders, buttons closed.
   if(t.flow&&!t.flow.action){Object.assign(t.flow,{action:'sent',actionBy:'feishu:relay',actionAt:this.now(),activityId:a?.id||null,sentText:text});this.save();
    await this.annotate(t,{reply_action:'sent',reply_action_by:'feishu:relay'}).catch(()=>{});await this.refreshThread(key);}
   const who=(cards.PERSONAS[t.device_id]||t.device_id).replace(/ \(.*\)$/,'');
   await reply(`Queued${a?.id?' as D'+a.id:''}: ${who} sends it to ${t.nickname||t.user_id} in its next active block.`);
   return {relayed:a};
  }catch(e){await reply('Not queued: '+(e.code||e.message));return {failed:e.code||e.message};}
 }

 // ---- running ----
 async connect(lark){
  const ws=new lark.WSClient({appId:this.feishu.appId,appSecret:this.feishu.appSecret,loggerLevel:lark.LoggerLevel.warn,
   onReady:()=>this.log('long connection ready'),onError:e=>this.log('long connection failed: '+(e?.message||e)),
   onReconnecting:()=>this.log('long connection reconnecting')});
  const dispatcher=new lark.EventDispatcher({}).register({
   // Message events must be acknowledged quickly; the work continues after.
   'im.message.receive_v1':data=>{this.onMessage(data).catch(e=>this.log('message failed: '+(e.code||e.message)));},
   'card.action.trigger':data=>this.onCardAction(data).catch(e=>({toast:{type:'error',content:String(e.code||e.message)}})),
  });
  await ws.start({eventDispatcher:dispatcher});
  this.ws=ws;return ws;
 }
 async run({intervalMs=MIN,signal}={}){
  while(!signal?.aborted){
   try{const r=await this.sync();if(r.cards||r.updated||r.threads)this.log(`sync: ${r.cards} new card(s), ${r.updated} updated, ${r.threads} thread(s)`);}
   catch(e){this.log('sync failed: '+(e.code||e.message));}
   // A little jitter so polls never line up with other timers.
   await new Promise(r=>setTimeout(r,intervalMs*(0.8+0.4*Math.random())));
  }
 }
}

function fromEnv({analysisRoot,runtime,env=process.env,fetchImpl=fetch,log=m=>process.stderr.write('[feishu-bridge] '+m+'\n')}){
 const file=readEnv(path.join(analysisRoot,'.env')),all={...file,...env},home=env.HOME||'';
 const {Feishu}=require('./feishu');
 const appSecret=all.FEISHU_APP_SECRET||all.PIPELINE_AGENT_APP_SECRET;
 const chatId=all.FEISHU_BRIDGE_CHAT_ID||all.FEISHU_CHAT_ID;
 if(!all.FEISHU_APP_ID||!appSecret||!chatId)throw Object.assign(Error('FEISHU_APP_ID, FEISHU_APP_SECRET and FEISHU_CHAT_ID are required'),{code:'FEISHU_UNCONFIGURED'});
 const dry=all.FEISHU_BRIDGE_DRY_RUN==='1';
 const feishu=dry?dryFeishu(all.FEISHU_APP_ID,log):new Feishu({appId:all.FEISHU_APP_ID,appSecret,fetchImpl,log});
 const service=()=>{
  const tokenFile=(all.CRAWLER_SERVICE_TOKEN_FILE||'').replace('$HOME',home).replace(/^~(?=\/)/,home);
  try{return all.CRAWLER_SERVICE_URL&&tokenFile?{url:all.CRAWLER_SERVICE_URL,token:fs.readFileSync(tokenFile,'utf8').trim(),fetchImpl}:null;}catch{return null;}
 };
 const approvers=String(all.FEISHU_APPROVER_OPEN_ID||'').split(',').map(s=>s.trim()).filter(Boolean);
 if(!approvers.length)log('FEISHU_APPROVER_OPEN_ID is not set: nobody can decide from Feishu');
 const ask=all.FEISHU_BRIDGE_CLASSIFY==='0'?null:flowLib.localAsk({analysisRoot,fetchImpl});
 const contacts=flowLib.contactSaver({analysisRoot});
 return {bridge:new Bridge({runtime,feishu,service,chatId,approvers,log,stateName:dry?'state.dry-run.json':'state.json',ask,contacts}),dry};
}
// Dry run: cards are printed, nothing reaches Feishu (own state file).
function dryFeishu(appId,log){
 let n=0;const id=()=>'dry_'+(++n);
 return {appId,appSecret:null,
  sendCard:async(chat,card)=>{const m=id();log(`DRY send ${m}: ${card.header?.title?.content}`);return m;},
  replyCard:async(parent,card)=>{const m=id();log(`DRY reply ${m} under ${parent}: ${card.header?.title?.content}`);return m;},
  updateCard:async(msg,card)=>log(`DRY update ${msg}: ${card.header?.title?.content} / ${card.header?.subtitle?.content||''}`),
  replyText:async(msg,text)=>{log(`DRY text under ${msg}: ${text}`);return id();},
  uploadImage:async p=>{log('DRY image '+path.basename(p));return 'img_dry_'+path.basename(p);}};
}

module.exports={Bridge,fromEnv,readEnv,COMMAND};
