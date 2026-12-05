'use strict';
// Redmi (MIUI, English XHS build): failed UI dumps are retried briefly, Back
// is never pressed blindly more than twice, and the follow/profile screens are
// read in English (real dumps in fixtures/xhs-phone-redmi, 2026-12-01).
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const {Store}=require('../service/store');
const {DeviceGateway}=require('../service/device_gateway');
const {makeTransport}=require('../adapters/xhs-phone/consumer');
const {XhsSocial,parsers}=require('../adapters/xhs-phone/social');
const {XhsNavigation,searchUserRows,gridNotes,isNoteUi,label}=require('../adapters/xhs-phone/navigation');
const {nodesFromXml}=require('../android/android_adb');
const screen=name=>nodesFromXml(fs.readFileSync(path.join(__dirname,'fixtures','xhs-phone-social',name+'.xml'),'utf8'));
const redmi=name=>nodesFromXml(fs.readFileSync(path.join(__dirname,'fixtures','xhs-phone-redmi',name+'.xml'),'utf8'));
const NICK='小鬼饿了',RED='L11241218';

// ---- English screens ----------------------------------------------------------
test('English search: four namesakes on Users, told apart only by rednote ID',()=>{
 const rows=searchUserRows(redmi('search_users'),NICK);
 assert.equal(rows.length,4,'the query box and 小鬼饿了🧀 / 小鬼又饿了 are not namesakes');
 assert.deepEqual(rows.filter(r=>r.redId===RED).map(r=>label(r.node)),[NICK]);
 assert.ok(rows.every(r=>r.redId));
});
test('English profile, grid and note are recognised',()=>{
 const p=redmi('profile');
 assert.equal(parsers.isProfile(p),true);
 assert.equal(parsers.followState(p).state,'not_followed');
 assert.equal(parsers.followState(p).node.bounds,'[33,1214][474,1302]','the Follow on the Message row, not the Following count');
 assert.equal(parsers.onProfile(redmi('profile_grid'),NICK),true,'a video-only grid still names its author');
 assert.equal(parsers.isNote(redmi('note_video')),true);assert.equal(isNoteUi(redmi('note_video')),true);
 assert.deepEqual(gridNotes(redmi('profile_grid')),[],'videos are never opened');
});

