'use strict';
// Phone human-activity flows (/follow, /dm, /inbox, /thread, /publish) driven
// through uiautomator dumps captured on the GM1910 (XHS 9.56.0, 2026-11-30)
// in test/fixtures/xhs-phone-social. Screens marked "synthetic" were derived
// from a real dump because the test account has no such state (no DM thread,
// no published note); their layout is the real one, their content is not.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {nodesFromXml}=require('../android/android_adb');
const {XhsSocial,runPhoneActivity,validate,normalize,parsers:p,OWNER}=require('../adapters/xhs-phone/social');
const {Store}=require('../service/store');
// Every command the fake phone gets must pass the real gateway (a refused one stops the phone).
const {validateCommand}=require('../service/device_gateway');
const gated=args=>validateCommand(args.map(String),{clipboard_port:38617});

const XHS='com.xingin.xhs',NICK='一条司康',NOW=Date.parse('2026-11-30T15:45:00Z');
const FIX=path.join(__dirname,'fixtures','xhs-phone-social');
const cache={};
const load=name=>(cache[name]??=nodesFromXml(fs.readFileSync(path.join(FIX,name+'.xml'),'utf8')));
const clone=nodes=>nodes.map(n=>({...n,center:n.center&&[...n.center]}));
const lbl=n=>String(n.text||n['content-desc']||'').trim();
const box=n=>n.bounds.match(/\d+/g).map(Number);
function node(text,r,extra={}){
 return {index:'0',text,'resource-id':'','class':'android.widget.TextView',package:XHS,'content-desc':'',clickable:'false',enabled:'true',selected:'false',
  bounds:`[${r[0]},${r[1]}][${r[2]},${r[3]}]`,center:[(r[0]+r[2])>>1,(r[1]+r[3])>>1],width:r[2]-r[0],height:r[3]-r[1],...extra};
}
function move(n,dy){const r=box(n);return {...n,bounds:`[${r[0]},${r[1]+dy}][${r[2]},${r[3]+dy}]`,center:[n.center[0],n.center[1]+dy]};}

// A phone that renders fixture screens and follows taps/keys like XHS did.
class FakePhone{
 constructor(screen,{screens,taps,state={}}){
  Object.assign(this,{current:screen,screens,taps,state,stack:[],log:[],clipboard:null,focus:null,serial:'fake'});
 }
 render(){
  const s=this.screens[this.current];if(!s)throw Error('no screen '+this.current);
  const nodes=typeof s==='function'?s(this):clone(load(s));
  // A tapped single text field holds focus, as on the phone.
  const edits=nodes.filter(n=>/EditText$/.test(n.class||''));
  if(this.focus&&edits.length===1&&!this.state.blur)edits[0].focused='true';
  return nodes;
 }
 go(name){this.stack.push(this.current);this.current=name;this.focus=null;}
 async ui(){this.log.push(['ui',this.current]);return this.render();}
 async tap(n){
  this.log.push(['tap',this.current,lbl(n)||n.bounds]);
  if(/EditText$/.test(n.class||'')){this.focus=n;return;}
  const rule=this.taps.find(r=>r.from===this.current&&r.when(n,this));
  if(!rule){this.log.push(['unhandled',this.current,lbl(n)||n.bounds]);return;}
  rule.do?.(this,n);if(rule.to)this.go(rule.to);
 }
 async shell(...a){
  gated(["shell",...a]);
  this.log.push(a);
  if(a[0]==='input'&&a[1]==='keyevent')for(const k of a.slice(2))this.key(String(k));
  if(a[0]==='input'&&a[1]==='swipe')this.onSwipe?.(+a[3],+a[5]);
  return this.respond?.(a)??'';
 }
 key(k){
  if(k==='4'){if(this.stack.length){this.current=this.stack.pop();this.focus=null;}}
  else if(k==='279')this.onPaste?.(this.clipboard);
  else if(k==='66')this.onEnter?.();
  else if(k==='62')this.onSpace?.();
 }
 async command(args){gated(args);this.log.push(['command',...args]);return '';}
 async wait(){}
 count(kind,value){return this.log.filter(e=>e[0]===kind&&(value===undefined||e.includes(value))).length;}
}
function social(phone,overrides={}){
 const slept=[];
 const s=new XhsSocial(phone,{random:()=>.3,sleep:async ms=>{slept.push(ms);},now:()=>NOW,
  writeClipboard:async(_,text)=>{phone.clipboard=text;phone.log.push(['clipboard',text]);},...overrides});
 return {s,slept};
}

// ---- search -> profile world ------------------------------------------------
function profileScreen(f){
 // Real dump: grid scrolled back part-way, header still under the title bar.
 if(f.state.partial)return clone(load('profile_partial'));
 let nodes=load('profile');
 if(f.state.followed)nodes=nodes.map(n=>n.text==='关注'&&n.bounds==='[285,1352][391,1427]'?{...n,text:'已关注'}:n);
 // Scrolled grid: the header leaves the screen; the lower cards move up.
 if(f.state.grid)nodes=[...nodes.filter(n=>box(n)[1]===0&&box(n)[3]>=3000),...nodes.filter(n=>box(n)[1]>=1500).map(n=>{
  const moved=move(n,-1250),r=box(moved);
  // Cards cut by the screen edge become whole once scrolled into view.
  return r[3]===1810?{...moved,bounds:`[${r[0]},${r[1]}][${r[2]},${r[1]+1246}]`,center:[moved.center[0],r[1]+623],height:1246}:moved;})];
 return clone(nodes);
}
function searchInput(f){
 return clone(load('search_input')).map(n=>/EditText$/.test(n.class)&&f.state.query?{...n,text:f.state.query}:n);
}
function profileWorld(extra={}){
 const phone=new FakePhone('home',{state:{opened:[]},screens:{home:'home_feed',search_input:searchInput,search_all:'search_all',search_users:'search_users',
  profile:profileScreen,note:'note',dm:dmScreen,...extra.screens},taps:[
  {from:'home',when:n=>lbl(n)==='搜索',to:'search_input'},
  {from:'search_all',when:n=>n.bounds==='[285,332][495,497]',to:'search_users'},
  {from:'search_all',when:n=>lbl(n)===NICK&&n.bounds==='[311,748][551,840]',to:'profile'},
  {from:'search_users',when:n=>lbl(n)===NICK&&n.bounds==='[270,546][1095,623]',to:'profile'},
  {from:'profile',when:n=>/^笔记,/.test(lbl(n)),do:(f,n)=>f.state.opened.push(lbl(n)),to:'note'},
  {from:'profile',when:n=>n.bounds==='[45,1329][630,1449]',do:f=>{f.state.followTaps=(f.state.followTaps||0)+1;f.state.followed=!f.state.refuse;if(f.state.refuse)f.current='refused';}},
  {from:'profile',when:n=>lbl(n)==='发私信',to:'dm'},
  {from:'dm',when:n=>lbl(n)==='发送'&&n.bounds==='[1223,1809][1365,1929]',do:f=>{if(f.state.sendFails){f.state.toast='发送失败';return;}f.state.sent=[...(f.state.sent||[]),f.state.dm];f.state.dm='';}},
  ...(extra.taps||[])]});
 phone.onPaste=text=>{
  if(phone.current==='search_input')phone.state.query=text;
  if(phone.current==='dm')phone.state.dm=phone.state.typo?text+'!':text;
 };
 phone.onEnter=()=>{if(phone.current==='search_input')phone.go(phone.state.results||'search_all');};
 phone.onSwipe=(y0,y1)=>{
  if(phone.current!=='profile')return;
  if(y1<y0){phone.state.grid=true;phone.state.partial=false;}
  else if(phone.state.grid){phone.state.grid=false;phone.state.partial=true;}
  else phone.state.partial=false;
 };
 return phone;
}
// The real empty chat and typed chat; sent bubbles are synthetic (right side).
function dmScreen(f){
 let nodes=f.state.dm?clone(load('dm_typed')).map(n=>/EditText$/.test(n.class)?{...n,text:f.state.dm}:n):clone(load('dm_empty'));
 (f.state.sent||[]).forEach((text,i)=>nodes.push(node(text,[560,520+i*170,1250,640+i*170])));
 if(f.state.toast)nodes.push(node(f.state.toast,[420,1400,1020,1500]));
 return nodes;
}

