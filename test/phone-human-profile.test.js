'use strict';
// Human-like phone profile reads: how a profile is reached (search vs link)
// and how long it is looked at (dwell, grid scrolls, an occasional note).
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {Store}=require('../service/store'),{LocalWorker}=require('../service/worker');
const {PhoneConsumer}=require('../adapters/xhs-phone/consumer');
const {XhsNavigation,searchUserRows,gridNotes,label}=require('../adapters/xhs-phone/navigation');
const {nodesFromXml,DevicePause}=require('../android/android_adb');

const id=n=>String(n).padStart(24,'a');
const NICK='一条司康',RED='5567975693';
const screen=name=>nodesFromXml(fs.readFileSync(path.join(__dirname,'fixtures','xhs-phone-social',name+'.xml'),'utf8'));
const scripted=(...values)=>{const q=[...values];return ()=>q.length?q.shift():.5;};
const mulberry=seed=>()=>{seed|=0;seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};

// ---- navigation on real GM1910 screens --------------------------------------------------
// Every command the fake phone receives must pass the real device gateway:
// a refused one stops the phone in production (ADB_COMMAND_UNSUPPORTED).
const {validateCommand}=require('../service/device_gateway');
const allowed=args=>validateCommand(['shell',...args.map(String)],{clipboard_port:38617});
function phone({profile=screen('profile')}={}){
 const screens={search_all:screen('search_all'),search_users:screen('search_users'),profile,note:screen('note')};
 const s={at:'home',taps:[],shells:[]};
 const adb={serial:'S',wait:async()=>{},ui:async()=>screens[s.at]||[],
  shell:async(...args)=>{allowed(args);const cmd=args.join(' ');s.shells.push(cmd);
   if(cmd.includes('xhsdiscover://search/result'))s.at='search_all';
   if(cmd==='input keyevent 4')s.at=s.at==='note'?'profile':s.at;
   return '';},
  tap:async node=>{allowed(['input','tap',...node.center]);s.taps.push({label:label(node),center:node.center,node});
   if(s.at==='search_all'&&label(node)==='用户')s.at='search_users';
   else if(s.at==='search_users'&&label(node)===NICK)s.at='profile';
   else if(s.at==='profile'&&/^笔记,/.test(node['content-desc']||''))s.at='note';}};
 const nav=new XhsNavigation(adb,{guard:()=>{},searchInput:'deeplink',random:()=>.5});
 return {s,adb,nav};
}
test('search rows pair an exact nickname with the 小红书号 under it, never the query box',()=>{
 const rows=searchUserRows(screen('search_users'),NICK);
 assert.equal(rows.length,1);assert.equal(rows[0].redId,RED);assert.ok(rows[0].node.center[1]>480);
 assert.deepEqual(searchUserRows(screen('search_users'),'一条'),[]);
});
test('the search path taps only the 用户 tab and the row whose 小红书号 matches',async()=>{
 const p=phone();
 assert.equal(await p.nav.openProfileBySearch(id(2),{nickname:NICK,redId:RED}),true);
 assert.deepEqual(p.s.taps.map(t=>t.label),['用户',NICK]);
 assert.ok(p.s.shells.some(c=>c.includes('xhsdiscover://search/result?keyword=')),'searched, never the user link');
 assert.ok(!p.s.shells.some(c=>c.includes('xhsdiscover://user/')));
 assert.equal(p.s.at,'profile');
});
test('a different 小红书号, a missing nickname or no 用户 tab leaves every user row untapped',async()=>{
 let p=phone();
 assert.equal(await p.nav.openProfileBySearch(id(2),{nickname:NICK,redId:'999'}),false);
 assert.deepEqual(p.s.taps.map(t=>t.label),['用户']);
 p=phone();
 assert.equal(await p.nav.openProfileBySearch(id(2),{nickname:'',redId:RED}),false);
 assert.equal(p.s.shells.length+p.s.taps.length,0,'nothing done without a nickname');
});
test('a profile showing another 小红书号 after the tap is a mismatch, not a read',async()=>{
 const other=screen('profile').map(n=>n.text===('小红书号：'+RED)?{...n,text:'小红书号：1'}:n);
 const p=phone({profile:other});
 await assert.rejects(p.nav.openProfileBySearch(id(2),{nickname:NICK,redId:RED}),{code:'PROFILE_SEARCH_MISMATCH'});
});
test('a grid note is opened by its cover (never the like corner) and closed back to the profile',async()=>{
 const p=phone();p.s.at='profile';
 const cards=gridNotes(screen('profile'));assert.ok(cards.length>=1);
 assert.ok(cards.every(c=>!/^视频/.test(c['content-desc'])));
 assert.equal(await p.nav.openGridNote(),true);
 const tap=p.s.taps.at(-1),card=tap.node,top=card.center[1]-card.height/2;
 assert.ok(tap.center[1]>top&&tap.center[1]<top+card.height*.6,'upper part of the cover');
 assert.equal(p.s.at,'note');
 await p.nav.leaveNote();assert.equal(p.s.at,'profile');
});

