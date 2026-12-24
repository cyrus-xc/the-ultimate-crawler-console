'use strict';
// OPPO sent the link to one creator three times in a burst: nothing observed, a cold restart 14 s later,
// then the next discovery batch. XHS answered with altered note ids (XHS_NOTE_IDS_ALTERED).
// Here the real navigation runs against a small XHS that behaves as seen: a link to the profile that is
// already on screen causes no request at all.
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {Store}=require('../service/store'),{LocalWorker}=require('../service/worker');
const {PhoneConsumer}=require('../adapters/xhs-phone/consumer');
const {XhsNavigation,isProfileUi}=require('../adapters/xhs-phone/navigation');
const {DiscoverySessions}=require('../service/discovery_sessions');

const hex=n=>n.toString(16).padStart(24,'0'),USER=hex(999),OTHER=hex(998);
const LINK=uid=>'xhsdiscover://user/'+uid;
const contractPath=path.resolve(__dirname,'../contracts/xhs-app-9.51.0.json');
const PAGE=10;
const failed=code=>Object.assign(Error(code),{code,scope:'device'});
const node=(text,y,extra={})=>({text,package:'com.xingin.xhs',center:[540,y],width:1080,height:80,...extra});

// One phone: what is on screen, how far its grid is scrolled, and every request the App makes.
function phone({total=60,refreshAnswers=true,deaf=()=>false}={}){
 const s={clock:1e9,screen:'home',uid:null,loaded:0,requests:[],links:[],keys:[],restarts:0,swipes:0};
 const request=cursor=>s.requests.push({uid:s.uid,cursor});
 const open=uid=>{s.links.push({uid,at:s.clock});if(s.screen==='profile'&&s.uid===uid)return;s.screen='profile';s.uid=uid;s.loaded=0;if(!deaf(s))request(0);};
 const adb={serial:'S',wait:async ms=>{s.clock+=ms;},tap:async()=>{},logIncident:()=>{},
  ui:async()=>s.screen==='profile'?[node('Notes',700),node('Followers',300),node('card '+s.loaded+' '+s.swipes,1500,{height:1700})]:[node('Explore',120),node('feed '+s.swipes,1500,{height:1700})],
  shell:async(...a)=>{
   if(a[0]==='am'&&a[1]==='start'){open(a[5].split('/').pop());return '';}
   if(a[0]==='input'&&a[1]==='keyevent'){s.keys.push(a[2]);if(a[2]==='4'&&s.screen==='profile')s.screen='home';return '';}
   if(a[0]==='input'&&a[1]==='swipe'){
    s.swipes++;if(s.screen!=='profile')return '';
    // A pull down at the top asks for page one again; a scroll at the end of what is loaded asks for the next.
    if(Number(a[5])>Number(a[3])){if(refreshAnswers){s.loaded=0;request(0);}}
    else if(s.loaded&&s.loaded<total)request(s.loaded);
   }
   return '';
  }};
 // The observer: only a request made while a capture runs counts, and only the page that was asked for.
 const capture=async({operation,values,trigger})=>{
  const from=s.requests.length,wanted=values.cursor===undefined?null:Number(values.cursor||0);
  const hit=()=>s.requests.slice(from).find(r=>r.uid===USER&&(operation==='user_info'?r.cursor===0:wanted===null||r.cursor===wanted));
  await trigger({responseReady:()=>!!hit(),guard:()=>{}});
  const seen=hit();
  if(!seen){s.clock+=45000;throw Object.assign(failed('CAPTURE_TIMEOUT'),{diagnostics:{events:{observer_ready:1,cronet_observer_ready:1},observed_requests:[]}});}
  const ids=Array.from({length:Math.min(PAGE,total-seen.cursor)},(_,i)=>seen.cursor+i+1);s.loaded=seen.cursor+ids.length;
  const posted={captured_at_ms:1000,status:200,operation:'user_posted',request:{query:[{name:'cursor',value:String(seen.cursor||'')}]},
   response:{data:{cursor:String(s.loaded),has_more:s.loaded<total,notes:ids.map(n=>({id:hex(n),title:'post '+n,time:1800000000-n*86400,is_top:n<=3,user:{userid:USER}}))}}};
  return operation==='user_info'?{captured_at_ms:1000,status:200,operation,request:{query:[]},response:{data:{userid:USER}},related:{user_posted:posted}}:posted;
 };
 const runtime={ensure:async()=>({pid:1+s.restarts,endpoint:'127.0.0.1:4000'}),close:async()=>{},
  restartApp:async()=>{s.restarts++;s.clock+=10000;s.screen='home';s.uid=null;return {pid:1+s.restarts,endpoint:'127.0.0.1:4000'};}};
 return {s,adb,capture,runtime};
}
function consumer(store,p,{gateway={drain:async()=>{}},id='android:S'}={}){
 return new PhoneConsumer({store,gateway,deviceId:id,contractPath,verifiedOperations:['profile.posts'],random:()=>.5,now:()=>p.s.clock,
  transportFactory:()=>p.adb,runtimeFactory:()=>p.runtime,navFactory:(adb,guard)=>new XhsNavigation(adb,{guard,random:()=>.5,visionDismiss:null}),capture:p.capture});
}
const linksTo=(p,uid=USER)=>p.s.links.filter(l=>l.uid===uid);
// The rule itself: two links to one creator are at least 30 s apart.
const burst=p=>linksTo(p).some((l,i,all)=>i>0&&l.at-all[i-1].at<30000);