test('fixture parsers read the real GM1910 screens',()=>{
 assert.equal(p.isHome(load('home_feed')),true);
 assert.equal(p.isHome(load('me')),false,'the 我 tab has its own 搜索 icon');
 assert.deepEqual(p.userRows(load('search_all'),NICK).map(r=>r.row.bounds),['[19,681][1421,981]']);
 assert.deepEqual(p.userRows(load('search_users'),NICK).map(r=>r.row.bounds),['[0,497][1440,844]']);
 assert.deepEqual(p.userRows(load('search_users'),'一条'),[],'only an exact nickname matches');
 const profile=load('profile');
 assert.equal(p.isProfile(profile),true);
 assert.equal(p.followState(profile).state,'not_followed');
 assert.equal(p.followState(profile).node.bounds,'[45,1329][630,1449]','not the "194关注" count');
 assert.equal(p.profileControls(profile).message.bounds,'[660,1329][1245,1449]');
 assert.deepEqual(p.noteCards(profile).map(c=>c.title),['上海的巴黎时区…晚8人永远有谈资……','上海新店…务实主义的漂亮饭乌托邦🍽️']);
 assert.equal(p.isNote(load('note')),true);assert.equal(p.isNote(profile),false);
 assert.equal(p.sendButton(load('dm_empty')),null,'the viewed-note share card is never the send button');
 assert.equal(p.sendButton(load('dm_typed')).bounds,'[1223,1809][1365,1929]');
 assert.deepEqual(p.chatMessages(load('dm_empty'),NOW),[]);
 assert.deepEqual(p.inboxThreads(load('inbox'),NOW).map(({_row,...t})=>t),[{nickname:'点点',last_text:'',unread:0,at_text:'11-20',at:Date.parse('2026-11-19T16:00:00Z')}]);
 assert.deepEqual(p.pickerTiles(load('album')).slice(0,2).map(t=>[t.circle.bounds,t.order]),[['[284,470][472,658]',null],['[767,470][955,658]',null]]);
 assert.deepEqual(p.pickerTiles(load('album_selected')).slice(0,3).map(t=>t.order),[1,2,null]);
 assert.equal(p.isEditor(load('editor')),true);
 assert.equal(p.isPicker(load('album')),true);
});

test('XHS relative times resolve in phone-local (Shanghai) time',()=>{
 const at=t=>new Date(p.parseXhsTime(t,NOW)).toISOString();
 assert.equal(at('14:03'),'2026-11-30T06:03:00.000Z');
 assert.equal(at('昨天 09:10'),'2026-11-29T01:10:00.000Z');
 assert.equal(at('11-20'),'2026-11-19T16:00:00.000Z');
 assert.equal(at('2025-11-18'),'2025-11-17T16:00:00.000Z');
 assert.equal(at('3分钟前'),'2026-11-30T15:42:00.000Z');
 assert.equal(at('12-25'),'2025-12-24T16:00:00.000Z','a future month-day is last year');
 assert.equal(p.parseXhsTime('Sponsored',NOW),null);
});

test('follow searches, reads notes 15-60 s each, then follows from the profile',async()=>{
 const phone=profileWorld();
 const {s,slept}=social(phone);
 const result=await s.run('/follow',{nickname:NICK,read_notes:3});
 assert.deepEqual(result,{state:'followed',notes_read:3,red_id:'5567975693'});
 assert.equal(phone.state.followTaps,1);
 assert.equal(new Set(phone.state.opened).size,3,'three different notes');
 assert.equal(phone.count('clipboard',NICK),1,'nickname typed through the clipboard');
 assert.ok(!phone.log.some(e=>e.some(v=>/xhsdiscover:\/\/(?:user|item)/.test(String(v)))),'no profile/note deep link');
 assert.equal(phone.log.filter(e=>e[0]==='tap'&&e[1]==='profile'&&/^笔记,/.test(e[2])).length,3);
 assert.equal(phone.current,'profile');
 const swipes=phone.log.filter(e=>e[0]==='input'&&e[1]==='swipe');
 assert.ok(swipes.length>=6,'notes are scrolled and image-swiped');
 assert.ok(slept.every(ms=>ms>0&&ms<=60000));
});

test('note reading time stays inside 15-60 s for any random draw',async()=>{
 for(const value of [0,.5,.99]){
  const phone=profileWorld();const marks=[];
  const {s}=social(phone,{random:()=>value,sleep:async ms=>{marks.push([phone.current,ms]);}});
  await s.run('/follow',{nickname:NICK,read_notes:1});
  const onNote=marks.filter(([screen])=>screen==='note').reduce((a,[,ms])=>a+ms,0);
  assert.ok(onNote>=15000&&onNote<=60000+2200,`read ${onNote} ms at random=${value}`);
 }
});