// A Redmi that searches through XHS's search link, on the English screens.
function englishPhone({profile=redmi('profile')}={}){
 const s={at:'video',log:[]};
 const followed=profile.map(n=>n.text==='Follow'&&n.bounds==='[200,1231][308,1286]'?{...n,text:'Following'}:n);
 const screens={video:redmi('note_video'),search_all:redmi('search_all'),search_users:redmi('search_users'),profile,followed};
 const adb={serial:'7e9c701e',wait:async()=>{},ui:async()=>screens[s.at],
  shell:async(...a)=>{const c=a.join(' ');s.log.push(['shell',c]);if(c.includes('xhsdiscover://search/result'))s.at='search_all';return '';},
  tap:async n=>{s.log.push(['tap',s.at,label(n)||n.bounds]);
   // The Users tab is tapped through its ActionBar$Tab container.
   if(s.at==='search_all'&&(label(n)==='Users'||n.bounds==='[169,239][338,360]'))s.at='search_users';
   else if(s.at==='search_users'&&label(n)===NICK)s.at=n.center[1]<460?'profile':'wrong_user';
   else if(s.at==='profile'&&n.bounds==='[33,1214][474,1302]')s.at='followed';}};
 const social=new XhsSocial(adb,{guard:()=>{},random:()=>.5,sleep:async()=>{},searchInput:'deeplink',identify:()=>({nickname:NICK,redId:RED})});
 return {s,social};
}
test('follow on the English Redmi taps only the row with its rednote ID, then Follow once',async()=>{
 const {s,social}=englishPhone();
 const r=await social.run('/follow',{nickname:NICK,user_id:'5be78c86d7af4c00018b6b3d',read_notes:0});
 assert.deepEqual(r,{state:'followed',notes_read:0,red_id:'L11241218'});
 const taps=s.log.filter(e=>e[0]==='tap');
 assert.deepEqual(taps.map(e=>e[1]),['search_all','search_users','profile']);
 assert.equal(s.log.some(e=>e[1]==='input keyevent 4'),false,'search link: no way back home needed');
});
// A verified account (王宁, 12-05 23:59) shows its title where the rednote ID
// line is; the rest of the header is the same (labels from that night's miss).
const verified=()=>redmi('profile').map(n=>/^rednote ID/.test(n.text||'')?{...n,text:'演员'}:n.text==='IP：Shanghai'?{...n,text:'IP：Liaoning'}:n);
test('a verified profile without a rednote ID line is still a profile',()=>{
 const p=verified();
 assert.equal(parsers.isProfile(p),true);
 assert.equal(parsers.onProfile(p,NICK),true);
 assert.equal(parsers.isProfile(redmi('search_users')),false,'the Users list carries IDs but is no profile');
});
test('follow reaches a verified profile from the row with its rednote ID',async()=>{
 const {s,social}=englishPhone({profile:verified()});
 const r=await social.run('/follow',{nickname:NICK,user_id:'5be78c86d7af4c00018b6b3d',read_notes:0});
 assert.deepEqual(r,{state:'followed',notes_read:0});
 assert.deepEqual(s.log.filter(e=>e[0]==='tap').map(e=>e[1]),['search_all','search_users','profile']);
});
test('without a known rednote ID, namesakes stop the follow before any user is tapped',async()=>{
 const {s,social}=englishPhone();social.identify=()=>null;
 await assert.rejects(social.run('/follow',{nickname:NICK,user_id:'5be78c86d7af4c00018b6b3d',read_notes:0}),{code:'USER_AMBIGUOUS',scope:'item'});
 assert.equal(s.log.some(e=>e[0]==='tap'&&e[1]==='search_users'),false);
});
test('a profile showing another rednote ID is left before Follow',async()=>{
 const other=redmi('profile').map(n=>/^rednote ID/.test(n.text||'')?{...n,text:'rednote ID: 766600444'}:n);
 const {s,social}=englishPhone({profile:other});
 await assert.rejects(social.run('/follow',{nickname:NICK,user_id:'5be78c86d7af4c00018b6b3d',read_notes:0}),{code:'PROFILE_IDENTITY_MISMATCH'});
 assert.equal(s.log.some(e=>e[0]==='tap'&&e[1]==='profile'),false);
});
test('the Q3 search path works on the English Redmi screens',async()=>{
 const s={at:'video',taps:[]};
 const screens={video:redmi('note_video'),search_all:redmi('search_all'),search_users:redmi('search_users'),profile:redmi('profile')};
 const adb={serial:'R',wait:async()=>{},ui:async()=>screens[s.at],
  shell:async(...a)=>{if(a.join(' ').includes('xhsdiscover://search/result'))s.at='search_all';return '';},
  tap:async n=>{s.taps.push(label(n));if(label(n)==='Users')s.at='search_users';else if(s.at==='search_users'&&label(n)===NICK)s.at=n.center[1]<460?'profile':'wrong';}};
 const nav=new XhsNavigation(adb,{guard:()=>{},searchInput:'deeplink',random:()=>.5});
 assert.equal(await nav.openProfileBySearch('5be78c86d7af4c00018b6b3d',{nickname:NICK,redId:RED}),true);
 assert.deepEqual(s.taps,['Users',NICK]);assert.equal(s.at,'profile');
});

// Real transport -> gateway chain; only adb is a shell script.
function transport(t,{dumpFailures=0,inputFails=false}={}){
 const store=new Store();store.register({id:'phone',kind:'android',serial:'REDMI'});
 const lease=store.externalLease('phone','redmi-test'),commands=[],incidents=[];let dumps=0;
 const gateway=new DeviceGateway(store,{spawnProcess:(_exe,args,options)=>{
  const command=args.slice(2);commands.push(command.join(' '));
  let script='exit 0';
  // The gateway passes the shell command line as one argument.
  if(command[1].startsWith("'uiautomator' 'dump'"))script=dumps++<dumpFailures?'echo "ERROR: could not get idle state." >&2; exit 1':'exit 0';
  else if(command[1].startsWith("'input'")&&inputFails)script='exit 1';
  return spawn('/bin/sh',['-c',script],options);
 },inputLog:(_id,event)=>incidents.push(event)});
 const adb=makeTransport({store,gateway,claim:{device_id:'phone',lease},context:{guard(){},random:()=>0}});
 adb.wait=async()=>{};
 t.after(async()=>{await gateway.drain(lease);store.releaseExternal(lease);await gateway.close();store.close();});
 return {adb,commands,incidents};
}
test('a UI dump that fails while a video plays is tried again, up to three times',async t=>{
 const f=transport(t,{dumpFailures:2});
 await f.adb.shell('uiautomator','dump','/sdcard/handygadgets-ui.xml');
 assert.equal(f.commands.filter(c=>c.includes('uiautomator')).length,3);
 assert.deepEqual(f.incidents.filter(e=>e.kind==='ui_dump_retry').map(e=>[e.kind,e.attempt]),[['ui_dump_retry',1],['ui_dump_retry',2]]);
 const g=transport(t,{dumpFailures:5});
 await assert.rejects(g.adb.shell('uiautomator','dump','/sdcard/handygadgets-ui.xml'),{code:'ADB_COMMAND_FAILED'});
 assert.equal(g.commands.filter(c=>c.includes('uiautomator')).length,3,'then it fails as before');
});
test('a failed input is never repeated',async t=>{
 const f=transport(t,{inputFails:true});
 await assert.rejects(f.adb.shell('input','tap','10','10'),{code:'ADB_COMMAND_FAILED'});
 assert.equal(f.commands.filter(c=>c.includes('input')).length,1);
});
test('returnHome presses Back at most twice, then closes and reopens XHS once',async()=>{
 let at='profile';const shells=[];
 const adb={ui:async()=>at==='home'?screen('home_feed'):screen('profile'),tap:async()=>{},wait:async()=>{},
  shell:async(...a)=>{const c=a.join(' ');shells.push(c);if(c==='am force-stop com.xingin.xhs')at='closed';if(c.startsWith('monkey')&&at==='closed')at='home';return '';}};
 const social=new XhsSocial(adb,{guard:()=>{},random:()=>.5,sleep:async()=>{}});
 await social.returnHome();
 assert.equal(shells.filter(c=>c==='input keyevent 4').length,2);
 assert.equal(shells.filter(c=>c==='am force-stop com.xingin.xhs').length,1);
 assert.equal(at,'home');
});

