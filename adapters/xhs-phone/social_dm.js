'use strict';
// Part of XhsSocial: the inbox, its conversations, and one message to one creator.
const {label}=require('./navigation');
const {fail,rect,inside,area,clickable,textsIn,viewport,sameName,riskLabels,isEditor,isInbox,INBOX_HEADER_DESC,INBOX_END,INBOX_TAB,inboxTopNodes,NOT_FOLLOWED,profileControls,DAY,TZ,normalizeText}=require('./social_screen');

// The English wordings are guesses (no refused send seen on the Redmi yet).
const DM_REFUSED=/发送失败|消息发送失败|对方(?:已)?(?:关闭|设置了)(?:私信|消息)|无法(?:给对方)?发送|你已被对方|已将你拉黑|对方暂不接收|被对方拒收|Failed to send|Message (?:failed|not sent)|Couldn't send|Unable to send|blocked you|not accepting messages/i;

// ---- chats ------------------------------------------------------------------
const TIME_ZH=/^(?:刚刚|\d+分钟前|\d+小时前|\d{1,2}:\d{2}|昨天(?:\s*\d{1,2}:\d{2})?|前天(?:\s*\d{1,2}:\d{2})?|星期[一二三四五六日天](?:\s*\d{1,2}:\d{2})?|\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2})?|\d{4}-\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2})?|\d{4}年\d{1,2}月\d{1,2}日(?:\s*\d{1,2}:\d{2})?)$/;
// The Redmi's English build: "1:18 PM" and "Tue" seen (12-05); "2d ago" on its
// profile grid. Yesterday / Just now / N m|h ago are the same build's wording.
const CLOCK_EN='\\d{1,2}:\\d{2}\\s?[AP]M';
const WEEKDAYS_EN=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const TIME_EN=new RegExp(`^(?:Just now|\\d+\\s?(?:m|mins?|minutes?|h|hrs?|hours?|d|days?)\\s+ago|${CLOCK_EN}|(?:Yesterday|${WEEKDAYS_EN.join('|')})(?:\\s+${CLOCK_EN})?|\\d{1,2}-\\d{1,2}\\s+${CLOCK_EN}|\\d{4}-\\d{1,2}-\\d{1,2}\\s+${CLOCK_EN})$`,'i');
const TIME={test:s=>TIME_ZH.test(s)||TIME_EN.test(s)};
const CHAT_NOTICE=/^对方关注或回复你之前|^以下为新消息|^你们已互相关注|^你已关注对方|^打个招呼|^消息已发出，但被对方拒收|^内容由AI生成/;
// XHS shows phone-local (Asia/Shanghai) times; returns epoch ms or null.
function parseXhsTime(text,now=Date.now()){
 const t=String(text||'').trim();if(!t)return null;
 const local=now+TZ,today=Math.floor(local/DAY)*DAY-TZ;
 // "1:18 PM": 12 AM is midnight, 12 PM noon.
 const hm=(s,base)=>{const m=s.match(/(\d{1,2}):(\d{2})(?:\s?([AP])M)?/i);if(!m)return base;
  const h=m[3]?(+m[1])%12+(/p/i.test(m[3])?12:0):+m[1];return base+h*3600000+(+m[2])*60000;};
 const weekday=want=>today-(((new Date(local).getUTCDay()-want)+7)%7||7)*DAY;
 let m;
 if(t==='刚刚'||/^just now$/i.test(t))return now;
 if((m=t.match(/^(\d+)分钟前$/)))return now-m[1]*60000;
 if((m=t.match(/^(\d+)小时前$/)))return now-m[1]*3600000;
 if((m=t.match(/^(\d+)\s?(m|mins?|minutes?|h|hrs?|hours?|d|days?)\s+ago$/i)))return now-m[1]*({m:60000,h:3600000,d:DAY}[m[2][0].toLowerCase()]);
 if(/^\d{1,2}:\d{2}(?:\s?[AP]M)?$/i.test(t))return hm(t,today);
 if(t.startsWith('昨天')||/^yesterday\b/i.test(t))return hm(t,today-DAY);
 if(t.startsWith('前天'))return hm(t,today-2*DAY);
 if((m=t.match(/^星期([一二三四五六日天])/)))return hm(t,weekday('日一二三四五六'.indexOf(m[1]==='天'?'日':m[1])));
 if((m=t.match(new RegExp(`^(${WEEKDAYS_EN.join('|')})\\b`,'i'))))return hm(t,weekday(WEEKDAYS_EN.findIndex(d=>d.toLowerCase()===m[1].toLowerCase())));
 const date=(y,mo,d)=>Date.UTC(y,mo-1,d)-TZ;
 if((m=t.match(/^(\d{4})(?:-|年)(\d{1,2})(?:-|月)(\d{1,2})日?/)))return hm(t.slice(m[0].length),date(+m[1],+m[2],+m[3]));
 if((m=t.match(/^(\d{1,2})-(\d{1,2})/))){
  const year=new Date(local).getUTCFullYear();let at=hm(t.slice(m[0].length),date(year,+m[1],+m[2]));
  if(at>now+DAY)at=hm(t.slice(m[0].length),date(year-1,+m[1],+m[2]));
  return at;
 }
 return null;
}
// Conversation rows between the inbox's three header buttons and the
// "你可能感兴趣的人" / "Recommended for You" recommendations (or the tab bar).
function inboxThreads(nodes,now=Date.now()){
 const {width,height}=viewport(nodes);
 const header=Math.max(0,...nodes.filter(n=>INBOX_HEADER_DESC.test(n['content-desc']||'')).map(n=>rect(n)[3]),...inboxTopNodes(nodes).map(n=>rect(n)[3]));
 const stop=Math.min(height,...nodes.filter(n=>INBOX_END.includes(label(n))||['首页','Home'].includes(n['content-desc'])).map(n=>rect(n)[1]));
 const rows=nodes.filter(n=>clickable(n)&&rect(n)[1]>=header&&rect(n)[3]<=stop&&rect(n)[2]-rect(n)[0]>=width*.85&&rect(n)[3]-rect(n)[1]>=120&&rect(n)[3]-rect(n)[1]<=480);
 const seen=new Set(),threads=[];
 for(const row of rows.sort((a,b)=>area(rect(a))-area(rect(b)))){
  const r=rect(row),key=r.join(',');if([...seen].some(k=>inside(k.split(',').map(Number),r)||inside(r,k.split(',').map(Number))))continue;
  // A row may be two views of one box; the English build labels it with a
  // summary ("Event notifications，Unread，…，Tue") that is not a line of text.
  const box=nodes.filter(n=>rect(n)?.join(',')===key);
  const texts=textsIn(nodes,r).filter(t=>!box.includes(t)).sort((a,b)=>rect(a)[1]-rect(b)[1]||rect(a)[0]-rect(b)[0]);
  if(texts.some(t=>NOT_FOLLOWED.test(label(t))))continue;
  const time=texts.find(t=>TIME.test(label(t))&&rect(t)[0]>width*.6);
  const badge=texts.find(t=>/^\d{1,3}\+?$/.test(label(t))&&t!==time&&rect(t)[2]-rect(t)[0]<160&&rect(t)[0]>width*.75);
  const rest=texts.filter(t=>t!==time&&t!==badge);
  if(!rest.length)continue;
  const name=rest[0],lines=rest.slice(1).filter(t=>rect(t)[1]>=rect(name)[3]-10);
  seen.add(key);
  // The English build shows a dot, not a count: its row reads "…，Unread，…".
  const dot=box.some(n=>/(?:^|[，,])\s*(?:Unread|未读)\s*(?:[，,]|$)/i.test(n['content-desc']||''));
  threads.push({nickname:label(name),last_text:lines.map(label).join(' ').trim(),unread:badge?parseInt(label(badge),10):dot?1:0,
   ...(time?{at_text:label(time),at:parseXhsTime(label(time),now)}:{}),_row:row});
 }
 return threads.sort((a,b)=>rect(a._row)[1]-rect(b._row)[1]);
}
const chatInput=nodes=>{const {height}=viewport(nodes);return nodes.filter(n=>/EditText$/.test(n.class||'')&&n.center&&n.center[1]>height*.4).sort((a,b)=>b.center[1]-a.center[1])[0]||null;};
const isChat=(nodes,nickname)=>!!chatInput(nodes)&&!isEditor(nodes)&&nodes.some(n=>sameName(label(n),nickname)&&rect(n)[1]<400);
// The chat's text views between the title bar and the input box.
function chatTexts(nodes){
 const {width}=viewport(nodes),input=chatInput(nodes);
 const list=nodes.filter(n=>/RecyclerView$/.test(n.class||'')).sort((a,b)=>area(rect(b))-area(rect(a)))[0];
 const top=list?rect(list)[1]:400,bottom=Math.min(list?rect(list)[3]:Infinity,input?rect(input)[1]:Infinity);
 const texts=nodes.filter(n=>n.text&&/TextView$/.test(n.class||'')&&rect(n)[1]>=top&&rect(n)[3]<=bottom).sort((a,b)=>rect(a)[1]-rect(b)[1]);
 return {width,top,bottom,texts};
}
// A bubble sits beside its sender's avatar: on the right = ours, on the left =
// theirs. A long bubble fills the row and looks centered (Redmi 12-05: DM #36
// went out but read as a notice, so the send stayed unconfirmed). Without an
// avatar, left-aligned = theirs, right-aligned = ours, and centered texts are
// time separators or notices.
function chatMessages(nodes,now=Date.now()){
 const {width,top,bottom,texts}=chatTexts(nodes);
 const avatars=nodes.filter(n=>{const r=/ImageView$/.test(n.class||'')&&rect(n);if(!r)return false;const w=r[2]-r[0];
  return r[1]>=top&&r[3]<=bottom&&Math.abs(w-(r[3]-r[1]))<=8&&w>=width*.06&&w<=width*.14;}).map(rect);
 const side=r=>{const a=avatars.find(a=>Math.abs(a[1]-r[1])<=width*.06&&(a[0]>=r[2]||a[2]<=r[0]));return a?(a[0]>=r[2]?'out':'in'):null;};
 const messages=[];let at;
 for(const t of texts){
  const value=String(t.text).trim(),r=rect(t),left=r[0],right=width-r[2];
  if(!value||CHAT_NOTICE.test(value))continue;
  const dir=side(r);
  if(!dir&&Math.abs(left-right)<width*.08){if(TIME.test(value))at=parseXhsTime(value,now);continue;}
  messages.push({dir:dir||(right<left?'out':'in'),text:value,...(at!=null?{at}:{})});
 }
 return messages;
}
// Our exact message anywhere in the chat means it went out, whichever side it
// reads as: a retry must never send it twice.
const inChat=(nodes,wanted)=>chatTexts(nodes).texts.some(t=>normalizeText(t.text)===wanted);
function sendButton(nodes){
 const input=chatInput(nodes);if(!input)return null;
 const r=rect(input);
 // The English build (Redmi) labels it Send: DMs 84/85 found no 发送 (12-05).
 return nodes.find(n=>/^(?:发送|Send)$/i.test(label(n))&&clickable(n)&&n.center[1]>=r[1]&&n.center[1]<=r[3]&&n.center[0]>r[2])||null;
}

