'use strict';
// Human activity on the XHS phone App: follow, DM, inbox/thread reading and
// note publishing. Everything is reached the way a person does it (home ->
// search -> user -> profile), never through a profile/note deep link. Screens
// are recognised from uiautomator dumps of XHS 9.56 on the GM1910
// (test/fixtures/xhs-phone-social). Every pause and gesture is drawn from a
// range; nothing here waits a fixed time.
const fs=require('node:fs'),path=require('node:path');
const {writeAndroidClipboard}=require('../../android/android_clipboard');
const {XhsNavigation,label}=require('./navigation');
const {knownIdentity}=require('./identity');
const {wakeScreen}=require('./screen');
const {XHS,fail,rect,viewport,DENIED,targetBanner,riskLabels,tabBar,isHome,clickable,isProfile,profileName,userRows,profileControls,followState,noteCards,onProfile,isNote,isInbox,isEditor,isPicker}=require('./social_screen');
const {withFollow}=require('./social_follow');
const {withDm,parseXhsTime,inboxThreads,isChat,chatMessages,inChat,sendButton}=require('./social_dm');
const {withPublish,pickerTiles,topicViews,topicRows,publishButton,editorFields,noteText,textDiff}=require('./social_publish');

const OWNER='local:phone-activity';
const ROUTES=['/follow','/dm','/inbox','/thread','/publish','/topics'];

