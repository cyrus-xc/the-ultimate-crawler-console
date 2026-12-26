'use strict';
// Redmi (MIUI, English XHS build): failed UI dumps are retried briefly, Back
// is never pressed blindly more than twice, and the follow/profile screens are
// read in English (real dumps in fixtures/xhs-phone-redmi, 2026-12-01).
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const {Store}=require('../service/store');
const {DeviceGateway}=require('../service/device_gateway');
const {makeTransport}=require('../adapters/xhs-phone/consumer');
const {XhsNavigation,searchUserRows,gridNotes,isNoteUi,label}=require('../adapters/xhs-phone/navigation');
const {nodesFromXml}=require('../android/android_adb');
const screen=name=>nodesFromXml(fs.readFileSync(path.join(__dirname,'fixtures','xhs-phone-social',name+'.xml'),'utf8'));
const redmi=name=>nodesFromXml(fs.readFileSync(path.join(__dirname,'fixtures','xhs-phone-redmi',name+'.xml'),'utf8'));
const NICK='小鬼饿了',RED='L11241218';

// ---- English screens ----------------------------------------------------------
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
// A verified account (王宁, 12-05 23:59) shows its title where the rednote ID
// line is; the rest of the header is the same (labels from that night's miss).
const verified=()=>redmi('profile').map(n=>/^rednote ID/.test(n.text||'')?{...n,text:'演员'}:n.text==='IP：Shanghai'?{...n,text:'IP：Liaoning'}:n);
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
// 12-05: follow #78 (王宁, 60万 fans) failed USER_AMBIGUOUS although its follower
// count was known: the English build prints "Fans 277.5k", which went unread.
// 12-05: Redmi DMs 84/85 typed their message and found no 发送: the English
// build says Send (the Chinese dump with only that label changed).
// ---- English inbox and chat (real dumps, Redmi 12-05 19:25 hpc) ---------------
// DM #36 reached 达哥在上海 at 1:18 PM but was recorded DM_SEND_UNCONFIRMED: its
// long bubble fills the row and was read as a centered notice.
const NOW_EN=Date.parse('2026-12-05T11:25:00Z'); // Sat 19:25 Shanghai
const DM36='哈喽，偶然翻到你主页，感觉你分享的调性挺对味的，不浮夸也不做作。我们在上海有餐厅想请博主来免费尝菜，想请你也来一趟，有兴趣吗？';