function queue(t,p){
 const store=new Store();store.register({id:'android:S',kind:'android',serial:'S',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 const c=consumer(store,p),worker=new LocalWorker(store,new Map([['android:S',c]]),{heartbeatMs:5});
 t.after(async()=>{await worker.close();store.close();});let n=0;
 const read=async(uid=USER,params={max_items:5})=>{
  const r=store.submit({schema_version:'crawler.request.v1',idempotency_key:'k'+n++,platform:'xiaohongshu',operation:'profile.posts',targets:[{user_id:uid}],params,limits:{max_pages:3}});
  worker.dispatch();await Promise.all(worker.active.values());return store.request(r.id);
 };
 return {store,c,read};
}

test('two reads of one creator in a row: the open profile is left first, so each link opens it anew',async t=>{
 const p=phone(),f=queue(t,p);
 assert.equal((await f.read()).state,'succeeded');
 assert.deepEqual(f.c.lastOpenedProfile.uid,USER);assert.equal(p.s.screen,'profile');
 const before=p.s.keys.length;
 assert.equal((await f.read()).state,'succeeded');
 assert.equal(linksTo(p).length,2,'one link for each fresh visit');
 assert.deepEqual(p.s.keys.slice(before),['4'],'one Back off the profile, then its link');
 assert.equal(p.s.restarts,0);
});

test('a link to another creator needs no Back',async t=>{
 const p=phone(),f=queue(t,p);
 f.c.lastOpenedProfile={uid:OTHER,at:p.s.clock};p.s.screen='profile';p.s.uid=OTHER;
 f.c.capture=async o=>{await o.trigger({responseReady:()=>true,guard:()=>{}});return {captured_at_ms:1,status:200,operation:o.operation,request:{query:[]},response:{data:{notes:[{id:hex(1),user:{userid:USER}}],has_more:false}}};};
 assert.equal((await f.read()).state,'succeeded');
 assert.deepEqual(p.s.keys,[]);assert.equal(linksTo(p).length,1);
});

test('a first page that stayed silent on an open profile is pulled down once, without a restart or a second link',async t=>{
 // The App shows the profile from its cache at the first link; only a pull down makes it ask.
 const p=phone({deaf:s=>s.links.length===1}),f=queue(t,p);
 assert.equal((await f.read()).state,'succeeded');
 assert.equal(linksTo(p).length,1);assert.equal(p.s.restarts,0);
 assert.equal(p.s.requests.filter(r=>r.cursor===0).length,1,'page one was asked for by the pull down alone');
});

test('when the pull down brings nothing either, the link is not sent again within 30 s: another device reads the creator',async t=>{
 const p=phone({deaf:()=>true,refreshAnswers:false}),f=queue(t,p),r=await f.read();
 assert.notEqual(r.state,'succeeded');
 assert.equal(r.units[0].error.code,'PHONE_FIRST_PAGE_UNOBSERVED');
 assert.equal(linksTo(p).length,1,'never a second link in the same burst');
 assert.equal(p.s.restarts,0,'and no cold restart that would only lead to one');
 assert.equal(f.store.devices()[0].health,'ready','the phone goes on with other creators');
});

test('once 30 s have passed the one ordinary restart and its link still run',async t=>{
 // The header read stays silent for the whole 45 s window, and so does the pull down after it.
 const p=phone({deaf:s=>s.restarts===0,refreshAnswers:false}),f=queue(t,p);
 assert.equal((await f.read(USER,{max_items:5,native_request:{kind:'profile'}})).state,'succeeded');
 assert.equal(p.s.restarts,1);assert.equal(linksTo(p).length,2);assert.equal(burst(p),false);
});

test('a login wall is never pulled down, restarted or linked again',async t=>{
 const p=phone(),f=queue(t,p);
 f.c.capture=async o=>{await o.trigger({responseReady:()=>true,guard:()=>{}});throw Object.assign(Error('x'),{code:'LOGIN_REQUIRED'});};
 await f.read();
 assert.equal(linksTo(p).length,1);assert.equal(p.s.swipes,0);assert.equal(p.s.restarts,0);
});

test('isProfileUi, leaveProfile and pullToRefresh: one Back only from a profile, one swipe down',async()=>{
 const p=phone(),nav=new XhsNavigation(p.adb,{guard:()=>{},random:()=>.5});
 assert.equal(isProfileUi(await p.adb.ui()),false);
 assert.equal(await nav.leaveProfile(),false);assert.deepEqual(p.s.keys,[]);
 await nav.openProfile(USER);assert.equal(isProfileUi(await p.adb.ui()),true);
 const swipes=[],shell=p.adb.shell;p.adb.shell=async(...a)=>{if(a[1]==='swipe')swipes.push(a.slice(2).map(Number));return shell(...a);};
 await nav.pullToRefresh();
 assert.equal(swipes.length,1);assert.ok(swipes[0][3]>swipes[0][1],'the finger moves down');
 assert.equal(await nav.leaveProfile(),true);assert.deepEqual(p.s.keys,['4']);
});

// ---- discovery: several batches of one walk -------------------------------------------------
function discovery(t,p,{gateway}={}){
 const store=new Store();store.register({id:'android:S',kind:'android',serial:'S',capabilities:['profile.posts','post.detail'].map(operation=>({platform:'xiaohongshu',operation}))});
 const sent=[],gate=gateway===undefined?{drain:async()=>{},forgetReleased:()=>{},execute:async(lease,command)=>{store.assertLease(lease);sent.push(command);p.s.keys.push(command.args[3]);p.s.screen='home';return {stdout:''};}}:gateway;
 const c=consumer(store,p,{gateway:gate||{drain:async()=>{}}});
 const sessions=new DiscoverySessions({store,gateway:gate,adapters:new Map([['android:S',c]]),now:()=>p.s.clock});
 t.after(async()=>{await sessions.close();store.close();});
 return {store,sessions,c,sent};
}
const walk={schema_version:'crawler.discovery.v1',platform:'xiaohongshu',user_id:USER,mode:'count',count:20,exclude_pinned:true};

test('the second batch of a discovery walk reads on from the open profile with no further link',async t=>{
 const p=phone(),f=discovery(t,p),r=await f.sessions.open(walk);
 // 20 cards loaded, 3 of them pinned: a second batch is needed for the 20 that count.
 assert.equal(r.cards.length>=20,true);assert.equal(r.coverage.target_met,true);
 assert.equal(linksTo(p).length,1,'one link for the whole walk');
 assert.equal(p.s.restarts,0);
 assert.deepEqual(p.s.requests.map(q=>q.cursor),[0,10,20,30].slice(0,p.s.requests.length),'every page is asked for once, in order');
 assert.equal(new Set(r.cards.map(c=>c.note_id)).size,r.cards.length);
 await f.sessions.complete(r.session_id,{selected_ids:[]});
});

test('a page that loaded between two batches is read again from a fresh visit, never by a second link on the open profile',async t=>{
 const p=phone(),f=discovery(t,p),execute=f.c.execute.bind(f.c);let batch=0;
 f.c.execute=async ctx=>{if(++batch===2){p.s.clock+=31000;p.s.loaded+=PAGE;}return execute(ctx);}; // a date probe scrolled on, unobserved
 const r=await f.sessions.open(walk);
 assert.equal(r.coverage.target_met,true);
 assert.equal(linksTo(p).length,2);assert.equal(burst(p),false);assert.equal(p.s.restarts,0);
 assert.deepEqual(p.s.keys.filter(k=>k==='4'),['4'],'the profile was left before its link');
 await f.sessions.complete(r.session_id,{selected_ids:[]});
});

test('a finished or cancelled session leaves the profile with one Back under its own lease',async t=>{
 for(const end of ['complete','cancel']){
  const p=phone(),f=discovery(t,p),r=await f.sessions.open({...walk,count:5});
  assert.deepEqual(f.sent,[]);
  if(end==='complete')await f.sessions.complete(r.session_id,{selected_ids:[]});else await f.sessions.cancel(r.session_id);
  assert.deepEqual(f.sent,[{serial:'S',args:['shell','input','keyevent','4']}],end);
  assert.equal(f.store.devices()[0].owner,null);assert.equal(p.s.screen,'home');
  // The next session of the same creator opens the page anew, without another Back.
  const again=await f.sessions.open({...walk,count:5});assert.equal(p.s.keys.length,1);
  await f.sessions.complete(again.session_id,{selected_ids:[]});
 }
});

test('no Back after a failure, on a quarantined phone, or when the gateway cannot',async t=>{
 // A failed read may have left a warning on screen: it stays there for a person.
 let p=phone({deaf:()=>true,refreshAnswers:false}),f=discovery(t,p);
 await assert.rejects(f.sessions.open(walk),{code:'PHONE_FIRST_PAGE_UNOBSERVED'});
 assert.deepEqual(f.sent,[]);assert.equal(f.store.devices()[0].owner,null);assert.equal(linksTo(p).length,1);
 p=phone();f=discovery(t,p);let r=await f.sessions.open({...walk,count:5});
 f.store.db.prepare('UPDATE devices SET quarantined=1').run();
 await f.sessions.cancel(r.session_id).catch(()=>{});assert.deepEqual(f.sent,[]);
 p=phone();f=discovery(t,p,{gateway:{drain:async()=>{},forgetReleased:()=>{},execute:async()=>{throw failed('ADB_COMMAND_FAILED');}}});
 r=await f.sessions.open({...walk,count:5});
 assert.equal((await f.sessions.complete(r.session_id,{selected_ids:[]})).released,true,'the release does not depend on it');
 assert.equal(f.store.devices()[0].quarantined,0);
});