test('half-way up the profile is not the top: the title bar 关注 is never tapped',async()=>{
 const partial=load('profile_partial');
 assert.equal(p.isProfile(partial),false);
 assert.equal(p.onProfile(partial,NICK),true);
 assert.throws(()=>p.followState(partial),{code:'FOLLOW_CONTROL_AMBIGUOUS'});
 const phone=profileWorld();
 assert.equal((await social(phone).s.run('/follow',{nickname:NICK,read_notes:3})).state,'followed');
 assert.ok(phone.log.some(e=>e[0]==='ui'&&e[1]==='profile')&&phone.state.partial===false);
 assert.equal(phone.log.filter(e=>e[0]==='unhandled').length,0);
});

// XHS draws a header image or video above some profiles (a celebrity's): the
// name sits under the top quarter. 12-05: 王宁's own profile failed
// PROFILE_UNCONFIRMED (follow #91) with his name, IP line and Notes tab on screen.
function headerProfile(f,dy=600){
 const H=3060;
 return clone(load('profile')).map(n=>box(n)[1]>=250?move(n,dy):n).filter(n=>box(n)[1]<H).map(n=>{
  const r=box(n);let m=r[3]<=H?n:{...n,bounds:`[${r[0]},${r[1]}][${r[2]},${H}]`,center:[n.center[0],(r[1]+H)>>1],height:H-r[1]};
  if(f?.state.followed&&m.text==='关注'&&m.bounds===`[285,${1352+dy}][391,${1427+dy}]`)m={...m,text:'已关注'};
  return m;
 });
}
test('a header image pushes the name below the top quarter: still the profile (follow #91, 12-05)',async()=>{
 const nodes=headerProfile();
 const tab=Math.min(...nodes.filter(n=>/^(?:已选定)?笔记$/.test(lbl(n))).map(n=>box(n)[1]));
 const names=nodes.filter(n=>lbl(n)===NICK&&box(n)[1]<tab);
 assert.ok(names.length&&names.every(n=>box(n)[1]>3060*.25),'the header name is under the top quarter');
 assert.equal(p.isProfile(nodes),true);
 assert.equal(p.profileName(nodes,NICK),true);
 // An author name on a note card under the tabs is not the header name.
 const cardOnly=[...nodes.filter(n=>!names.includes(n)),node(NICK,[100,tab+400,400,tab+460])];
 assert.equal(p.profileName(cardOnly,NICK),false);
 const phone=profileWorld({screens:{profile:headerProfile},taps:[
  {from:'profile',when:n=>n.bounds==='[45,1929][630,2049]',do:f=>{f.state.followTaps=(f.state.followTaps||0)+1;f.state.followed=true;}}]});
 assert.deepEqual(await social(phone).s.run('/follow',{nickname:NICK,read_notes:0}),{state:'followed',notes_read:0,red_id:'5567975693'});
 assert.equal(phone.state.followTaps,1);
});

test('an already followed user is not tapped again',async()=>{
 const phone=profileWorld();phone.state.followed=true;
 const {s}=social(phone);
 assert.deepEqual(await s.run('/follow',{nickname:NICK}),{state:'already',notes_read:0});
 assert.equal(phone.state.followTaps,undefined);
 assert.equal(phone.count('tap','profile'),0);
});

test('the user is always chosen on the 用户 tab, never from the 全部 card that cannot show namesakes',async()=>{
 for(const r of [.1,.9]){
  const phone=profileWorld();
  const {s}=social(phone,{random:()=>r});
  await s.run('/follow',{nickname:NICK,read_notes:0});
  assert.equal(phone.log.some(e=>e[0]==='tap'&&e[1]==='search_all'&&e[2]===NICK),false);
  assert.ok(phone.log.some(e=>e[0]==='tap'&&e[1]==='search_users'&&e[2]===NICK));
 }
});

test('a missing or ambiguous user is an item failure before any follow',async()=>{
 const phone=profileWorld();
 const {s}=social(phone);
 await assert.rejects(s.run('/follow',{nickname:'不存在的人'}),{code:'USER_NOT_FOUND',scope:'item'});
 const twin=twinWorld();
 await assert.rejects(social(twin).s.run('/follow',{nickname:NICK}),{code:'USER_AMBIGUOUS',scope:'item'});
 assert.equal(twin.state.followTaps,undefined);
});

// A namesake one row lower: its own 小红书号 and follower count.
function twinWorld({sameAccount=false}={}){
 return profileWorld({screens:{search_users:()=>{const nodes=clone(load('search_users'));const row=nodes.filter(n=>box(n)[1]>=497&&box(n)[3]<=844);
  return [...nodes,...row.map(n=>{const m=move(n,400);if(sameAccount)return m;
   return /^小红书号/.test(m.text||'')?{...m,text:'小红书号：9999999999'}:/^粉丝/.test(m.text||'')?{...m,text:'粉丝 2万'}:m;})];}}});
}

test('namesakes: the known 小红书号 picks the account, for a follow and a DM (DM #38, 12-04)',async()=>{
 const id={redId:'5567975693'};
 const DM_TEXT='你好呀～很喜欢你的探店笔记，我们最近在做一些餐厅的免费品鉴，想问问你有没有兴趣来试试？';
 const f=twinWorld();
 assert.equal((await social(f,{identify:()=>id}).s.run('/follow',{nickname:NICK,user_id:'a'.repeat(24),read_notes:0})).state,'followed');
 const d=twinWorld();
 assert.deepEqual(await social(d,{identify:()=>id}).s.run('/dm',{nickname:NICK,user_id:'a'.repeat(24),message:DM_TEXT}),{state:'sent'});
 // The follow's own reading of the 小红书号 serves the DM when nothing else knows it.
 const r=twinWorld();
 assert.deepEqual(await social(r).s.run('/dm',{nickname:NICK,user_id:'a'.repeat(24),red_id:'5567975693',message:DM_TEXT}),{state:'sent'});
 await assert.rejects(social(twinWorld()).s.run('/dm',{nickname:NICK,message:DM_TEXT}),{code:'USER_AMBIGUOUS'});
});

test('namesakes without a 小红书号 are told apart by the follower count we know, else refused',async()=>{
 assert.equal((await social(twinWorld()).s.run('/follow',{nickname:NICK,followers:11500,read_notes:0})).state,'followed');
 await assert.rejects(social(twinWorld()).s.run('/follow',{nickname:NICK,followers:500000,read_notes:0}),{code:'USER_AMBIGUOUS'});
 assert.throws(()=>validate('/follow',{nickname:NICK,followers:'many'}),{code:'INVALID_ACTIVITY'});
});