test('a follow not seen on the profile is reported with what was on screen, and never tapped twice',async()=>{
 const {s,social}=englishPhone();
 let shown=0;const ui=social.nav.ui.bind(social.nav);
 // After the tap the profile stays hidden behind something else.
 social.nav.ui=async()=>{const n=await ui();if(s.at==='followed'){shown++;return redmi('note_video');}return n;};
 await assert.rejects(social.run('/follow',{nickname:NICK,user_id:'5be78c86d7af4c00018b6b3d',read_notes:0}),
  e=>e.code==='FOLLOW_UNCONFIRMED'&&e.scope==='item'&&/Say something/.test(e.detail));
 assert.equal(shown,6,'six looks');
 assert.equal(s.log.filter(e=>e[0]==='tap'&&e[1]==='profile').length,1,'one tap only');
});
test('a follow confirmed late is still a follow',async()=>{
 const {s,social}=englishPhone();
 let looks=0;const ui=social.nav.ui.bind(social.nav);
 social.nav.ui=async()=>{const n=await ui();if(s.at==='followed'&&++looks<5)return redmi('note_video');return n;};
 assert.deepEqual(await social.run('/follow',{nickname:NICK,user_id:'5be78c86d7af4c00018b6b3d',read_notes:0}),{state:'followed',notes_read:0,red_id:'L11241218'});
});
test("the real followed screens read as followed: profile row and Users tab",()=>{
 const p=redmi("profile_followed");
 assert.equal(parsers.isProfile(p),true);
 assert.equal(parsers.followState(p).state,"followed");
 const row=searchUserRows(redmi("search_users_followed"),NICK).find(r=>r.redId===RED);
 assert.ok(row);
});

// 12-05: follow #78 (王宁, 60万 fans) failed USER_AMBIGUOUS although its follower
// count was known: the English build prints "Fans 277.5k", which went unread.
test('English search rows carry the follower count',()=>{
 const {fansCount}=require('../adapters/xhs-phone/navigation');
 const rows=searchUserRows(redmi('search_users'),NICK);
 assert.ok(rows.some(r=>r.fans===277500),JSON.stringify(rows.map(r=>r.fans)));
 assert.equal(fansCount('粉丝 1.1万'),11000);assert.equal(fansCount('Fans 277.5k'),277500);
 assert.equal(fansCount('Fans 1.2m'),1200000);assert.equal(fansCount('Fans 14'),14);
});
// 12-05: Redmi DMs 84/85 typed their message and found no 发送: the English
// build says Send (the Chinese dump with only that label changed).
test('English chat: the Send button is found',()=>{
 const xml=fs.readFileSync(path.join(__dirname,'fixtures','xhs-phone-social','dm_typed.xml'),'utf8');
 assert.ok(xml.includes('text="发送"'));
 assert.equal(parsers.sendButton(nodesFromXml(xml.replace(/text="发送"/g,'text="Send"'))).bounds,'[1223,1809][1365,1929]');
});

