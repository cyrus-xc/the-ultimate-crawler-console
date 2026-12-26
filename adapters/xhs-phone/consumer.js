'use strict';
const fs=require('node:fs'),path=require('node:path');
const {AndroidAdb,nodesFromXml}=require('../../android/android_adb');
const {UiLocator}=require('../../android/ui_locator');
const {PhoneRuntime}=require('./runtime');
const {XhsNavigation,SORT_LABELS}=require('./navigation');
const {ObserverHost}=require('./capture');
const {resolvePhoneObserverMode,validateObserverMode}=require('./observer_mode');
const {envelope,first,alteredNoteIds}=require('./projection');
const {digest}=require('../../service/contract');
const {isAccountRestrictedLabel,hasAuthOrRiskNode,isAuthCode,VERIFICATION_TEXT,LOGIN_TEXT,stopsPhonePlatform}=require('../../service/auth_risk');
const {redactLog}=require('../../service/redact');
const VERSION='xhs_ui_response_v1';
// A pause this long between profile reads starts a new session: new habits.
const SESSION_GAP_MS=20*60000;
const NATIVE={'search.posts':'search','profile.get':'user_info','profile.posts':'user_posted','post.detail':'image_detail','post.comments':'comments','place.posts':'topic_feed'};
const failure=(code,scope='device')=>Object.assign(Error(code),{code,scope});
const SORTS={'':'general','综合':'general','最新':'time_descending','最多点赞':'popularity_descending','最多评论':'comment_descending','最多收藏':'collect_descending'};
function observedCursor(result){const data=result.response?.data||{},query=Object.fromEntries((result.request?.query||[]).map(q=>[q.name,q.value]));return {cursor:first(data,'cursor','start')||(Array.isArray(data.notes)?data.notes.at(-1)?.cursor:null)||null,page:query.page||null,page_context:data.page_context||null,search_id:data.search_id||null,request:query};}
function combinedEnvelope(result,operation,target){
 const captures=[...(result.replayed_pages||[]),result,...(result.related_pages||[])],values=captures.map(r=>envelope(r,operation,target)),value=values[0];
 if(values.length>1){
  const feeds=[],comments=[],seenFeeds=new Set(),seenComments=new Set();let observations={};
  for(const v of values){for(const f of v.data.raw.feeds||[])if(!seenFeeds.has(f.id)){feeds.push(f);seenFeeds.add(f.id);}for(const c of v.data.raw.comments?.list||[])if(!seenComments.has(c.id)){comments.push(c);seenComments.add(c.id);}observations={...(v.data.native_list_observations||{}),...observations};}
  if(values.some(v=>Array.isArray(v.data.raw.feeds)))value.data.raw.feeds=feeds;
  if(values.some(v=>v.data.raw.comments))value.data.raw.comments={list:comments};
  value.data.native_evidence=values.flatMap(v=>v.data.native_evidence||[]);
  if(operation==='post.comments')value.data.non_comment_count=values.reduce((total,v)=>total+(v.data.non_comment_count||0),0);
  if(Object.keys(observations).length)value.data.native_list_observations=observations;
  value.data.end_observed=values.at(-1).data.end_observed;value.data.stop_reason=values.at(-1).data.stop_reason;
 }
 value.data.native_responses=captures.map(r=>({operation:r.operation,response:r.response,request:r.request,observed_at:new Date(r.captured_at_ms).toISOString()}));
 if(result.related_errors?.length)value.data.capture_errors=result.related_errors;
 return {value,captures};
}
function epoch(v){if(typeof v==='number')return v<1e12?v*1000:v;if(typeof v==='string'&&/^\d+$/.test(v))return epoch(Number(v));const n=Date.parse(v);return Number.isFinite(n)?n:null;}
function makeTransport({gateway,store,claim,context,cleanup=false,drainOnStop=false}){
 const device=store.devices().find(d=>d.id===claim.device_id);if(!device?.serial)throw failure('DEVICE_REQUIRED');
 const execute=async(_,argv)=>{
  const args=argv[0]==='-s'?argv.slice(2):argv;
  if(argv[0]==='-s'&&argv[1]!==device.serial)throw failure('DEVICE_IDENTITY_MISMATCH');
  const release=args[0]==='reverse'&&args[1]==='--remove';
  if(!cleanup&&!release)context.guard();
  // These commands are constructed by PhoneRuntime, never from request params.
  const restartApp=args.length===4&&args[0]==='shell'&&args[1]==="'am'"&&args[2]==="'force-stop'"&&args[3]==="'com.xingin.xhs'";
  const trusted=restartApp||cleanup||release||['forward','push'].includes(args[0])||args[0]==='shell'&&['su',"'su'",'pidof',"'pidof'"].includes(args[1])||args[0]==='shell'&&args[1]==="'cat'"&&/^'\/proc\/\d+\/cmdline'$/.test(args[2]||'');
  // Warm-up yields at command boundaries. The active bounded ADB call drains
  // under its lease, while the next call still checks the aborted context.
  const signal=drainOnStop?undefined:context.signal;
  return trusted?gateway.executeTrusted(claim.lease,{args,serial:device.serial},{signal:cleanup||release?undefined:signal,cleanup:cleanup||release}):gateway.execute(claim.lease,{args,serial:device.serial},{signal});
 };
 const adb=new AndroidAdb(device.serial,{execute,signal:cleanup?undefined:context.signal});
 // Humanized touch/waits and incident evidence only for XHS phone work.
 adb.humanize=context.random||Math.random;
 adb.logIncident=event=>{
  gateway.inputLog?.(device.id,event);
  // Dismissed notices, platform signals and crashes are events too, for the watcher and the fixer.
  if(['dialog_dismissed','platform_signal','control_miss','crash_tail'].includes(event.kind))try{store.event(null,'device.incident',{device_id:device.id,...event});}catch{}
 };
 // The end of the phone's own log, without its secrets. Read only, and given up after 3 s.
 adb.crashTail=async()=>redactLog((await gateway.executeTrusted(claim.lease,{args:['logcat','-d','-t','80'],serial:device.serial},{cleanup:true,timeoutMs:3000})).stdout).trim().slice(-4000);
 // Discovery and forward listing are host reads, but still bound to this lease.
 adb.devices=async()=>{store.assertLease(claim.lease);return [{serial:device.serial,state:device.health==='disconnected'?'offline':'device'}];};
 adb.command=async(args,options)=>{
  if(args[0]==='forward'&&args[1]==='--list'){
   // adb accepts an explicit -s with forward --list; filter other serials.
   const result=await execute('', ['-s',device.serial,...args]);return result.stdout.split('\n').filter(line=>line.startsWith(device.serial+' ')).join('\n');
  }
  // The Android transport's legacy retry must not hide a fence failure or
  // retry an input after uncertain execution. Gateway already owns lifecycle.
  // A UI dump is no input: while a video plays uiautomator can fail to find an
  // idle moment, so a failed dump is tried again briefly (3 tries, 1-2 s apart).
  const dump=args[0]==='shell'&&args[1]==="'uiautomator'"&&args[2]==="'dump'";
  let result;
  for(let attempt=1;;attempt++){
   try{result=await execute('', ['-s',device.serial,...args]);break;}
   catch(error){
    if(!dump||error.code!=='ADB_COMMAND_FAILED'||attempt>=3)throw error;
    adb.logIncident({kind:'ui_dump_retry',attempt});
    await adb.wait(1000+Math.round(1000*(context.random||Math.random)()));
   }
  }
  const output=String(result.stdout||'');
  if(args[0]==='shell'&&args[1]==="'cat'"&&args[2]==="'/sdcard/handygadgets-ui.xml'"){
   const texts=nodesFromXml(output).map(n=>n.text||n['content-desc']||'');
   if(texts.some(isAccountRestrictedLabel))throw failure('XHS_ACCOUNT_RESTRICTED','platform');
   if(texts.some(t=>VERIFICATION_TEXT.test(t)))throw failure('VERIFICATION_REQUIRED','platform');
   if(texts.some(t=>LOGIN_TEXT.test(t)))throw failure('LOGIN_REQUIRED','platform');
  }
  return output;
 };
 adb.clipboardPort=device.clipboard_port;return adb;
}
// A later page is scrolled to at reading pace: good pages took 36-54 s on 12-06
// and 12-07, and the 45 s window (55 s with its grace) cut off the slower ones as
// pages that never loaded. nextPage's own limits (12 scrolls, or two that move
// nothing) end a page that does not come; the window only has to outlast them.
const LATER_PAGE_SECONDS=150;
// The observer did not attach: perform_action never came, so no input was made and
// no response could be missed. A pause of 2-4 s, one ordinary App restart, then once
// more. A pid the restarted App no longer has is named by capture_cli, not
// CAPTURE_FAILED (OPPO 12-08 11:19 and 12-14 09:38); another package under that pid
// is no such case.
const ATTACH_RETRY_MS=2000;
// After a failure the link to one creator is not sent again within this time. OPPO sent it three
// times in a burst (nothing observed, a cold restart 14 s later, the next batch), and XHS then
// answered with altered note ids (XHS_NOTE_IDS_ALTERED).
const RELINK_MS=30000;
// The App or our observer went away under the read: only the phone's own log says why.
const CRASHED=new Set(['OBSERVER_DETACHED','APP_MAIN_PROCESS_MISMATCH','CAPTURE_FAILED']);
const APP_ONLY=new Set(['ProcessNotFound','ProcessNotFoundError','ProcessNotRespondingError','PidMismatch']);
const STUCK_ESCAPE_OPS=new Set(['post.detail','profile.posts','post.comments']);
async function readUiBounded(adb,timeoutMs){
 let timer;
 try{
  return await Promise.race([
   Promise.resolve().then(()=>adb.ui()),
   new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('UI_TIMEOUT')),Math.max(100,timeoutMs));timer.unref?.();}),
  ]);
 }finally{clearTimeout(timer);}
}
// Post-failure safe Back escape: prevents phones from staying frozen on a dead white spinner
// (e.g. NoteDetailActivity with ["关注"] after 461/300011 or blank capture). Strictly enforces
// Red-Line #1: never presses Back on auth/captcha/restricted screens, bounded to max 2 presses (<4s).
async function escapeStuckDetailScreen(adb,operation,{initialNodes=null,waitMs=600,uiTimeoutMs=3000,budgetMs=3800}={}){
 if(!adb||typeof adb.ui!=='function')return {escaped:false,presses:0,reason:'ui_unavailable'};
 const started=Date.now(),leftMs=()=>budgetMs-(Date.now()-started);
 const labelsOf=nodes=>nodes.map(n=>String(n?.text||n?.['content-desc']||'').trim()).filter(Boolean);
 const isAuthBlocked=(nodes,labels)=>hasAuthOrRiskNode(nodes)||labels.some(isAccountRestrictedLabel);
 const pressBack=async()=>{if(typeof adb.back==='function')return adb.back();if(typeof adb.shell==='function')return adb.shell('input','keyevent','4');};
 const pause=ms=>new Promise(r=>{const t=setTimeout(r,Math.max(0,ms));t.unref?.();});
 try{
  const nodes=Array.isArray(initialNodes)?initialNodes:await readUiBounded(adb,Math.min(uiTimeoutMs,leftMs()));
  if(!Array.isArray(nodes)||!nodes.length)return {escaped:false,presses:0,reason:'ui_empty'};
  const pkgs=[...new Set(nodes.map(n=>n?.package).filter(p=>p&&p!=='com.android.systemui'))];
  if(pkgs.length>0&&!pkgs.includes('com.xingin.xhs'))return {escaped:false,presses:0,reason:'not_xhs_foreground'};
  const labels=labelsOf(nodes);
  if(isAuthBlocked(nodes,labels))return {escaped:false,presses:0,refused:'RED_LINE_AUTH_SCREEN'};
  const isHomeFeed=labels.length>=3&&labels.some(l=>/^(?:首页|Home)$/i.test(l))&&labels.some(l=>/^(?:我|Me|消息|发现|购物)$/i.test(l));
  const isDetailOrComments=operation==='post.detail'||operation==='post.comments';
  if(isHomeFeed||!(labels.length<3||isDetailOrComments))return {escaped:false,presses:0,reason:'screen_healthy'};
  let presses=0,labelsAfter=labels;
  for(let attempt=1;attempt<=2;attempt++){
   if(leftMs()<=150)break;
   await pressBack();
   presses++;
   const settle=Math.min(waitMs,Math.max(0,leftMs()-250));
   if(settle>0)await pause(settle);
   if(leftMs()<=150)break;
   const nextNodes=await readUiBounded(adb,Math.min(uiTimeoutMs,leftMs()));
   if(!Array.isArray(nextNodes)||!nextNodes.length)break;
   labelsAfter=labelsOf(nextNodes);
   if(isAuthBlocked(nextNodes,labelsAfter))return {escaped:false,presses,refused:'RED_LINE_AUTH_SCREEN',labels_after:labelsAfter.slice(0,10)};
   if(labelsAfter.length>=3)break;
  }
  adb.logIncident?.({kind:'stuck_screen_escape',operation,presses,labels_before:labels.slice(0,10),labels_after:labelsAfter.slice(0,10)});
  return {escaped:presses>0,presses,labels_before:labels.slice(0,10),labels_after:labelsAfter.slice(0,10)};
 }catch(err){
  if(isAuthCode(err?.code)||err?.code==='ACCOUNT_REQUIRED')return {escaped:false,presses:0,refused:'RED_LINE_AUTH_SCREEN'};
  return {escaped:false,presses:0,reason:err?.code||'escape_failed'};
 }
}
const attachFailed=error=>error.diagnostics?.stage==='attachment'&&
 (['CAPTURE_FAILED','CAPTURE_OBSERVER_TIMEOUT'].includes(error.code)||error.code==='APP_MAIN_PROCESS_MISMATCH'&&['ProcessNotFound','PidMismatch'].includes(error.diagnostics.exception_type));