test('two name nodes over one 小红书号 are one account, not namesakes',async()=>{
 assert.equal((await social(twinWorld({sameAccount:true})).s.run('/follow',{nickname:NICK,read_notes:0})).state,'followed');
});

test('a restriction toast after the follow tap brakes the account (platform scope)',async()=>{
 const phone=profileWorld({screens:{refused:f=>[...profileScreen(f),node('操作太频繁，请稍后再试',[400,1500,1040,1600])]}});
 phone.state.refuse=true;
 await assert.rejects(social(phone).s.run('/follow',{nickname:NICK,read_notes:0}),{code:'XHS_ACCESS_RESTRICTED',scope:'platform'});
});

test('note body text that mentions restrictions does not brake the account',async()=>{
 const phone=profileWorld({screens:{note:()=>[...clone(load('note')),node('账号异常怎么办？功能被限制了',[56,2519,1384,2700])]}});
 assert.equal((await social(phone).s.run('/follow',{nickname:NICK,read_notes:1})).state,'followed');
});

// ---- DM -------------------------------------------------------------------------
const MESSAGE='你好呀～很喜欢你的探店笔记，我们最近在做一些餐厅的免费品鉴，想问问你有没有兴趣来试试？';
test('dm opens the chat from the profile, pastes, taps the input-row send and sees its bubble',async()=>{
 const phone=profileWorld();
 const {s}=social(phone);
 assert.deepEqual(await s.run('/dm',{nickname:NICK,message:MESSAGE}),{state:'sent'});
 assert.deepEqual(phone.state.sent,[MESSAGE]);
 assert.equal(phone.count('clipboard',MESSAGE),1);
 assert.equal(phone.log.filter(e=>e[0]==='tap'&&e[2]==='发送').length,1,'exactly one send');
});

test('dm dry run types and verifies the text, then clears it without sending',async()=>{
 const phone=profileWorld();
 phone.onPaste=text=>{if(phone.current==='search_input')phone.state.query=text;if(phone.current==='dm')phone.state.dm=text;};
 const keys=phone.key.bind(phone);let deleted=0;
 phone.key=k=>{if(k==='67'&&phone.current==='dm'&&phone.state.dm){deleted++;if(deleted>=[...phone.state.dm].length)phone.state.dm='';}keys(k);};
 assert.deepEqual(await social(phone).s.run('/dm',{nickname:NICK,message:MESSAGE,dry_run:true}),{state:'ready'});
 assert.equal(phone.state.sent,undefined);
 assert.equal(phone.state.dm,'');
 assert.equal(phone.log.filter(e=>e[0]==='tap'&&e[2]==='发送').length,0);
});

test('dm is not sent twice when the bubble is already there',async()=>{
 const phone=profileWorld();phone.state.sent=[MESSAGE];
 assert.deepEqual(await social(phone).s.run('/dm',{nickname:NICK,message:MESSAGE}),{state:'already'});
 assert.equal(phone.count('clipboard'),1,'only the nickname search was typed');
});

test('dm text that did not paste exactly is cleared, never sent',async()=>{
 const phone=profileWorld();phone.state.typo=true;
 await assert.rejects(social(phone).s.run('/dm',{nickname:NICK,message:MESSAGE}),{code:'DM_TEXT_MISMATCH',scope:'item'});
 assert.equal(phone.log.filter(e=>e[0]==='tap'&&e[2]==='发送').length,0);
 assert.ok(phone.log.some(e=>e[0]==='input'&&e[1]==='keyevent'&&e.filter(k=>k==='67').length>=MESSAGE.length));
});

test('dm send failure is reported with its detail',async()=>{
 const phone=profileWorld();phone.state.sendFails=true;
 await assert.rejects(social(phone).s.run('/dm',{nickname:NICK,message:MESSAGE}),e=>e.code==='DM_SEND_REFUSED'&&e.scope==='item'&&e.detail==='发送失败');
});

test('dm and publish never run on a phone without clipboard text input',async()=>{
 await assert.rejects(social(profileWorld(),{searchInput:'deeplink'}).s.run('/dm',{nickname:NICK,message:MESSAGE}),{code:'PHONE_TEXT_INPUT_UNSUPPORTED'});
});

test('request validation refuses contact details, links and bad payloads before touching the phone',()=>{
 for(const message of ['加我微信聊','vx: abc','发我手机号','https://x.com','QQ 12345'])
  assert.throws(()=>validate('/dm',{nickname:NICK,message}),{code:'DM_CONTACT_FORBIDDEN'});
 assert.throws(()=>validate('/follow',{}),{code:'NICKNAME_REQUIRED'});
 assert.throws(()=>validate('/follow',{nickname:NICK,user_id:'nope'}),{code:'INVALID_USER_ID'});
 assert.throws(()=>validate('/follow',{nickname:NICK,read_notes:9}),{code:'INVALID_READ_NOTES'});
 assert.throws(()=>validate('/thread',{user_id:'643ebe90000000000f0052d2'}),{code:'NICKNAME_REQUIRED'});
 assert.throws(()=>validate('/browse',{}),{code:'ACTIVITY_UNSUPPORTED'});
 assert.throws(()=>validate('/publish',{title:'t',content:'x',images:['/tmp/a.jpg'],dry_run:true}),{code:'PUBLISH_CONFIRMATION_REQUIRED'});
 assert.throws(()=>validate('/publish',{confirm_publish:true,title:'这个标题一共有二十一个字这个标题一共有二十',content:'x',images:['/tmp/a.jpg']}),{code:'INVALID_TITLE'});
 assert.throws(()=>validate('/publish',{confirm_publish:true,title:'t',content:'x',tags:['有 空格'],images:['/tmp/a.jpg']}),{code:'INVALID_TAGS'});
 assert.throws(()=>validate('/publish',{confirm_publish:true,title:'t',content:'x',images:['relative.jpg']}),{code:'INVALID_IMAGES'});
 assert.throws(()=>validate('/publish',{confirm_publish:true,title:'t',content:'x',images:['/nonexistent/a.jpg']}),{code:'IMAGE_MISSING'});
});