test('a grid note tap lands on whole pixels even when the card has an odd height',async()=>{
 // Redmi 12-01 10:21: an odd-height card put the tap on y=N.5 and the gateway stopped the phone.
 const odd=screen('profile').map(n=>/^笔记,/.test(n['content-desc']||'')?{...n,height:n.height|1,width:n.width|1}:n);
 for(let seed=1;seed<=40;seed++){
  const p=phone({profile:odd});p.s.at='profile';p.nav.random=mulberry(seed);
  assert.equal(await p.nav.openGridNote(),true);
  assert.ok(p.s.taps.at(-1).center.every(Number.isInteger),JSON.stringify(p.s.taps.at(-1).center));
 }
});

// ---- consumer: choices, dwell and safety ------------------------------------------------
function fixture(t,{operation='profile.get',random=scripted(),params={},continuation,stopFirst=false}={}){
 const store=new Store();store.register({id:'p',kind:'android',serial:'S',capabilities:[{platform:'xiaohongshu',operation}]});
 let clock=1e6;const events=[],visits=[];
 const nav={openProfile:async()=>events.push('link'),openProfileBySearch:async()=>{events.push('search');clock+=6000;return true;},
  waitForProfileFirstPage:async()=>{},nextPage:async()=>events.push('page'),browseGrid:async()=>{events.push('grid');clock+=1500;},
  openGridNote:async()=>{events.push('note');return true;},leaveNote:async()=>events.push('leave'),back:async()=>{}};
 const consumer=new PhoneConsumer({store,gateway:{drain:async()=>events.push('drain')},deviceId:'p',contractPath:path.resolve(__dirname,'../contracts/xhs-app-9.51.0.json'),
  verifiedOperations:[operation],random,now:()=>clock,onProfileVisit:v=>visits.push(v),
  transportFactory:()=>({wait:async ms=>{clock+=ms;}}),runtimeFactory:()=>({ensure:async()=>({pid:1,endpoint:'e'}),close:async()=>{}}),navFactory:()=>nav,
  capture:async o=>{await o.trigger();events.push('captured');return {captured_at_ms:1000,status:200,operation:o.operation,request:{query:[]},response:{data:{userid:id(2),notes:[],has_more:false}}};}});
 consumer.knownIdentity=()=>({nickname:NICK,redId:RED});
 const worker=new LocalWorker(store,new Map([['p',consumer]]),{heartbeatMs:5});t.after(async()=>{await worker.close();store.close();});
 const request=store.submit({schema_version:'crawler.request.v1',idempotency_key:'k',platform:'xiaohongshu',operation,targets:[{user_id:id(2)}],params,limits:{max_pages:1},...(continuation?{continuation}:{})});
 const run=async()=>{worker.dispatch();for(let n=0;n<200&&worker.active.size;n++){for(const d of store.request(request.id).decisions.filter(d=>d.action===null))store.decide(request.id,d.id,d.phase==='page'&&stopFirst?'stop':'continue');await new Promise(r=>setTimeout(r,5));}await Promise.all(worker.active.values());};
 return {store,consumer,nav,events,visits,request,run,advance:ms=>{clock+=ms;}};
}
test('a profile read lingers after its capture: 1-3 grid scrolls until the drawn dwell',async t=>{
 const f=fixture(t);await f.run();
 assert.equal(f.store.request(f.request.id).state,'succeeded');
 // session .5 each: search share .5 (draw .5 -> link), skew 1.4; dwell 8000+12000*.5^1.4
 assert.deepEqual(f.events,['link','captured','grid','grid','drain','drain']);
 const v=f.visits[0],dwell=8000+12000*Math.pow(.5,1.4);
 assert.equal(v.path,'link');assert.equal(v.scrolls,2);assert.equal(v.note_ms,0);
 assert.ok(Math.abs(v.on_profile_ms-dwell)<=3,String(v.on_profile_ms));
});
test('the search path is chosen by the session share and pays for itself out of the dwell',async t=>{
 const f=fixture(t,{random:scripted(.5,.5,.5,.5,.1)});await f.run();
 assert.deepEqual(f.events.slice(0,2),['search','captured'],'no profile link when the search found the user');
 const v=f.visits[0];assert.equal(v.path,'search');assert.equal(v.search_ms,6000);
 assert.ok(Math.abs(v.dwell_ms-(8000+12000*Math.pow(.5,1.4)-6000))<=1);
});
// exclude_ops:["search.posts"] kept the queue's searches off a phone while its
// profile reads still searched their way in (30-90% of them).
test('a phone excluded from search.posts always opens profiles by link',async t=>{
 for(const [name,pacer] of [['device',{deviceExcludes:(id,op)=>id==='p'&&op==='search.posts',probation:()=>null}],
  ['probation',{deviceExcludes:()=>false,probation:()=>({exclude_ops:['search.posts']})}]]){
  const f=fixture(t,{random:scripted(.5,.5,.5,.5,.1)});f.store.pacer=pacer;await f.run();
  assert.equal(f.store.request(f.request.id).state,'succeeded');
  assert.equal(f.events.includes('search'),false,name);assert.equal(f.events[0],'link');assert.equal(f.visits[0].path,'link');
 }
 const open=fixture(t,{random:scripted(.5,.5,.5,.5,.1)});open.store.pacer={deviceExcludes:()=>false,probation:()=>null};await open.run();
 assert.equal(open.events[0],'search','a phone that may search still does');
});
test('an unmatched search or an unknown nickname falls back to the profile link',async t=>{
 let f=fixture(t,{random:scripted(.5,.5,.5,.5,.1)});f.nav.openProfileBySearch=async()=>{f.events.push('search');return false;};await f.run();
 assert.deepEqual(f.events.slice(0,3),['search','link','captured']);assert.equal(f.visits[0].fallback,'search_unmatched');
 f=fixture(t,{random:scripted(.5,.5,.5,.5,.1)});f.consumer.knownIdentity=()=>null;await f.run();
 assert.deepEqual(f.events.slice(0,2),['link','captured']);assert.equal(f.visits[0].fallback,'identity_unknown');
});
test('a session sometimes opens one grid note, looks 5-25 s and goes back',async t=>{
 // session .5s (note chance .25); not search; dwell .5,.5; note hit .1 -> 15 s; 2 scrolls; after the 2nd
 const f=fixture(t,{random:scripted(.5,.5,.5,.5,.9,.5,.5,.1,.5,.5,.5)});await f.run();
 assert.deepEqual(f.events.filter(e=>['grid','note','leave'].includes(e)),['grid','grid','note','leave']);
 assert.equal(f.visits[0].note_ms,15000);assert.ok(f.visits[0].on_profile_ms>=15000);
});
test('a business stop still finishes the visit, and profile pages are never mixed with the dwell',async t=>{
 const f=fixture(t,{operation:'profile.posts',params:{native_request:{kind:'profile'}},continuation:{mode:'manual'},stopFirst:true});await f.run();
 assert.equal(f.store.request(f.request.id).state,'succeeded');
 const captured=f.events.lastIndexOf('captured'),grid=f.events.indexOf('grid');
 assert.ok(grid>captured,'scrolls only after the last capture');assert.equal(f.events.includes('page'),false);
});
test('no dwell after note links that may have left the App away from the profile',async t=>{
 const f=fixture(t,{operation:'profile.posts',continuation:{mode:'manual'}});
 f.nav.openNote=async()=>f.events.push('note-link');
 f.consumer.capture=async o=>{await o.trigger();f.events.push('captured');
  return {captured_at_ms:1000,status:200,operation:o.operation,request:{query:[]},
   response:{data:o.operation==='user_posted'?{notes:[{id:id(1),user:{userid:id(2)}}],has_more:false}:[{note_list:[{id:id(1),desc:'d',user:{userid:id(2)}}]}]}};};
 await f.run();
 assert.equal(f.store.request(f.request.id).state,'succeeded');
 assert.ok(f.events.includes('note-link'));assert.equal(f.events.includes('grid'),false);assert.equal(f.visits.length,0);
});
test('a restriction notice during the dwell stops the unit as a platform signal',async t=>{
 const f=fixture(t);f.nav.browseGrid=async()=>{throw new DevicePause('XHS_ACCESS_RESTRICTED','XHS_ACCESS_RESTRICTED');};await f.run();
 const r=f.store.request(f.request.id);assert.notEqual(r.state,'succeeded');
 assert.equal(f.store.devices()[0].faults.xiaohongshu,'XHS_ACCESS_RESTRICTED');
});
test('session habits stay in their ranges and change after a 20 minute pause',t=>{
 let now=0;const c=new PhoneConsumer({store:{},gateway:{},deviceId:'p',contractPath:path.resolve(__dirname,'../contracts/xhs-app-9.51.0.json'),capture:async()=>{},random:mulberry(7),now:()=>now});
 const a=c.profileSession();now+=19*60000;assert.equal(c.profileSession(),a,'same session within 20 min of the last read');
 now+=21*60000;const b=c.profileSession();assert.notEqual(b,a);
 for(const s of [a,b]){assert.ok(s.searchShare>=.3&&s.searchShare<=.7);assert.ok(s.noteChance>=.1&&s.noteChance<=.4);}
});
test('dwell times are mostly 8-20 s, sometimes 40-90 s, about 20 s on average',t=>{
 const c=new PhoneConsumer({store:{},gateway:{},deviceId:'p',contractPath:path.resolve(__dirname,'../contracts/xhs-app-9.51.0.json'),capture:async()=>{},random:mulberry(11)});
 const all=[];for(let s=0;s<400;s++){const session={longChance:.08+.1*c.random(),skew:1+.8*c.random()};for(let i=0;i<50;i++)all.push(c.drawDwellMs(session));}
 const mean=all.reduce((a,b)=>a+b,0)/all.length,short=all.filter(x=>x>=8000&&x<=20000).length/all.length,long=all.filter(x=>x>=40000).length/all.length;
 assert.ok(mean>17000&&mean<23000,'mean '+mean);assert.ok(short>.8,'short '+short);assert.ok(long>.08&&long<.18,'long '+long);
 assert.ok(all.every(x=>(x>=8000&&x<=20000)||(x>=40000&&x<=90000)));
 assert.equal(c.drawDwellMs({longChance:0,skew:1},20000),5000,'the search cost never shortens a look below 5 s');
});
test('the known identity comes from this user_id\'s own stored profile evidence only',t=>{
 const store=new Store();t.after(()=>store.close());
 store.register({id:'p',kind:'android',serial:'S',capabilities:[{platform:'xiaohongshu',operation:'profile.get'}]});
 const req=store.submit({schema_version:'crawler.request.v1',idempotency_key:'i',platform:'xiaohongshu',operation:'profile.get',targets:[{user_id:id(2)}],params:{},limits:{max_pages:1}});
 const unit=store.request(req.id).units[0].id;
 const put=(key,uid)=>store.db.prepare('INSERT INTO results(request_id,unit_id,item_key,payload,attempt_id) VALUES (?,?,?,?,?)').run(req.id,unit,key,JSON.stringify({data:{raw:{profile_user_id:uid,native_profile_ref:{ref:uid}}}}),'a');
 put('profile.get:x',id(2));put('profile.get:y',id(3));
 const evidence={[id(2)]:{userid:id(2),nickname:NICK,red_id:RED},[id(3)]:{userid:id(4),nickname:'x',red_id:'1'}};
 store.rawEvidence={readJson:ref=>evidence[ref.ref]};
 const c=new PhoneConsumer({store,gateway:{},deviceId:'p',contractPath:path.resolve(__dirname,'../contracts/xhs-app-9.51.0.json'),capture:async()=>{}});
 assert.deepEqual(c.knownIdentity(id(2)),{nickname:NICK,redId:RED});
 assert.equal(c.knownIdentity(id(3)),null,'evidence of another user is not trusted');
 assert.equal(c.knownIdentity(id(5)),null,'never read before');
 store.rawEvidence={readJson:()=>{throw Object.assign(Error('x'),{code:'RAW_EVIDENCE_UNAVAILABLE'});}};
 assert.equal(c.knownIdentity(id(2)),null);
});

test('the gateway lets the phone browser (MIUI) open only the local clipboard helper page',()=>{
 const am=(url,pkg)=>['am','start','-a','android.intent.action.VIEW','-d',url,'-p',pkg];
 const ok='http://127.0.0.1:38617/'+'a'.repeat(48);
 for(const pkg of ['com.android.chrome','com.android.browser'])assert.doesNotThrow(()=>allowed(am(ok,pkg)),pkg);
 assert.throws(()=>allowed(am('https://www.baidu.com/','com.android.browser')),{code:'ADB_COMMAND_UNSUPPORTED'});
 assert.throws(()=>allowed(am('http://127.0.0.1:38618/'+'a'.repeat(48),'com.android.browser')),{code:'ADB_COMMAND_UNSUPPORTED'});
});