class PhoneConsumer {
 constructor({store,gateway,deviceId,serial=null,observerMode=undefined,env=process.env,python,contractPath,binary,sha256,selectorRoot,verifiedOperations=[],runtimeFactory,navFactory,capture,observerFactory,transportFactory=makeTransport,timeoutSeconds=45,searchInput='clipboard',clipboardBrowser=null,stateFile=null,random=Math.random,now=()=>Date.now(),onProfileVisit=null}={}){
  if(!store||!gateway||!deviceId)throw failure('INVALID_PHONE_CONSUMER_CONFIG');
  const resolvedSerial=serial||(typeof deviceId==='string'&&deviceId.startsWith('android:')?deviceId.slice(8):null);
  this.observerMode=observerMode!==undefined?validateObserverMode(observerMode):resolvePhoneObserverMode(resolvedSerial,env);
  this.observer_mode=this.observerMode;
  this.random=random;this.now=now;this.onProfileVisit=onProfileVisit;this.readSession=null;
  this.lastOpenedProfile=null; // {uid,at}: the creator this phone was last sent to
  this.store=store;this.gateway=gateway;this.deviceId=deviceId;this.python=python;this.contractPath=contractPath;this.contract=JSON.parse(fs.readFileSync(contractPath,'utf8'));
  this.binary=binary;this.sha256=sha256;this.selectorRoot=selectorRoot;
  // Production keeps one observer attached per App pid across units; the
  // forward and frida-server it uses persist in runtimeState until a fault.
  // The state file keeps that ownership across service restarts, so a server
  // and forward this service created are never orphaned as "borrowed".
  this.stateFile=stateFile;this.runtimeState={forward:null,ownedServer:null,...this.loadState()};
  this.observer=capture?null:(observerFactory||(()=>new ObserverHost({python,contractPath,observerMode:this.observerMode})))();
  this.capture=capture||(options=>this.observer.capture(options));this.transportFactory=clipboardBrowser?(...a)=>Object.assign(transportFactory(...a),{clipboardBrowser}):transportFactory;this.timeoutSeconds=timeoutSeconds;this.verifiedOperations=new Set(verifiedOperations);
  this.runtimeFactory=runtimeFactory||((adb,cleanup)=>new PhoneRuntime(adb,{binary,sha256,observerMode:this.observerMode,contract:this.contract,cleanupAdb:cleanup,state:this.runtimeState}));
  this.navFactory=navFactory||((adb,guard)=>new XhsNavigation(adb,{guard,clipboardPort:adb.clipboardPort,searchInput,random:this.random,locator:new UiLocator({serial:adb.serial,appVersion:this.contract.version,root:selectorRoot})}));
  this.version=VERSION;this.searchInput=searchInput;this.textInput=searchInput==='clipboard'||!!clipboardBrowser;
 }
 // Profile reads look like a person's visits. Habits are drawn per session
 // (a pause of 20+ minutes starts a new one), choices per profile.
 profileSession(){
  const now=this.now(),r=this.random;
  if(!this.readSession||now-this.readSession.lastAt>SESSION_GAP_MS)
   this.readSession={searchShare:this.deviceId==='android:c7dee0b3'?(.6+.3*r()):(.3+.4*r()),noteChance:.1+.3*r(),longChance:.08+.1*r(),skew:1+.8*r(),lastAt:now};
  this.readSession.lastAt=now;return this.readSession;
 }
 // Seconds to look at one profile: mostly 8-20 s, sometimes 40-90 s (mean
 // about 20 s). The search path already spent seconds on the way in.
 drawDwellMs(session,searchMs=0){
  const r=this.random;
  const ms=r()<session.longChance?40000+50000*r():8000+12000*Math.pow(r(),session.skew);
  return Math.max(5000,ms-searchMs);
 }
 // A phone kept off search.posts (exclude_ops, its own or its probation's) must
 // not search its way to a profile either. store.pacer is set by service/main.js.
 searchExcluded(){
  const pacer=this.store.pacer;
  return !!pacer&&(pacer.deviceExcludes(this.deviceId,'search.posts')||!!pacer.probation(this.deviceId)?.exclude_ops?.includes('search.posts'));
 }
 openedRecently(uid){const last=this.lastOpenedProfile;return last?.uid===uid&&this.now()-last.at<RELINK_MS;}
 // Nickname and 小红书号 from this user_id's own last profile read, or null.
 knownIdentity(userId){return require('./identity').knownIdentity(this.store,userId);}
 // Linger on the profile just read: 1-3 scrolls of its grid and sometimes one
 // note, until the drawn dwell is reached. Time already spent there counts.
 async lingerOnProfile(nav,adb,context,visit){
  const r=this.random,s=visit.session,dwellMs=this.drawDwellMs(s,visit.searchMs);
  const noteMs=r()<s.noteChance?5000+20000*r():0,scrolls=1+Math.floor(r()*3),noteAfter=Math.floor(r()*scrolls);
  const end=visit.openedAt+dwellMs;
  const wait=async ms=>{for(let left=Math.max(0,Math.round(ms));left>0;){context.guard();const step=Math.min(left,4000);await adb.wait(step);left-=step;}context.guard();};
  const stats={path:visit.path,search_ms:visit.searchMs,dwell_ms:dwellMs,scrolls:0,note_ms:0,fallback:visit.fallback||null};
  if(end-this.now()>1500||noteMs){
   for(let i=0;i<scrolls;i++){
    await wait(Math.max(0,end-this.now())*(.15+.35*r())/(scrolls-i));
    await nav.browseGrid({guard:()=>context.guard()});stats.scrolls++;
    if(noteMs&&i===noteAfter&&await nav.openGridNote()){await wait(noteMs);stats.note_ms=Math.round(noteMs);await nav.leaveNote();}
   }
   await wait(end-this.now());
  }
  stats.on_profile_ms=this.now()-visit.openedAt;
  try{this.onProfileVisit?.(stats);}catch{}
 }
 // Pure-crawl fleet: non-crawl social activities are disabled.
 async activity(){
  throw failure('ACTIVITY_DISABLED','item');
 }
 async execute(context){
  const {claim}=context,{operation,params,limits}=claim.payload;
  if(!this.verifiedOperations.has(operation)||!NATIVE[operation])throw failure('PHONE_CAPABILITY_NOT_VERIFIED','item');
  if(params.filters&&Object.keys(params.filters).length)throw failure('PHONE_FILTER_UNSUPPORTED','item');
  const sort=SORTS[params.sort]||params.sort||'general';
  if(operation==='search.posts'&&!SORT_LABELS[sort])throw failure('UNSUPPORTED_SORT','item');
  if(operation==='place.posts'&&params.sort&&params.sort!=='trend')throw failure('PHONE_TOPIC_SORT_UNSUPPORTED','item');
  const adb=this.transportFactory({gateway:this.gateway,store:this.store,claim,context});
  const cleanup=this.transportFactory({gateway:this.gateway,store:this.store,claim,context,cleanup:true});
  const runtime=this.runtimeFactory(adb,cleanup),nav=this.navFactory(adb,()=>context.guard());
  let failureCaught,sessionRef=()=>null;
  try{
   let commentControlTapped=false;
   const restoreDiscoveryProfile=async()=>{
    await nav.back();
    try{await nav.assertDiscoveryProfile(context.discovery);}catch(error){
     if(error.code!=='PROFILE_RESTORE_UNCONFIRMED'||!commentControlTapped||!await nav.isNoteScreen())throw error;
     await nav.back();await nav.assertDiscoveryProfile(context.discovery);
    }
    context.discovery.openNoteId=null;context.discovery.initialComments=null;
   };
   const heldNote=!!context.discovery&&['post.detail','post.comments'].includes(operation);
   let session;try{session=await runtime.ensure({foregroundOnly:heldNote});}finally{this.saveState();}context.guard();sessionRef=()=>session;
   let attachmentRestarted=false;
   // A profile read reaches the profile by search or by link (drawn per
   // profile) and lingers there afterwards. Discovery walks have their own pace.
   const visit=['profile.get','profile.posts'].includes(operation)&&!context.discovery?{session:this.profileSession(),searchMs:0,openedAt:null,path:null}:null;
   if(visit)visit.bySearch=this.random()<visit.session.searchShare&&!this.searchExcluded();
   const uid=claim.target.user_id,opened=()=>{this.lastOpenedProfile={uid,at:this.now()};};
   // XHS answers a link to the profile it already shows from its cache, with no request to observe: leave it first.
   const linkProfile=async()=>{
    if(this.lastOpenedProfile?.uid===uid)await nav.leaveProfile?.();
    try{await nav.openProfile(uid);}finally{opened();}
   };
   const openProfile=async()=>{
    if(!visit)return linkProfile();
    if(visit.bySearch&&!visit.path){
     const started=this.now(),identity=this.knownIdentity(uid);
     const found=!!identity&&await nav.openProfileBySearch(uid,identity);
     visit.searchMs=this.now()-started;
     if(found){opened();visit.path='search';visit.openedAt=this.now();return;}
     visit.fallback=identity?'search_unmatched':'identity_unknown';
    }
    await linkProfile();visit.path=visit.path||'link';visit.openedAt=this.now();
   };
   // The next batch of a discovery walk: the phone still shows this profile where the last batch stopped.
   let held=operation==='profile.posts'&&!!context.discovery&&context.discovery.profileOpenedUid===uid;
   const capture=async(native,values,trigger,timeoutSeconds=this.timeoutSeconds)=>{
    const read=()=>this.capture({python:this.python,contractPath:this.contractPath,...session,operation:native,values,privateMedia:Boolean(context.discovery),trigger:control=>context.input(()=>trigger(control)),guard:context.guard,signal:context.signal,timeoutSeconds});
    try{return await read();}catch(error){
     if(heldNote||attachmentRestarted||!attachFailed(error))throw error;
     attachmentRestarted=true;context.guard();
     // Only a process the App no longer has, or one that did not answer, leaves
     // our server above suspicion. Otherwise this phone's own observer, server
     // and forward go first; adb and the other phones are never touched.
     if(!APP_ONLY.has(error.diagnostics.exception_type)){await this.observer?.close();await runtime.close();}
     await adb.wait(Math.round(ATTACH_RETRY_MS*(1+this.random())));context.guard();
     session=await runtime.restartApp();context.guard();
     if(held)throw failure('PHONE_PAGE_RESPONSE_UNOBSERVED'); // the walk's place went with the old process
     return read();
    }
   };
   // A profile that is open and stayed silent is pulled down once, under the observer. Null: that did not help either.
   let refreshed=false;
   const refreshProfile=async(native,values,confirmed=false)=>{
    if(refreshed||!nav.pullToRefresh)return null;
    refreshed=true;
    try{
     if(!confirmed)await context.input(()=>nav.assertProfile());
     return await capture(native,values,async control=>{await nav.pullToRefresh(control);await nav.waitForProfileFirstPage(control?.responseReady,control);});
    }catch(error){
     if(!['PROFILE_RESTORE_UNCONFIRMED','PHONE_FIRST_PAGE_UNOBSERVED','CAPTURE_TIMEOUT'].includes(error.code))throw error;
     return null;
    }
   };
   // Then a cold restart would only send the same link again. The failure stands and another device reads this creator.
   const relinkTooSoon=()=>refreshed&&this.openedRecently(uid);
   let lastCommentPage,lastCommentCheckpoint;
   const seen=new Set(context.resume.seen_ids||[]),detailSeen=new Set(claim.checkpoint?.detail_seen_ids||[]),skipDetails=new Set(params.native_request?.profile_skip_ids||[]),anchors=new Set(params.native_request?.profile_anchor_ids||[]);let pages=0,noGrowth=0,profileOpened=false,profileNeedsRestore=false,firstPageRestarted=false,initialProfilePage=null,lastCursor=null,noteFailures=claim.checkpoint?.note_failures_in_row||0;
   read:{
   if(operation==='profile.posts'&&params.native_request?.kind==='profile'){
    const infoValues={query:{user_id:uid}},readInfo=()=>capture('user_info',infoValues,()=>openProfile());
    let info;
    try{info=await readInfo();}catch(error){
     const diagnostics=error.diagnostics,events=diagnostics?.events;
     const silentObserver=Array.isArray(diagnostics?.observed_requests)&&diagnostics.observed_requests.length===0
      &&events&&Number(events.observer_ready)>0&&Object.entries(events).every(([key,count])=>
       ['observer_ready','cronet_observer_ready'].includes(key)&&Number.isFinite(count)&&count>0);
     // A cached profile can produce no request at all. Only this observed
     // condition and a read-only profile check allow the shared one-shot restart.
     if(error.code!=='CAPTURE_TIMEOUT'||firstPageRestarted||!silentObserver)throw error;
     await context.input(()=>nav.assertProfile());
     info=await refreshProfile('user_info',infoValues,true);
     if(!info){
      if(relinkTooSoon())throw error;
      firstPageRestarted=true;context.guard();session=await runtime.restartApp();context.guard();
      info=await readInfo();
     }
    }
    initialProfilePage=info.related?.user_posted||null;
    const value=envelope(info,'profile.get',claim.target);value.phase='result';
    context.commit({items:[{key:'profile.get:'+claim.target.user_id,value}],checkpoint:{binding:context.resume.binding,device_id:claim.device_id,adapter_version:VERSION,seen_ids:[...seen],detail_seen_ids:[...detailSeen],decision:{phase:'page'}}});
    const decision=await context.waitForDecision();if(decision==='stop'||decision?.action==='stop')break read;profileOpened=true;
   }
   // UI cannot inject saved opaque cursors. Each new attempt navigates to the
   // entry and replays, deduplicating already committed IDs on either device.
   if(operation==='post.detail'&&context.discovery)await nav.positionDiscoveryCard(context.discovery);
   const initialCommentPage=operation==='post.comments'&&context.discovery?.openNoteId===claim.target.post_id
    ?context.discovery.initialComments:null;
   if(held)try{await context.input(()=>nav.assertProfile());}catch(error){if(error.code!=='PROFILE_RESTORE_UNCONFIRMED')throw error;held=false;}
   if(held){lastCursor=context.discovery.lastCursor||null;for(const card of context.discovery.cards||[])seen.add(card.note_id);}
   for(let page=held?1:0;page<limits.max_pages;page++){
    context.guard();let trigger,values;
    if(operation==='search.posts'){
     values={query:{keyword:claim.target.keyword,sort,filters:'[]',...(page===0?{page:1}:lastCursor?.page?{page:Number(lastCursor.page)+1}:{})}};
     if(page===0){await nav.search(claim.target.keyword,{submit:false});trigger=async()=>{await nav.submitSearch();await nav.sort(sort);};}else trigger=control=>nav.nextPage(control?.responseReady,{guard:control?.guard});
    }else if(operation==='profile.get'){values={query:{user_id:claim.target.user_id}};trigger=()=>openProfile();}
    else if(operation==='profile.posts'){
     values={user_id:claim.target.user_id,...(page===0?{cursor:''}:lastCursor?.cursor?{cursor:lastCursor.cursor}:{})};
     trigger=page===0?async control=>{
      if(!profileOpened)await openProfile();
      await nav.waitForProfileFirstPage(control?.responseReady,control);
     }:async control=>{
      // Detail deep links may return to Home, not the previous profile. Restore
      // under this page's observer so replay/prefetch responses remain visible.
      const restoring=profileNeedsRestore;
      if(restoring){try{await nav.restoreProfile(uid);}finally{opened();}profileNeedsRestore=false;}
      await nav.nextPage(control?.responseReady,{maxSwipes:restoring?Math.min(12*(pages+1),120):12,guard:control?.guard});
     };
    }
    else if(operation==='post.detail'){values={note_id:claim.target.post_id,...(context.discovery?.readComments?{observe_initial_comments:true}:{})};trigger=context.discovery?control=>nav.openDiscoveryCard(context.discovery,control,true):()=>nav.openNote(claim.target.post_id);}
    else if(operation==='post.comments'){
     values={note_id:claim.target.post_id,...(page===0?{start:''}:lastCursor?.cursor?{start:lastCursor.cursor}:{})};
     if(page===0){trigger=async()=>{
      if(context.discovery){
       if(context.discovery.openNoteId!==claim.target.post_id)throw failure('DISCOVERY_NOTE_NOT_OPEN','item');
      }else{await nav.openNote(claim.target.post_id);await adb.wait(500);}
      commentControlTapped=await nav.comments();
     };}else trigger=async control=>{
      if(page===1&&initialCommentPage)commentControlTapped=await nav.comments();
      await nav.nextPage(control?.responseReady,{guard:control?.guard});
     };
    }else {values={page_id:claim.target.place_id};trigger=page===0?()=>nav.openPlace(claim.target.observed_url):control=>nav.nextPage(control?.responseReady,{guard:control?.guard});}
    let result;
    try{
     if(page===0&&operation==='profile.posts'&&initialProfilePage)result=initialProfilePage;
     else if(page===0&&initialCommentPage)result=initialCommentPage;
     else result=await capture(NATIVE[operation],values,trigger,page>0?Math.max(this.timeoutSeconds,LATER_PAGE_SECONDS):undefined);
     held=false;
    }
    catch(error){
     // The capture window closing on a later page is that page's response never
     // coming: paging with reading pauses ran past it (12-06 17:46: the Redmi's
     // food search took 46 s for each of pages 2 and 3, page 4 ran past 55 s,
     // failed CAPTURE_TIMEOUT and the phone sat out with no repair).
     if(page>0&&error?.code==='CAPTURE_TIMEOUT')error.code='PHONE_PAGE_RESPONSE_UNOBSERVED';
     // A later search page that never loads (end of results, or XHS giving no
     // more) is about this keyword, not the phone: earlier pages are kept and
     // the phone stays available. As a phone fault it stopped the Redmi 5 times
     // on 12-02 and used up the day's automatic fixes.
     if(operation==='search.posts'&&page>0&&error.code==='PHONE_PAGE_RESPONSE_UNOBSERVED')
      throw failure('SEARCH_NEXT_PAGE_UNAVAILABLE','item');
     if(operation==='post.comments'&&error.code==='PHONE_PAGE_RESPONSE_UNOBSERVED'&&lastCommentPage&&seen.size>0){
      const partial={...lastCommentPage,data:{...lastCommentPage.data,raw:{comments:{list:[]}},end_observed:false,comments_complete:false,comment_error:error.code,stop_reason:'phone_page_response_unobserved'}};
      context.commit({items:[{key:'post.comments:partial:'+claim.target.post_id,value:partial}],checkpoint:lastCommentCheckpoint});
      await context.waitForDecision();break;
     }
     if(operation==='post.comments'&&context.discovery&&['CAPTURE_TIMEOUT','PHONE_PAGE_RESPONSE_UNOBSERVED'].includes(error.code)){
      await restoreDiscoveryProfile();error.discoveryProfileRestored=true;throw error;
     }
     // A date probe scrolls the grid between two batches, and the next page may have loaded then, unobserved.
     // The walk starts over from a fresh visit, as every batch did before.
     if(held&&error.code==='PHONE_PAGE_RESPONSE_UNOBSERVED'&&!this.openedRecently(uid)){held=false;seen.clear();lastCursor=null;page=-1;continue;}
     // A warm profile may satisfy navigation from App cache without exposing a
     // first-page response. A pull down on the open profile asks for it again; else one
     // ordinary restart does. Never for login, verification, or later-page failures.
     if(operation!=='profile.posts'||page!==0||firstPageRestarted||error.code!=='PHONE_FIRST_PAGE_UNOBSERVED')throw error;
     result=await refreshProfile(NATIVE[operation],values);
     if(!result){
      if(relinkTooSoon())throw error;
      firstPageRestarted=true;context.guard();session=await runtime.restartApp();context.guard();
      profileOpened=false;initialProfilePage=null;
      result=await capture(NATIVE[operation],values,trigger);
     }
    }
    if(operation==='search.posts'&&page===0)nav.confirmSortResponse(result.effective_sort);
    if(operation==='post.detail'&&context.discovery){
     if(await nav.atDiscoveryProfile(context.discovery)){
      const error=failure('DISCOVERY_CARD_DID_NOT_OPEN','item');
      error.discoveryProfileRestored=true;
      throw error;
     }
     if(context.discovery.readComments){
      context.discovery.openNoteId=claim.target.post_id;
      context.discovery.initialComments=result.related?.comments??null;
     }
     else await restoreDiscoveryProfile();
    }
    const {value,captures}=combinedEnvelope(result,operation,claim.target);value.phase='result';lastCursor=observedCursor(captures.at(-1));
    if(operation==='profile.posts'&&context.discovery)Object.assign(context.discovery,{profileOpenedUid:uid,lastCursor});
    const records=value.data.raw.feeds||value.data.raw.comments?.list||[];
    // Before the commit: a list with altered ids is no result. Guard against upgrade popups / blank screens
    // falsely triggering XHS_NOTE_IDS_ALTERED (emit Class A UI_BLOCKED_BY_OVERLAY instead).
    const altered=alteredNoteIds(value.data.raw.feeds).length;
    if(altered){
     let overlayDetected=false;
     try{
      if(typeof adb.ui==='function'){
       const nodes=await Promise.race([adb.ui(),new Promise((_,rej)=>setTimeout(()=>rej(new Error('UI_TIMEOUT')),3000))]);
       if(Array.isArray(nodes)){
        const labels=nodes.map(n=>String(n?.text||n?.['content-desc']||'').trim()).filter(Boolean);
        if(labels.some(isAccountRestrictedLabel))throw failure('XHS_ACCOUNT_RESTRICTED','platform');
        if(hasAuthOrRiskNode(nodes))throw failure('LOGIN_OR_VERIFICATION_REQUIRED','platform');
        const upgradePopup=labels.some(l=>/立即更新|版本更新|发现新版本|暂不升级|以后再说|free upgrade|update now|new version/i.test(l));
        const blankScreen=nodes.length>0&&labels.length<3;
        if(upgradePopup||blankScreen)overlayDetected=true;
       }
      }
     }catch(uiErr){
      if(uiErr?.code&&isAuthCode(uiErr.code))throw uiErr;
      /* ignore non-auth ui check failures; treat as real altered note ids */
     }
     if(overlayDetected)throw failure('UI_BLOCKED_BY_OVERLAY','device');
     const error=failure('XHS_NOTE_IDS_ALTERED','platform');error.altered={altered,notes:records.length};throw error;
    }
    // Disconnected observations are preserved above, but cannot prove that
    // this sequential walk reached a date or anchor on its forward path.
    const progressRecords=[result,...(result.related_pages||[])].flatMap(r=>{const v=envelope(r,operation,claim.target);return v.data.raw.feeds||v.data.raw.comments?.list||[];});
    const progressCards=new Map(progressRecords.map(r=>[String(r.id),r.noteCard]));
    const ids=records.map(r=>String(r.id||'')).filter(Boolean),newIds=ids.filter(id=>!seen.has(id));ids.forEach(id=>seen.add(id));
    // Replay packets remain evidence/candidates, but only the matched page
    // and its contiguous successors consume the forward collection budget.
    pages+=1+(result.related_pages||[]).length;noGrowth=newIds.length?0:noGrowth+1;
    // Either way of giving the date ends the walk, and the page has to say so. A
    // walk with native_request.since stopped there but reported native_page_limit:
    // the Watch held all 7 creators the Redmi read on 12-07 18:05-18:12 for
    // incomplete and re-read them at every run.
    const since=params.published_after?Date.parse(params.published_after):epoch(params.native_request?.since);
    const beforeSince=since&&progressRecords.some(r=>r.noteCard?.interactInfo?.sticky===false&&epoch(r.noteCard.time)!==null&&epoch(r.noteCard.time)<since);
    const anchorReached=operation==='profile.posts'&&progressRecords.some(r=>anchors.has(String(r.id)));
    if(!value.data.end_observed){
     if(anchorReached)value.data.stop_reason='anchor_reached';
     else
     if(params.max_items&&seen.size>=params.max_items)value.data.stop_reason='target_loaded';
     else if(beforeSince)value.data.stop_reason='since_reached';
    }
    const checkpoint={binding:context.resume.binding,device_id:claim.device_id,adapter_version:VERSION,cursor:lastCursor,seen_ids:[...seen],detail_seen_ids:[...detailSeen],note_failures_in_row:noteFailures,pages_read:pages,ui_resume:'replay_deduplicate',decision:{phase:'page'}};
    if(operation==='post.comments'){lastCommentPage=value;lastCommentCheckpoint=checkpoint;}
    context.commit({items:[{key:operation+':'+digest(ids.length?ids:claim.target),value}],checkpoint});
    const decision=await context.waitForDecision();if(decision==='stop'||decision?.action==='stop')break;
    if(result.related_errors?.length)throw failure(result.related_errors[0],['LOGIN_OR_VERIFICATION_REQUIRED','XHS_ACCOUNT_RESTRICTED','LOGIN_REQUIRED'].includes(result.related_errors[0])?'platform':'device');
    // Native profile callbacks historically read each note before deciding.
    // The full loaded page was committed above; unread candidates cannot vanish.
    if(operation==='profile.posts'&&claim.payload.continuation?.mode==='manual'){
     for(const id of ids){
      if(progressCards.has(id)&&anchors.has(id))break read;
      const card=progressCards.get(id);
      if(since&&card?.interactInfo?.sticky===false&&epoch(card.time)!==null&&epoch(card.time)<since)break read;
      if(detailSeen.has(id)||skipDetails.has(id))continue;
      let detail;
      try{
       profileNeedsRestore=true;
       // Natural dwell on the profile grid before opening a note deep-link (avoids 3s profile->item deep-link burst).
       await adb.wait(Math.round(6000+this.random()*8000));
       const detailResult=await capture('image_detail',{note_id:id},()=>nav.openNote(id));
       detail=envelope(detailResult,'post.detail',{post_id:id});noteFailures=0;
      }catch(error){
       if(!['NATIVE_OPERATION_UNAVAILABLE','NATIVE_NOTE_IDENTITY_MISMATCH','NATIVE_DETAIL_IDENTITY_MISMATCH','NATIVE_DETAIL_BODY_UNOBSERVED'].includes(error.code))throw error;
       noteFailures++;detailSeen.add(id);
       const unread={phase:'result',success:true,provider:'native_phone',transport:'native_phone',observed_at:value.observed_at,data:{raw:{feeds:[]},unread_notes:[{note_id:id,reason:error.code}],observed_at:value.observed_at,end_observed:false,stop_reason:noteFailures>=3?'native_note_failures_in_row':'native_note_unread'}};
       context.commit({items:[{key:'unread:'+id,value:unread}],checkpoint:{...checkpoint,detail_seen_ids:[...detailSeen],note_failures_in_row:noteFailures,decision:{phase:'page'}}});
       const d=await context.waitForDecision();if(d==='stop'||d?.action==='stop'||noteFailures>=3)break read;
       continue;
      }detail.phase='profile_note';detail.note_id=id;detailSeen.add(id);
      const next={...checkpoint,detail_seen_ids:[...detailSeen],note_failures_in_row:noteFailures,decision:{phase:'profile_note',subject_id:id}};
      context.commit({items:[{key:'profile_note:'+id,value:detail}],checkpoint:next});
      const d=await context.waitForDecision();if(d==='stop'||d?.action==='stop')break read;

     }
    }
    if(['profile.get','post.detail'].includes(operation)||value.data.end_observed||anchorReached)break;
    if((params.max_items&&seen.size>=params.max_items)||pages>=limits.max_pages)break;
    // Keep the entire page. Only stop on an affirmatively dated non-pinned row.
    if(beforeSince)break;
    if(noGrowth>=2)throw failure('PHONE_PAGINATION_STALLED','device');
   }
   if(operation==='post.comments'&&context.discovery)await restoreDiscoveryProfile();
   }
   // Everything is committed; a person still looks a little longer. Not after
   // note links: those may have left the App away from the profile.
   if(visit?.openedAt&&!profileNeedsRestore)await this.lingerOnProfile(nav,adb,context,visit);
  }catch(error){failureCaught=error;if(stopsPhonePlatform(error.code))error.scope='platform';
   let capturedNodes=null,skipEscape=false;
   // What was on screen when the platform objected: the watcher explains it later.
   if(error.scope==='platform')try{
    const nodes=await readUiBounded(adb,8000);
    capturedNodes=nodes;
    const screen={ui_labels:nodes.map(n=>String(n.text||n['content-desc']||'').trim()).filter(Boolean).slice(0,30),ui_packages:[...new Set(nodes.map(n=>n.package).filter(Boolean))]};
    error.diagnostics={...(error.diagnostics||{}),...screen};
    const extraDiag={};
    if(Number.isInteger(error.diagnostics?.http_status))extraDiag.http_status=error.diagnostics.http_status;
    if(error.diagnostics?.biz_code!==undefined&&error.diagnostics?.biz_code!==null)extraDiag.biz_code=error.diagnostics.biz_code;
    adb.logIncident({kind:'platform_signal',code:error.code,...(error.altered||{}),...extraDiag,...screen});
   }catch(uiErr){if(isAuthCode(uiErr?.code)||uiErr?.code==='ACCOUNT_REQUIRED')skipEscape=true;}
   if(!skipEscape&&STUCK_ESCAPE_OPS.has(operation)&&!context.signal?.aborted)try{
    await escapeStuckDetailScreen(adb,error.discoveryProfileRestored?'profile.posts':operation,{initialNodes:capturedNodes});
   }catch{}
   if(CRASHED.has(error.code))try{
    const logcat_tail=await cleanup.crashTail();
    if(logcat_tail)adb.logIncident({kind:'crash_tail',code:error.code,logcat_tail});
   }catch{/* the phone itself may be gone */}
   throw error;}
  finally{
   try{
    await this.gateway.drain(claim.lease);
    // Keep the attached observer (and its forward/server) while the phone stays
    // in service. A device-scoped failure takes it out until a guarded repair,
    // which must prove the phone idle (no Frida, no forward): release all then.
    const leaves=!!failureCaught&&failureCaught.scope!=='item';
    const last=sessionRef(),keep=!!this.observer&&!!last&&!leaves&&this.observer.alive(last.endpoint,last.pid);
    if(!keep)await this.observer?.close();
    try{await runtime.close({keep});}finally{this.saveState();}
    await this.gateway.drain(claim.lease);
   }
   catch(error){this.store.quarantine(claim.device_id,'RUNTIME_CLEANUP_FAILED');if(failureCaught)failureCaught.cleanup_codes=error.cleanup_codes||[error.code];else throw error;}
  }
 }
 loadState(){
  if(!this.stateFile)return {};
  try{const s=JSON.parse(fs.readFileSync(this.stateFile,'utf8'));return {forward:Number.isInteger(s.forward)?s.forward:null,ownedServer:s.ownedServer&&/^\d+$/.test(s.ownedServer.pid)&&/^\d+$/.test(s.ownedServer.start)?s.ownedServer:null};}catch{return {};}
 }
 saveState(){
  if(!this.stateFile)return;
  const tmp=this.stateFile+'.tmp';fs.writeFileSync(tmp,JSON.stringify({forward:this.runtimeState.forward,ownedServer:this.runtimeState.ownedServer}),{mode:0o600});fs.renameSync(tmp,this.stateFile);
 }
 async close(){await this.observer?.close();}
 // What a failed cleanup left behind, for instance when USB went away in the middle of a read: our
 // observer here, our forward, and the server recorded as ours by pid and start time. The repair of an
 // isolated phone asks for this under its own lease, before it asks whether the phone is idle; the
 // server alone kept that answer at "no" until a person came (up to 35 hours, 11-10 and 11-12).
 async finishCleanup(lease){
  const adb=this.transportFactory({gateway:this.gateway,store:this.store,claim:{device_id:this.deviceId,lease},context:{guard:()=>{}},cleanup:true});
  await this.observer?.close();
  try{await this.runtimeFactory(adb,adb).close();}finally{this.saveState();}
 }
}
module.exports={PhoneConsumer,makeTransport,observedCursor,combinedEnvelope,escapeStuckDetailScreen,VERSION,NATIVE};