// ---- inbox / thread ---------------------------------------------------------------
// Synthetic inbox: the real list with one extra conversation row (real row
// geometry), recommendations pushed down below it.
function inboxWithThread(){
 const nodes=clone(load('inbox')).map(n=>box(n)[1]>=1023&&box(n)[1]<2891?move(n,270):n);
 nodes.push(node('',[0,1023,1440,1293],{class:'android.widget.RelativeLayout',clickable:'true'}),
  node(NICK,[240,1023,700,1147]),node('好呀，可以的，具体怎么安排呢',[240,1160,1100,1240]),
  node('15:20',[1263,1023,1380,1147]),node('2',[1300,1170,1360,1230]));
 return nodes;
}
// Synthetic thread: the real chat screen with a time separator, our bubble
// (right) and their reply (left).
function threadScreen(){
 const nodes=clone(load('dm_empty'));
 nodes.push(node('15:18',[620,480,820,540]),node(MESSAGE,[480,560,1250,760]),node('好呀，可以的，具体怎么安排呢',[180,800,960,900]));
 return nodes;
}
function inboxWorld(inbox='inbox'){
 return new FakePhone('home',{screens:{home:'home_feed',inbox:typeof inbox==='string'?inbox:inbox,thread:threadScreen},taps:[
  {from:'home',when:n=>n['content-desc']==='消息',to:'inbox'},
  {from:'inbox',when:n=>n.bounds==='[0,1023][1440,1293]',to:'thread'}]});
}
test('inbox reads conversation rows only (not recommendations) and taps nothing in them',async()=>{
 const phone=inboxWorld(inboxWithThread);
 const {threads}=await social(phone).s.run('/inbox',{max_scrolls:0});
 assert.deepEqual(threads,[
  {nickname:'点点',last_text:'',unread:0,at_text:'11-20',at:Date.parse('2026-11-19T16:00:00Z')},
  {nickname:NICK,last_text:'好呀，可以的，具体怎么安排呢',unread:2,at_text:'15:20',at:Date.parse('2026-11-30T07:20:00Z')}]);
 assert.deepEqual(phone.log.filter(e=>e[0]==='tap').map(e=>e[1]),['home']);
});
test('inbox on the real (single-row) screen',async()=>{
 const {threads}=await social(inboxWorld()).s.run('/inbox',{});
 assert.deepEqual(threads.map(t=>t.nickname),['点点']);
});
test('thread opens the conversation from the inbox and returns both directions',async()=>{
 const phone=inboxWorld(inboxWithThread);
 const {messages}=await social(phone).s.run('/thread',{nickname:NICK});
 const at=Date.parse('2026-11-30T07:18:00Z');
 assert.deepEqual(messages,[{dir:'out',text:MESSAGE,at},{dir:'in',text:'好呀，可以的，具体怎么安排呢',at}]);
 assert.equal(phone.count('clipboard'),0,'read-only: nothing typed');
});