// ---- validation -------------------------------------------------------------
const CONTACT=/微信|weixin|wechat|v信|vx|威信|加v|手机号|电话|qq|http|www\.|\.com|\.cn|@/i;
function validate(route,body){
 if(!ROUTES.includes(route))fail('ACTIVITY_UNSUPPORTED');
 if(!body||typeof body!=='object'||Array.isArray(body))fail('INVALID_ACTIVITY');
 const nick=()=>{if(typeof body.nickname!=='string'||!body.nickname.trim()||body.nickname.length>64)fail('NICKNAME_REQUIRED');};
 if(body.user_id!==undefined&&!/^[a-f0-9]{24}$/.test(body.user_id))fail('INVALID_USER_ID');
 if(route==='/topics'){
  if(!Array.isArray(body.seeds)||!body.seeds.length||body.seeds.length>12||body.seeds.some(t=>typeof t!=='string'||!/^[^#\s]{1,20}$/.test(t)))fail('INVALID_TOPIC_SEEDS');
  if(typeof body.image!=='string'||!body.image)fail('INVALID_ACTIVITY');
 }
 if(route==='/follow'){nick();if(body.read_notes!==undefined&&(!Number.isInteger(body.read_notes)||body.read_notes<0||body.read_notes>6))fail('INVALID_READ_NOTES');
  if(body.followers!==undefined&&body.followers!==null&&!(Number.isFinite(body.followers)&&body.followers>=0))fail('INVALID_ACTIVITY');}
 if(route==='/dm'){
  nick();
  if(body.red_id!==undefined&&!(typeof body.red_id==='string'&&/^[^\s]{1,40}$/.test(body.red_id)))fail('INVALID_ACTIVITY');
  if(typeof body.message!=='string'||!body.message.trim()||body.message.length>500)fail('INVALID_MESSAGE');
  // Our accounts never ask for or give contact details or links.
  if(CONTACT.test(body.message))fail('DM_CONTACT_FORBIDDEN');
  if(body.dry_run!==undefined&&typeof body.dry_run!=='boolean')fail('INVALID_ACTIVITY');
 }
 if(route==='/thread')nick();
 if(route==='/publish'){
  // Publishing is public and cannot be taken back: every call, dry run
  // included, must say so explicitly.
  if(body.confirm_publish!==true)fail('PUBLISH_CONFIRMATION_REQUIRED');
  if(typeof body.title!=='string'||!body.title.trim()||[...body.title].length>20)fail('INVALID_TITLE');
  if(typeof body.content!=='string'||!body.content.trim()||[...body.content].length>900)fail('INVALID_CONTENT');
  const tags=body.tags??[];
  if(!Array.isArray(tags)||tags.length>10||tags.some(t=>typeof t!=='string'||!/^[^\s#@]{1,20}$/u.test(t)))fail('INVALID_TAGS');
  const images=body.images;
  if(!Array.isArray(images)||!images.length||images.length>18)fail('INVALID_IMAGES');
  for(const file of images){
   if(typeof file!=='string'||!path.isAbsolute(file)||!/\.(?:jpe?g|png|webp)$/i.test(file))fail('INVALID_IMAGES',file);
   let stat;try{stat=fs.statSync(file);}catch{fail('IMAGE_MISSING','item',path.basename(file));}
   if(!stat.isFile()||stat.size<100||stat.size>30*1024*1024)fail('INVALID_IMAGES',path.basename(file));
  }
  if(body.dry_run!==undefined&&typeof body.dry_run!=='boolean')fail('INVALID_ACTIVITY');
 }
 if(route==='/inbox'&&body.max_scrolls!==undefined&&(!Number.isInteger(body.max_scrolls)||body.max_scrolls<0||body.max_scrolls>5))fail('INVALID_ACTIVITY');
}

// The hand on the phone: every look, tap, key, scroll and paste goes through here.
class SocialBase {
 constructor(adb,{guard=()=>{},random=Math.random,signal,sleep,writeClipboard=writeAndroidClipboard,clipboardPort,searchInput='clipboard',textInput=searchInput==='clipboard',nav,now=Date.now,identify=()=>null}={}){
  this.identify=identify;this.adb=adb;this.guard=guard;this.random=random;this.signal=signal;this.writeClipboard=writeClipboard;this.now=now;
  this.clipboardPort=clipboardPort??adb.clipboardPort;this.searchInput=searchInput;
  // Chinese text (DM, post, topics) goes through the clipboard helper; a phone
  // can have it even when its searches use the XHS search link.
  this.textInput=textInput;
  this.nav=nav||new XhsNavigation(adb,{guard:async()=>guard(),writeClipboard,clipboardPort:this.clipboardPort,random,searchInput});
  this.sleep=sleep||(ms=>new Promise((resolve,reject)=>{
   const done=()=>{clearTimeout(timer);reject(signal.reason||Object.assign(Error('STOP_REQUESTED'),{code:'STOP_REQUESTED'}));};
   const timer=setTimeout(()=>{signal?.removeEventListener('abort',done);resolve();},ms);
   if(signal?.aborted)return done();signal?.addEventListener('abort',done,{once:true});
  }));
  this.trace=[];
 }
 between(min,max){return min+this.random()*(max-min);}
 async pause(min,max){this.guard();const ms=Math.round(this.between(min,max));await this.sleep(ms);this.guard();return ms;}
 async ui(){
  this.guard();const nodes=await this.nav.ui();
  if(nodes.some(n=>DENIED.test(label(n))))fail('XHS_ACCESS_RESTRICTED','platform');
  return nodes;
 }
 // Short feedback (toast/dialog) after one of our own actions: risk wording that
 // was not there before the tap (preTapLabels, from riskLabels) is about our account.
 actionRisk(nodes,preTapLabels){
  for(const [text,count] of riskLabels(nodes))if(count>(preTapLabels.get(text)||0)){
   this.adb.logIncident?.({kind:'platform_signal',labels:[text]});fail('XHS_ACCESS_RESTRICTED','platform',text);
  }
 }
 // The creator's own account is restricted: this item ends untapped, the phone is fine.
 targetRestricted(nodes){
  const banner=targetBanner(nodes);
  if(banner){this.adb.logIncident?.({kind:'target_restricted',labels:[banner]});fail('TARGET_ACCOUNT_RESTRICTED','item',banner);}
 }
 async tap(node,min=500,max=1400){this.guard();await this.adb.tap(node);await this.pause(min,max);}
 async key(...codes){this.guard();await this.adb.shell('input','keyevent',...codes.map(String));}
 async back(){await this.key(4);await this.pause(500,1300);}
 // Text keys go only into the expected EditText while it holds focus. Keys
 // that move focus or click (DPAD, TAB, ENTER) are never sent: a focused
 // button would take them (a DPAD walk once reached 发笔记 and published).
 async keysInto(find,codes,code='TEXT_FOCUS_LOST'){
  if(codes.some(k=>[19,20,21,22,23,61,66].includes(Number(k))))fail('UNSAFE_KEY');
  const nodes=await this.ui(),input=find(nodes);
  if(!input||!/EditText$/.test(input.class||'')||input.focused!=='true')fail(code);
  await this.key(...codes);
 }
 async launch(){this.guard();await this.adb.shell('monkey','-p',XHS,'-c','android.intent.category.LAUNCHER','1');await this.pause(700,1600);}
 async waitFor(predicate,code,{tries=5,min=500,max=1300}={}){
  let nodes;
  for(let attempt=0;attempt<tries;attempt++){nodes=await this.ui();if(predicate(nodes))return nodes;if(attempt<tries-1)await this.pause(min,max);}
  if(this.nav?.tryVisionDismiss&&['FOLLOW_UNCONFIRMED','PROFILE_UNCONFIRMED','SEARCH_RESULTS_UNOBSERVED','CHAT_UNCONFIRMED'].includes(code)){
   let cleared=null;
   try{cleared=await this.nav.tryVisionDismiss('UI_BLOCKED_BY_OVERLAY',nodes);}
   catch(err){if(err?.code==='VERIFICATION_REQUIRED')fail('VERIFICATION_REQUIRED','platform','PHONE_VISION_CAPTCHA');throw err;}
   if(cleared){
    nodes=await this.ui();
    if(predicate(nodes))return nodes;
   }
  }
  this.adb.logIncident?.({kind:'activity_ui_miss',code,labels:(nodes||[]).map(label).filter(Boolean).slice(0,30)});
  fail(code,'item',(nodes||[]).map(label).filter(Boolean).slice(0,12).join('|'));
 }
 // Varied thumb scroll; direction 1 reads further down.
 async scroll(nodes,direction=1){
  const {width,height}=viewport(nodes),x=width*this.between(.32,.68),low=height*this.between(.66,.82),high=height*this.between(.24,.40);
  const [y0,y1]=direction>0?[low,high]:[high,low];
  this.guard();await this.adb.shell('input','swipe',...[x,y0,x+this.between(-45,45),y1].map(Math.round),String(Math.round(this.between(260,650))));
  return this.pause(350,900);
 }
 async swipeAcross(node){
  const r=rect(node),row=(r[1]+r[3])/2+this.between(-60,60),w=r[2]-r[0];
  this.guard();await this.adb.shell('input','swipe',...[r[0]+w*this.between(.70,.85),row,r[0]+w*this.between(.15,.30),row+this.between(-25,25)].map(Math.round),String(Math.round(this.between(220,480))));
 }
 async returnHome(){
  // A playing video cannot be dumped (UI_DUMP_UNAVAILABLE): leave it with
  // Back, as a person would, and read the screen again (12-02 22:34, warm-up
  // left the Redmi on a video note right before the post).
  let nodes;
  try{nodes=await this.ui();}
  catch(error){if(error?.code!=='UI_DUMP_UNAVAILABLE')throw error;await this.back();nodes=await this.ui();}
  // At most two steps back (a person does not press Back again and again);
  // anything deeper is closed and reopened once.
  for(let depth=0;depth<2&&!isHome(nodes);depth++){
   const home=nodes.find(n=>label(n)==='首页'&&n['content-desc']==='首页'&&clickable(n));
   if(home&&tabBar(nodes))await this.tap(home,400,1000);else await this.back();
   nodes=await this.ui();
  }
  if(!isHome(nodes)){
   // A deep page stack: close and reopen XHS once, as a person would.
   this.guard();await this.adb.shell('am','force-stop',XHS);await this.pause(900,1800);await this.launch();
   nodes=await this.waitFor(isHome,'HOME_UNCONFIRMED',{tries:6,min:800,max:1600});
  }
  return nodes;
 }
 // Paste `text` through the phone clipboard into the input `find` returns.
 async paste(text,find,{toEnd=false}={}){
  this.guard();await this.writeClipboard(this.adb,text,{port:this.clipboardPort});
  await this.launch();
  // XHS can take a moment to redraw the page it left for the clipboard helper.
  const nodes=await this.waitFor(n=>!!find(n),'TEXT_INPUT_LOST',{tries:4,min:600,max:1400});const input=find(nodes);
  // Appending keeps the cursor where the last paste left it. Never move it
  // with DPAD keys: they walk focus out of the field onto buttons (发笔记),
  // where a later key press clicks them (this published two test notes).
  if(toEnd){if(input.focused!=='true')fail('TEXT_CURSOR_UNCONFIRMED');}
  else await this.tap(input,300,800);
  await this.keysInto(find,[279]);await this.pause(400,1000);
  return this.ui();
 }
}

class XhsSocial extends withPublish(withDm(withFollow(SocialBase))) {
 async run(route,body){
  validate(route,body);
  await wakeScreen(this.adb);
  if(route==='/topics')return this.topics(body);
  if(route==='/follow')return this.follow(body);
  if(route==='/dm')return this.dm(body);
  if(route==='/inbox')return this.inbox(body);
  if(route==='/thread')return this.thread(body);
  return this.publish(body);
 }
}

// ---- errors and lease -------------------------------------------------------
const PLATFORM=/^(?:ACCOUNT_REQUIRED|LOGIN_OR_VERIFICATION_REQUIRED|LOGIN_REQUIRED|VERIFICATION_REQUIRED|XHS_ACCESS_RESTRICTED|XHS_ACCOUNT_RESTRICTED|APP_VERSION_MISMATCH)$/;
const DEVICE=new Set(['DEVICE_UNAVAILABLE','DEVICE_REQUIRED','ADB_MISSING','INPUT_PERMISSION_REQUIRED','CLIPBOARD_REQUIRED','CLIPBOARD_PORT_BUSY','DEVICE_IDENTITY_MISMATCH','LEASE_LOST','DEVICE_CONTROL_LOST','UI_BLOCKED_BY_OVERLAY','APP_WARNING_DISMISS_FAILED','APP_WARNING_CANCEL_UNAVAILABLE']);
function normalize(error){
 const code=/^[A-Z][A-Z0-9_]+$/.test(error?.code||'')?error.code:'ACTIVITY_FAILED';
 const scope=PLATFORM.test(code)?'platform':error?.scope&&['platform','device','item'].includes(error.scope)?error.scope:DEVICE.has(code)?'device':'item';
 const e=Object.assign(Error(code),{code,scope});
 const detail=error?.detail||(error?.pause&&error.message!==code?error.message:null);
 if(typeof detail==='string')e.detail=detail.slice(0,300);
 return e;
}
// One activity under a lease: the caller's (as WebActivity holds one) or an
// external lease taken and released here.
async function runPhoneActivity({store,gateway,deviceId,transportFactory,searchInput='clipboard',textInput=searchInput==='clipboard',socialFactory},route,body,{guard=()=>{},signal,lease:given,random=Math.random,sleep}={}){
 try{validate(route,body);}catch(error){throw normalize(error);}
 let lease=given,heartbeat;const internal=new AbortController();
 if(!lease){
  try{lease=store.externalLease(deviceId,OWNER);}catch(error){throw Object.assign(Error('DEVICE_BUSY'),{code:'DEVICE_BUSY',scope:'item',detail:String(error.code||'')});}
  heartbeat=setInterval(()=>{try{store.heartbeat(lease);}catch(error){internal.abort(error);}},Math.max(10,Math.floor(store.leaseMs/3)));heartbeat.unref?.();
 }
 const merged=signal?AbortSignal.any([signal,internal.signal]):internal.signal;
 const context={signal:merged,random,guard:()=>{
  if(merged.aborted)throw typeof merged.reason?.code==='string'?merged.reason:Object.assign(Error('STOP_REQUESTED'),{code:'STOP_REQUESTED',scope:'item'});
  guard();store.assertLease(lease,{externalOnly:true});
 }};
 try{
  const adb=transportFactory({gateway,store,claim:{device_id:deviceId,lease},context});
  const social=(socialFactory||((a,o)=>new XhsSocial(a,o)))(adb,{guard:context.guard,random,signal:merged,sleep,searchInput,textInput,clipboardPort:adb.clipboardPort,identify:userId=>knownIdentity(store,userId)});
  const data=await social.run(route,body);
  context.guard();
  return data;
 }catch(error){throw normalize(error);}
 finally{
  // A caller lease stays the caller's, but no phone command may outlive this call.
  if(!heartbeat)try{await gateway.drain?.(lease);}catch{}
  if(heartbeat){
   clearInterval(heartbeat);
   try{await gateway.retire(lease);store.releaseExternal(lease);gateway.forgetReleased(lease);}
   catch{try{store.quarantine(deviceId,'ACTIVITY_CLEANUP_FAILED');}catch{}}
  }
 }
}
module.exports={XhsSocial,runPhoneActivity,validate,normalize,ROUTES,OWNER,
 parsers:{textDiff,noteText,publishButton,topicRows,topicViews,onProfile,profileName,userRows,profileControls,followState,noteCards,inboxThreads,chatMessages,inChat,sendButton,pickerTiles,editorFields,parseXhsTime,isProfile,isNote,isInbox,isChat,isEditor,isPicker,isHome}};