// ---- English inbox and chat (real dumps, Redmi 12-05 19:25 hpc) ---------------
// DM #36 reached 达哥在上海 at 1:18 PM but was recorded DM_SEND_UNCONFIRMED: its
// long bubble fills the row and was read as a centered notice.
const NOW_EN=Date.parse('2026-12-05T11:25:00Z'); // Sat 19:25 Shanghai
const DM36='哈喽，偶然翻到你主页，感觉你分享的调性挺对味的，不浮夸也不做作。我们在上海有餐厅想请博主来免费尝菜，想请你也来一趟，有兴趣吗？';
test('English inbox: header buttons, thread rows, the unread dot and English times',()=>{
 const nodes=redmi('inbox');
 assert.equal(parsers.isInbox(nodes),true);
 const threads=parsers.inboxThreads(nodes,NOW_EN).map(({_row,...t})=>t);
 assert.deepEqual(threads.map(t=>[t.nickname,t.unread,t.at_text,new Date(t.at).toISOString()]),[
  ['达哥在上海',0,'1:18 PM','2026-12-05T05:18:00.000Z'],
  ['Event notifications',1,'Tue','2026-11-30T16:00:00.000Z']]);
 assert.ok(DM36.startsWith(threads[0].last_text.replace(/…$/,'')),'the last line is our message');
 assert.equal(parsers.isInbox(redmi('home_unread')),false);
});
test('English chat: our long message beside our avatar reads as sent, theirs as received',()=>{
 const nodes=redmi('chat_sent');
 assert.equal(parsers.isChat(nodes,'达哥在上海'),true);
 assert.deepEqual(parsers.chatMessages(nodes,NOW_EN),[{dir:'out',text:DM36,at:Date.parse('2026-12-05T05:18:00Z')}]);
 assert.equal(parsers.inChat(nodes,DM36),true,'a retry sees it and does not send again');
 assert.equal(parsers.inChat(nodes,'另一条消息'),false);
 // The same bubble with the avatar moved to the left edge is theirs.
 const theirs=nodes.map(n=>n.bounds==='[937,327][1036,426]'?{...n,bounds:'[44,327][143,426]',center:[93,376]}:n);
 assert.deepEqual(parsers.chatMessages(theirs,NOW_EN).map(m=>m.dir),['in']);
 // Without any avatar a centered text stays a notice, but a retry still sees it.
 const bare=nodes.filter(n=>n.bounds!=='[937,327][1036,426]');
 assert.deepEqual(parsers.chatMessages(bare,NOW_EN),[]);
 assert.equal(parsers.inChat(bare,DM36),true);
});
test('English times resolve in Shanghai time',()=>{
 const at=t=>new Date(parsers.parseXhsTime(t,NOW_EN)).toISOString();
 assert.equal(at('1:18 PM'),'2026-12-05T05:18:00.000Z');
 assert.equal(at('12:05 AM'),'2026-12-04T16:05:00.000Z','12 AM is midnight');
 assert.equal(at('12:30 PM'),'2026-12-05T04:30:00.000Z','12 PM is noon');
 assert.equal(at('Yesterday 9:10 PM'),'2026-12-04T13:10:00.000Z');
 assert.equal(at('Yesterday'),'2026-12-03T16:00:00.000Z');
 assert.equal(at('Sat'),'2026-11-27T16:00:00.000Z','the same weekday is a week ago');
 assert.equal(at('Just now'),'2026-12-05T11:25:00.000Z');
 assert.equal(at('5m ago'),'2026-12-05T11:20:00.000Z');
 assert.equal(at('2h ago'),'2026-12-05T09:25:00.000Z');
 assert.equal(at('2d ago'),'2026-12-03T11:25:00.000Z');
 assert.equal(at('12-01 1:18 PM'),'2026-12-01T05:18:00.000Z');
 assert.equal(at('14:03'),'2026-12-05T06:03:00.000Z','the 24-hour clock still reads');
 assert.equal(parsers.parseXhsTime('Trending',NOW_EN),null);
});
test('/inbox on the English Redmi taps the "MessagesUnread" tab and reads the threads',async()=>{
 const s={at:'home',log:[]};
 const screens={home:redmi('home_unread'),inbox:redmi('inbox')};
 const adb={serial:'7e9c701e',wait:async()=>{},ui:async()=>screens[s.at],
  shell:async(...a)=>{s.log.push(['shell',a.join(' ')]);return '';},
  tap:async n=>{s.log.push(['tap',s.at,label(n)||n.bounds]);if(s.at==='home'&&n['content-desc']==='MessagesUnread')s.at='inbox';}};
 const social=new XhsSocial(adb,{guard:()=>{},random:()=>.5,sleep:async()=>{},now:()=>NOW_EN});
 const r=await social.run('/inbox',{max_scrolls:0});
 assert.deepEqual(r.threads.map(t=>[t.nickname,t.unread]),[['达哥在上海',0],['Event notifications',1]]);
 assert.deepEqual(s.log.filter(e=>e[0]==='tap').map(e=>e[1]+':'+e[2]),['home:MessagesUnread']);
});