// ---- publish ------------------------------------------------------------------------
function images(t,count=2){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'phone-social-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 return Array.from({length:count},(_,i)=>{const f=path.join(dir,`p${i}.jpg`);fs.writeFileSync(f,Buffer.alloc(2048,i));return f;});
}
// With the cursor in a field the keyboard is up: 发笔记 also shows small in the
// title bar and the big one lies under the keyboard (real dump, both builds).
const SMALL='[1131,179][1380,284]',BIG='[624,2809][1380,2959]';
function editorScreen(f){
 const base=f.state.suggest?'editor_topic_suggest':'editor';
 return clone(load(base)).map(n=>{
  if(!/EditText$/.test(n.class))return n;
  const field=box(n)[1]<(base==='editor'?877:765)?'title':'content';
  const value=f.state[field],focused=f.state.blur?'false':f.focus&&(box(f.focus)[3]<=877?'title':'content')===field?'true':'false';
  return {...n,focused,text:value||(field==='title'?'添加标题':'添加正文')};
 });
}
function publishWorld({published=true,order,stuck=false}={}){
 const touched=new Map();
 const phone=new FakePhone('home',{state:{title:'',content:''},screens:{home:'home_feed',sheet:'publish_sheet',album:'album',album_one:()=>{
   const nodes=clone(load('album'));nodes.push(node('1',[363,489,453,579],{selected:'true'}));return nodes;},
  album_selected:'album_selected',edit:'image_edit',editor:f=>{const nodes=editorScreen(f);
   return f.focus&&!nodes.some(n=>n.bounds===SMALL)?[...nodes,{...nodes.find(n=>lbl(n)==='发笔记'),bounds:SMALL,center:[1255,231]}]:nodes;},confirm:'publish_exit_confirm',
  me:()=>published?[...clone(load('me')),node('',[18,1687,711,2933],{class:'android.widget.FrameLayout',clickable:'true','content-desc':'笔记,周末的甜品小记,来自小红薯6AFF255D,0赞，',text:''})]:clone(load('me'))},
 taps:[
  {from:'home',when:n=>n['content-desc']==='发布',to:'sheet'},
  {from:'sheet',when:n=>lbl(n)==='从相册选择',to:'album'},
  {from:'album',when:n=>n.bounds==='[284,470][472,658]',do:f=>{f.current='album_one';}},
  {from:'album_one',when:n=>n.bounds==='[767,470][955,658]',do:f=>{f.current='album_selected';}},
  {from:'album_selected',when:n=>lbl(n)==='下一步(2)',to:'edit'},
  {from:'album_selected',when:n=>n['content-desc']==='关闭',to:'confirm'},
  {from:'confirm',when:n=>lbl(n)==='退出',do:f=>{f.stack=[];f.current='home';}},
  {from:'edit',when:n=>lbl(n)==='下一步',to:'editor'},
  {from:'editor',when:n=>lbl(n)==='上海美食'||n.bounds==='[0,1228][1440,1364]',do:f=>{f.state.content+=' ';f.state.suggest=false;}},
  // Under the keyboard the tap types a key; the editor stays (P75, 12-03).
  {from:'editor',when:n=>lbl(n)==='发笔记',do:(f,n)=>{f.state.publishTaps=(f.state.publishTaps||0)+1;if(stuck||f.focus&&n.bounds===BIG)return;f.stack=[];f.current='home';}},
  {from:'home',when:n=>n['content-desc']==='我',to:'me'},
 ]});
 phone.onPaste=text=>{
  if(phone.current!=='editor'||!phone.focus)return;
  const field=box(phone.focus)[3]<=877?'title':'content';
  phone.state[field]+=text;
  if(field==='content'&&/#上海美食$/.test(phone.state.content))phone.state.suggest=true;
 };
 phone.onSpace=()=>{if(phone.current==='editor')phone.state.content+=' ';};
 phone.respond=a=>{
  if(a[0]==='touch')touched.set(a[4],+a[3].slice(1));
  if(a[0]==='content'){
   const rows=[['/storage/emulated/0/DCIM/Camera/IMG_20261103_211158.jpg',order??1793711520],...[...touched].map(([f,at])=>[f.replace('/sdcard/','/storage/emulated/0/'),at])];
   return rows.map(([f,at],i)=>`Row: ${i} _data=${f}, date_modified=${at}`).join('\n');
  }
  return '';
 };
 return phone;
}
const POST={title:'周末的甜品小记',content:'测试正文第一行',tags:['甜品','上海美食'],confirm_publish:true};
test('publish dry run fills the real editor, stops before 发笔记 and discards everything',async t=>{
 const phone=publishWorld();
 const {s}=social(phone);
 assert.deepEqual(await s.run('/publish',{...POST,images:images(t),dry_run:true}),{state:'ready'});
 assert.equal(phone.state.title,'周末的甜品小记');
 assert.equal(phone.state.content,'测试正文第一行\n#甜品 #上海美食 ','first tag on a new line, exact topic picked');
 assert.equal(phone.state.publishTaps,undefined,'发笔记 never tapped');
 assert.equal(phone.current,'home','editor left through the exit confirmation');
 const pushed=phone.log.filter(e=>e[0]==='command'&&e[1]==='push').map(e=>e[3]);
 assert.equal(pushed.length,2);
 assert.ok(pushed.every(f=>/^\/sdcard\/DCIM\/Camera\/IMG_\d{8}_\d{6}_\d\.jpg$/.test(f)));
 assert.deepEqual(phone.log.filter(e=>e[0]==='rm').map(e=>e[2]).sort(),[...pushed].sort(),'dry-run images removed');
 assert.ok(!phone.log.some(e=>e[0]==='tap'&&/存草稿|发日常/.test(e[2])));
});

test('publish never sends DPAD keys and refuses a space when focus left the text field',async t=>{
 const phone=publishWorld();
 await social(phone).s.run('/publish',{...POST,images:images(t),dry_run:true});
 assert.ok(!phone.log.some(e=>e[0]==='input'&&e[1]==='keyevent'&&e.slice(2).some(k=>['19','20','21','22','23','66'].includes(String(k)))));
 const lost=publishWorld();lost.onSpace=()=>{throw Error('space reached a button');};
 const editor=lost.screens.editor;lost.screens.editor=f=>editor(f).map(n=>f.state.content.endsWith('#甜品')&&/EditText$/.test(n.class)?{...n,focused:'false'}:n);
 await assert.rejects(social(lost).s.run('/publish',{...POST,images:images(t),dry_run:true}),{code:/PUBLISH_FOCUS_LOST|TEXT_CURSOR_UNCONFIRMED/});
 assert.equal(lost.state.publishTaps,undefined);
});

test('text keys need the expected EditText focused; DPAD/ENTER are refused outright',async()=>{
 const phone=profileWorld();phone.state.blur=true;
 phone.screens.dm=f=>dmScreen(f).map(n=>/EditText$/.test(n.class)?{...n,focused:'false'}:n);
 await assert.rejects(social(phone).s.run('/dm',{nickname:NICK,message:MESSAGE}),{code:'TEXT_FOCUS_LOST'});
 assert.equal(phone.log.filter(e=>e[0]==='input'&&e[1]==='keyevent'&&e.includes('279')&&e!==undefined).length,1,'only the search field paste');
 const {s}=social(profileWorld());
 for(const k of [20,23,66,61])await assert.rejects(s.keysInto(()=>null,[k]),{code:'UNSAFE_KEY'});
});

test('publish taps 发笔记 once and confirms the note on the 我 tab; images stay',async t=>{
 const phone=publishWorld();
 assert.deepEqual(await social(phone).s.run('/publish',{...POST,images:images(t)}),{state:'published'});
 assert.equal(phone.state.publishTaps,1);
 assert.equal(phone.log.filter(e=>e[0]==='rm').length,0);
});

test('an unconfirmed publish is reported, never retried and never cleaned up',async t=>{
 const phone=publishWorld({published:false});
 await assert.rejects(social(phone).s.run('/publish',{...POST,images:images(t)}),e=>e.code==='PUBLISH_UNCONFIRMED'&&e.scope==='item');
 assert.equal(phone.state.publishTaps,1);
 assert.equal(phone.log.filter(e=>e[0]==='rm').length,0);
});

test('images are pushed newest-first and refused when another photo would sort before them',async t=>{
 const phone=publishWorld({order:Math.floor(NOW/1000)+3600});
 await assert.rejects(social(phone).s.run('/publish',{...POST,images:images(t)}),{code:'PUBLISH_MEDIA_ORDER_UNCONFIRMED'});
 assert.equal(phone.log.filter(e=>e[0]==='rm').length,2);
 assert.equal(phone.count('tap'),0,'album never opened');
 const ok=publishWorld();const s=social(ok).s;
 const remote=await s.pushImages(images(t,3));
 const at=remote.map(f=>+ok.log.find(e=>e[0]==='touch'&&e[4]===f)[3].slice(1));
 assert.ok(at[0]>at[1]&&at[1]>at[2],'first image newest');
});

// ---- adapter boundary -------------------------------------------------------------------
function leaseFixture(t){
 const store=new Store(':memory:',{now:()=>NOW,leaseMs:30000});
 store.register({id:'android:fake',kind:'android',serial:'fake',capabilities:[{platform:'xiaohongshu',operation:'search.posts'}]});
 const gateway={retired:[],retire:async lease=>{gateway.retired.push(lease.token);},forgetReleased:()=>{}};
 t.after(()=>store.close());
 return {store,gateway};
}
test('an activity takes and releases its own external lease around the phone work',async t=>{
 const {store,gateway}=leaseFixture(t);let seen;
 const data=await runPhoneActivity({store,gateway,deviceId:'android:fake',transportFactory:({claim,context})=>{seen={claim,context};return {clipboardPort:1};},
  socialFactory:()=>({run:async()=>{assert.equal(store.devices()[0].owner,OWNER);seen.context.guard();return {threads:[]};}})},'/inbox',{});
 assert.deepEqual(data,{threads:[]});
 assert.equal(store.devices()[0].owner,null);
 assert.equal(gateway.retired.length,1);
 assert.equal(seen.claim.device_id,'android:fake');
});
test('a busy phone, an invalid body and platform signals map to contract errors',async t=>{
 const {store,gateway}=leaseFixture(t);
 const deps={store,gateway,deviceId:'android:fake',transportFactory:()=>({})};
 await assert.rejects(runPhoneActivity(deps,'/dm',{nickname:NICK,message:'加微信'}),{code:'DM_CONTACT_FORBIDDEN',scope:'item'});
 assert.equal(store.devices()[0].owner,null,'validation happens before the lease');
 const held=store.externalLease('android:fake','local:phone-warmup');
 await assert.rejects(runPhoneActivity(deps,'/inbox',{}),{code:'DEVICE_BUSY',scope:'item'});
 store.releaseExternal(held);
 const failWith=error=>runPhoneActivity({...deps,socialFactory:()=>({run:async()=>{throw error;}})},'/inbox',{});
 await assert.rejects(failWith(Object.assign(Error('x'),{code:'ACCOUNT_REQUIRED',pause:true})),{code:'ACCOUNT_REQUIRED',scope:'platform'});
 await assert.rejects(failWith(Object.assign(Error('x'),{code:'CLIPBOARD_REQUIRED',pause:true})),{code:'CLIPBOARD_REQUIRED',scope:'device'});
 await assert.rejects(failWith(Object.assign(Error('x'),{code:'PROFILE_UNCONFIRMED',scope:'item',detail:'a|b'})),e=>e.scope==='item'&&e.detail==='a|b');
 await assert.rejects(failWith(new TypeError('boom')),{code:'ACTIVITY_FAILED',scope:'item'});
 assert.equal(store.devices()[0].owner,null);
});
test('a caller lease is used as is and left to the caller',async t=>{
 const {store,gateway}=leaseFixture(t);
 const lease=store.externalLease('android:fake','local:web-activity');
 let claim;
 await runPhoneActivity({store,gateway,deviceId:'android:fake',transportFactory:o=>{claim=o.claim;return {};},socialFactory:()=>({run:async()=>({threads:[]})})},'/inbox',{},{lease});
 assert.equal(claim.lease,lease);
 assert.equal(store.devices()[0].owner,'local:web-activity');
 assert.equal(gateway.retired.length,0);
});
test('a stop request ends the activity at the next phone command',async t=>{
 const {store,gateway}=leaseFixture(t);const controller=new AbortController();
 const run=runPhoneActivity({store,gateway,deviceId:'android:fake',transportFactory:({context})=>({context}),
  socialFactory:adb=>({run:async()=>{controller.abort();adb.context.guard();}})},'/inbox',{},{signal:controller.signal});
 await assert.rejects(run,{code:'STOP_REQUESTED'});
 assert.equal(store.devices()[0].owner,null);
});
test('PhoneConsumer exposes activity() through the same transport factory',async t=>{
 const {store,gateway}=leaseFixture(t);
 const {PhoneConsumer}=require('../adapters/xhs-phone/consumer');
 const phone=inboxWorld();
 const consumer=new PhoneConsumer({store,gateway,deviceId:'android:fake',contractPath:path.join(__dirname,'..','contracts','xhs-app-9.56.0.json'),capture:async()=>{},
  transportFactory:({cleanup})=>cleanup?{}:Object.assign(phone,{clipboardPort:undefined})});
 const data=await consumer.activity('/inbox',{max_scrolls:0},{sleep:async()=>{}});
 assert.deepEqual(data.threads.map(t=>t.nickname),['点点']);
 assert.equal(normalize({code:'XHS_ACCESS_RESTRICTED'}).scope,'platform');
});

// ---- topic suggestions (read only) ------------------------------------------------
test('topics reads tag suggestions with view counts in the editor, deletes what it typed and never publishes',async t=>{
 const phone=publishWorld();
 const key=phone.key.bind(phone);
 phone.key=k=>{if(k==='67'&&phone.current==='editor'){phone.state.content=phone.state.content.slice(0,-1);phone.state.suggest=/#上海美食$/.test(phone.state.content);}else key(k);};
 const {s}=social(phone);
 s.pickImages=async()=>{phone.go('editor');return phone.render();};
 const [image]=images(t,1);
 const r=await s.run('/topics',{seeds:['上海美食','上海咖啡'],image});
 assert.deepEqual(r.tags.map(x=>[x.tag,x.views,x.seed]),[['上海美食',6310000000,'上海美食'],['上海美食探店',440000000,'上海美食'],['上海美食推荐',310000000,'上海美食'],['上海美食攻略',210000000,'上海美食']]);
 assert.equal(phone.state.content,'','everything typed was deleted');
 assert.equal(phone.state.publishTaps,undefined,'发笔记 never tapped');
 assert.ok(!phone.log.some(e=>e[0]==='input'&&e[1]==='keyevent'&&e.slice(2).some(k=>['19','20','21','22','23','61','66'].includes(String(k)))),'no DPAD/ENTER/TAB');
 const pushed=phone.log.filter(e=>e[0]==='command'&&e[1]==='push').map(e=>e[3]);
 assert.equal(pushed.length,1);assert.deepEqual(phone.log.filter(e=>e[0]==='rm').map(e=>e[2]),pushed,'the photo is removed again');
 assert.throws(()=>validate('/topics',{seeds:['上海 美食'],image}),{code:'INVALID_TOPIC_SEEDS'});
 assert.throws(()=>validate('/topics',{seeds:[],image}),{code:'INVALID_TOPIC_SEEDS'});
});

test('topic counts parse 亿/万/plain forms',()=>{
 assert.equal(p.topicViews('63.1亿浏览'),6310000000);assert.equal(p.topicViews('3456.7万浏览'),34567000);
 assert.equal(p.topicViews('8899浏览'),8899);assert.equal(p.topicViews('上海美食'),null);
});

test('a phone that searches by link but has the clipboard helper can still type (textInput)',async t=>{
 const phone=publishWorld();
 const key=phone.key.bind(phone);
 phone.key=k=>{if(k==='67'&&phone.current==='editor'){phone.state.content=phone.state.content.slice(0,-1);phone.state.suggest=/#上海美食$/.test(phone.state.content);}else key(k);};
 const {s}=social(phone,{searchInput:'deeplink',textInput:true});
 s.pickImages=async()=>{phone.go('editor');return phone.render();};
 const [image]=images(t,1);
 assert.equal((await s.run('/topics',{seeds:['上海美食'],image})).tags.length,4);
 await assert.rejects(social(publishWorld(),{searchInput:'deeplink'}).s.run('/topics',{seeds:['上海美食'],image}),{code:'PHONE_TEXT_INPUT_UNSUPPORTED'});
});

test('on MIUI (date_modified empty) the album order follows date_added: the first image is added last',async t=>{
 const phone=publishWorld();
 let added=1796185000;const addedAt=new Map();
 phone.respond=a=>{
  if(a[0]==='content')return [['/storage/emulated/0/Pictures/WeChat/old.jpg',1795092230],...[...addedAt].map(([f,at])=>[f.replace('/sdcard/','/storage/emulated/0/'),at])]
   .map(([f,at],i)=>`Row: ${i} _data=${f}, date_modified=NULL, date_added=${at}`).join('\n');
  return '';
 };
 const command=phone.command.bind(phone);
 phone.command=async args=>{if(args[0]==='push')addedAt.set(args[2],added++);return command(args);};
 const {s}=social(phone);
 const files=images(t,3);
 const remote=await s.pushImages(files);
 assert.deepEqual(remote.map(f=>f.slice(-6)),['_1.jpg','_2.jpg','_3.jpg']);
 assert.ok(addedAt.get(remote[0])>addedAt.get(remote[1])&&addedAt.get(remote[1])>addedAt.get(remote[2]),'image 1 is the newest');
});

test('publish taps the 发笔记 above the keyboard, never the big one under it (P75, 12-03)',async t=>{
 const phone=publishWorld();const tapped=[];
 const {s}=social(phone);const tap=s.adb.tap.bind(s.adb);s.adb.tap=async n=>{if(lbl(n)==='发笔记')tapped.push(n.bounds);return tap(n);};
 assert.deepEqual(await s.run('/publish',{...POST,images:images(t)}),{state:'published'});
 assert.deepEqual(tapped,[SMALL]);
});

test('an editor that stays open after the tap is closed without saving: PUBLISH_NOT_SENT, photos removed, no second tap',async t=>{
 const phone=publishWorld({published:false,stuck:true});const seen=[];
 const {s}=social(phone);s.adb.logIncident=e=>seen.push(e);
 await assert.rejects(s.run('/publish',{...POST,images:images(t)}),e=>e.code==='PUBLISH_NOT_SENT'&&e.scope==='item');
 assert.equal(phone.state.publishTaps,1);
 assert.equal(phone.log.filter(e=>e[0]==='rm').length,2,'photos removed');
 assert.ok(['home','me'].includes(phone.current),'the editor is gone');
 assert.ok(!phone.log.some(e=>e[0]==='tap'&&/存草稿/.test(e[2])));
 const miss=seen.find(e=>e.code==='PUBLISH_NOT_SENT');
 assert.ok(miss&&miss.labels.includes(POST.title),'the last screen is kept');
});

// ---- whose account is restricted (OPPO follow #185, 12-22 08:05) ----------------------
const BANNER='该账号因违反相关社区规则，已被禁言';
const withLabel=(text,when=()=>true)=>f=>when(f)?[...profileScreen(f),node(text,[56,1100,1384,1160])]:profileScreen(f);
const incidents=phone=>{const seen=[];phone.logIncident=e=>seen.push(e);return seen;};
test('a muted creator is refused untapped as an item: no platform signal, no device scope',async()=>{
 const phone=profileWorld({screens:{profile:withLabel(BANNER)}}),seen=incidents(phone);
 await assert.rejects(social(phone).s.run('/follow',{nickname:NICK,read_notes:0}),e=>{
  assert.equal(e.code,'TARGET_ACCOUNT_RESTRICTED');assert.equal(e.scope,'item');assert.equal(e.detail,BANNER);
  const n=normalize(e);assert.equal(n.code,'TARGET_ACCOUNT_RESTRICTED');assert.equal(n.scope,'item');return true;});
 assert.equal(phone.state.followTaps,undefined,'never tapped');
 assert.deepEqual(seen.map(e=>e.kind),['target_restricted']);
});
test('a banner that only shows after the notes were read still stops the tap',async()=>{
 const phone=profileWorld({screens:{profile:withLabel(BANNER,f=>f.state.opened.length>0)}});
 await assert.rejects(social(phone).s.run('/follow',{nickname:NICK,read_notes:1}),{code:'TARGET_ACCOUNT_RESTRICTED',scope:'item'});
 assert.equal(phone.state.followTaps,undefined);
});
test('risk wording already on the profile does not brake us; wording the tap brings up does',async()=>{
 const bio='旧号被禁言了，这是新号';
 assert.equal((await social(profileWorld({screens:{profile:withLabel(bio)}})).s.run('/follow',{nickname:NICK,read_notes:0})).state,'followed');
 for(const extra of ['关注已达上限',bio]){   // a second copy of the same words is new too
  const phone=profileWorld({screens:{profile:withLabel(bio),refused:f=>[...withLabel(bio)(f),node(extra,[400,1500,1040,1600])]}}),seen=incidents(phone);
  phone.state.refuse=true;
  await assert.rejects(social(phone).s.run('/follow',{nickname:NICK,read_notes:0}),{code:'XHS_ACCESS_RESTRICTED',scope:'platform'});
  assert.equal(seen.filter(e=>e.kind==='platform_signal').length,1);
 }
});
test('a DM: the creator\'s own words about a ban are not ours, a new warning is, a muted creator gets none',async()=>{
 const chat=(after)=>f=>[...dmScreen(f),node('我上周被禁言了',[180,300,700,400]),...(after&&f.state.sent?[node(after,[420,1400,1020,1500])]:[])];
 const ok=profileWorld({screens:{dm:chat()}});
 assert.deepEqual(await social(ok).s.run('/dm',{nickname:NICK,message:MESSAGE}),{state:'sent'});
 await assert.rejects(social(profileWorld({screens:{dm:chat('发送过于频繁')}})).s.run('/dm',{nickname:NICK,message:MESSAGE}),{code:'XHS_ACCESS_RESTRICTED',scope:'platform'});
 const muted=profileWorld({screens:{profile:withLabel(BANNER)}});
 await assert.rejects(social(muted).s.run('/dm',{nickname:NICK,message:MESSAGE}),{code:'TARGET_ACCOUNT_RESTRICTED',scope:'item'});
 assert.equal(muted.state.sent,undefined);
});
test('a post: risk wording in our own editor is not an answer to the publish tap, a new warning is',async t=>{
 const title='账号异常怎么办';
 const run=warning=>{
  const phone=publishWorld(),me=phone.screens.me,home=phone.screens.home;
  phone.screens.me=()=>me().map(n=>/^笔记,周末/.test(n['content-desc'])?{...n,'content-desc':'笔记,周末的甜品小记,来自小红薯6AFF255D,0赞，'}:n);
  if(warning)phone.screens.home=f=>f.state.publishTaps?[...clone(load(home)),node(warning,[400,1500,1040,1600])]:clone(load(home));
  const editor=phone.screens.editor;phone.screens.editor=f=>[...editor(f),node(title,[56,900,900,960])];
  return social(phone).s.run('/publish',{...POST,images:images(t)});
 };
 assert.deepEqual(await run(null),{state:'published'});
 await assert.rejects(run('违反社区规范'),{code:'XHS_ACCESS_RESTRICTED',scope:'platform'});
});