const withDm=Base=>class SocialDm extends Base {
 // toSend: a message will go out (reading a thread is fine with a muted creator).
 async openChat(nickname,{redId=null,followers=null,userId=null,toSend=false}={}){
  let nodes=await this.openProfile(nickname,{redId,followers,userId});
  if(toSend)this.targetRestricted(nodes);
  await this.pause(2000,7000);
  if(this.random()<.5){await this.scroll(nodes,1);await this.pause(1500,5000);nodes=await this.profileTop(nickname);}
  const {message}=profileControls(nodes);
  if(!message)fail('MESSAGE_CONTROL_UNAVAILABLE');
  await this.tap(message,900,2000);
  nodes=await this.waitFor(n=>isChat(n,nickname),'CHAT_UNCONFIRMED',{tries:6});
  this.trace.push('chat');
  return nodes;
 }
 async dm({nickname,message,dry_run=false,user_id,red_id,followers=null}){
  if(!this.textInput)fail('PHONE_TEXT_INPUT_UNSUPPORTED');
  // The same namesake check as a follow (12-04: DM #38 failed USER_AMBIGUOUS
  // although this user_id's 小红书号 was known): use follow identity + followers + user_id fallback.
  const ident=user_id?this.identify(user_id):null;
  const redId=red_id||ident?.redId||null;
  const knownFans=followers||ident?.followers||null;
  let nodes=await this.openChat(nickname,{redId,followers:knownFans,userId:user_id||null,toSend:true});
  const wanted=normalizeText(message);
  // A retry after an uncertain send must not send twice.
  if(inChat(nodes,wanted))return {state:'already'};
  await this.pause(1500,4500);
  nodes=await this.paste(message,chatInput);
  const typed=chatInput(nodes);
  if(!typed||normalizeText(typed.text)!==wanted){
   // Leave nothing half-typed behind.
   if(typed)await this.keysInto(chatInput,[123,...Array(Math.min(600,[...String(typed.text||'')].length+5)).fill(67)]);
   fail('DM_TEXT_MISMATCH');
  }
  await this.pause(1200,4000);
  nodes=await this.ui();const send=sendButton(nodes);
  if(!send){
   // Leave nothing half-typed behind: 84/85 left their text in the chat box.
   try{await this.keysInto(chatInput,[123,...Array(Math.min(600,[...String(chatInput(nodes)?.text||'')].length+5)).fill(67)]);}catch{}
   fail('DM_SEND_CONTROL_UNAVAILABLE');
  }
  if(dry_run){
   // Smoke runs stop here: clear the text and leave without sending.
   await this.keysInto(chatInput,[123,...Array(Math.min(600,[...String(chatInput(nodes)?.text||'')].length+5)).fill(67)]);
   nodes=await this.ui();
   if(normalizeText(chatInput(nodes)?.text)===wanted)fail('DM_DRY_RUN_CLEAR_FAILED');
   this.trace.push('dry_run_ready');await this.back();await this.back();
   return {state:'ready'};
  }
  const preTapLabels=riskLabels(nodes);
  await this.tap(send,1200,2600);
  this.trace.push('send_tap');
  for(let attempt=0;attempt<4;attempt++){
   nodes=await this.ui();this.actionRisk(nodes,preTapLabels);
   const refused=nodes.find(n=>DM_REFUSED.test(label(n)));
   if(refused)fail('DM_SEND_REFUSED','item',label(refused));
   const input=chatInput(nodes);
   if(inChat(nodes,wanted)&&normalizeText(input?.text)!==wanted){
    await this.pause(2000,6000);await this.back();
    return {state:'sent'};
   }
   await this.pause(700,1500);
  }
  fail('DM_SEND_UNCONFIRMED');
 }
 async openInbox(){
  const nodes=await this.returnHome();
  await this.pause(500,2000);
  // The bottom bar's tab ("消息", "Messages", "MessagesUnread"), never a profile's Message button.
  const {height}=viewport(nodes);
  const tab=nodes.find(n=>INBOX_TAB.test(n['content-desc']||'')&&clickable(n)&&rect(n)[1]>=height*.85);
  if(!tab)fail('INBOX_TAB_UNAVAILABLE');
  await this.tap(tab,900,2000);
  return this.waitFor(isInbox,'INBOX_UNCONFIRMED',{tries:5});
 }
 async inbox({max_scrolls}={}){
  let nodes=await this.openInbox();
  const now=this.now(),found=new Map();
  const scrolls=max_scrolls??Math.floor(this.random()*2);
  for(let i=0;;i++){
   for(const t of inboxThreads(nodes,now)){const {_row,...v}=t;const key=v.nickname+'\0'+(v.at_text||'');if(!found.has(key))found.set(key,v);}
   if(i>=scrolls||nodes.some(n=>INBOX_END.includes(label(n))))break;
   await this.scroll(nodes,1);await this.pause(900,2500);nodes=await this.ui();
  }
  await this.pause(1000,3000);
  return {threads:[...found.values()]};
 }
 async thread({nickname}){
  let nodes=await this.openInbox();
  const now=this.now();
  const row=inboxThreads(nodes,now).filter(t=>sameName(t.nickname,nickname));
  if(row.length>1)fail('THREAD_AMBIGUOUS','item',nickname);
  await this.pause(800,2500);
  if(row.length){
   await this.tap(row[0]._row,900,2000);
   nodes=await this.waitFor(n=>isChat(n,nickname),'CHAT_UNCONFIRMED',{tries:6});
  }else nodes=await this.openChat(nickname);
  await this.pause(2500,8000);
  nodes=await this.ui();
  const messages=chatMessages(nodes,this.now());
  await this.back();
  return {messages};
 }
};

module.exports={withDm,parseXhsTime,inboxThreads,isChat,chatMessages,inChat,sendButton};
