'use strict';
// "Free upgrade / Later" in front of the search box: XHS's English update offer, and any other harmless popup
// that hides a control. It is closed while the phone stays in service, and never by what it offers.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {XhsNavigation,overlayIn}=require('../adapters/xhs-phone/navigation');
const {TRIAGE_CODES,FORBIDDEN_BUTTON_RE,isSafeDismissLabel,findSafeDismissNode,validateSafeDismissPoint}=require('../tools/watcher/vision_triage');
const {assertTap}=require('../tools/brain/red_lines');
const {Store}=require('../service/store');
const {createServer}=require('../service/server');
const {Watcher}=require('../tools/watcher/watcher');
const {createHealer}=require('../tools/watcher/self_heal');

const node=(text,extra={})=>({text,package:'com.xingin.xhs',class:'android.widget.TextView',clickable:'true',enabled:'true',center:[540,1200],width:400,height:90,...extra});
const screen=(...labels)=>labels.map((l,i)=>node(l,{center:[540,900+i*150]}));

function phone(views){
 const s={taps:[],commands:[],incidents:[],at:0};
 s.adb={ui:async()=>views[Math.min(s.at++,views.length-1)],tap:async n=>{s.taps.push(n.text);},shell:async(...a)=>{s.commands.push(a.join(' '));return '';},wait:async()=>{},logIncident:e=>s.incidents.push(e)};
 return s;
}

test('the English update offer is answered with "Later" and never installed',async()=>{
 for(const [offer,later] of [[['Free upgrade','Install now'],'Later'],[['New version available','Update now'],'Not now'],[['New version'],'Later'],[['Upgrade now'],'Maybe later']]){
  const p=phone([screen(...offer,later),screen('Notes','Followers')]);
  const nodes=await new XhsNavigation(p.adb,{guard:()=>{},visionDismiss:null}).ui();
  assert.deepEqual(p.taps,[later],offer.join());
  assert.deepEqual(nodes.map(n=>n.text),['Notes','Followers']);
  assert.equal(p.incidents[0].dialog,'xhs_update_prompt');
 }
});
test('an update offer without "Later", or with login, verification or restriction text, is not touched',async()=>{
 for(const labels of [['Free upgrade','Install now'],['Free upgrade','Later','Security Restrictions'],['Update now','Later','Log in'],['New version','Later','安全验证'],['Install now','Later','Your account has been restricted']]){
  const nodes=screen(...labels),p=phone([nodes]);
  assert.equal(await new XhsNavigation(p.adb,{guard:()=>{},visionDismiss:null}).ui(),nodes,labels.join());
  assert.deepEqual(p.taps,[]);
 }
 // Nor is an ordinary note about it: its title is no button.
 const feed=[node('Newer versions of a classic'),node('Later')],p=phone([feed]);
 assert.equal(await new XhsNavigation(p.adb,{guard:()=>{},visionDismiss:null}).ui(),feed);
});
test('overlayIn names the English offer, and nothing beside risk or login text',()=>{
 for(const label of ['Install now','Update now','Free upgrade','立即安装'])assert.equal(overlayIn(screen('Some card',label)),'prompt:'+label);
 for(const risk of ['Security Restrictions','安全验证','Unusual activity','Log in'])assert.equal(overlayIn(screen('Free upgrade','Later',risk)),null,risk);
 assert.equal(overlayIn(screen('Some card','Another card')),null);
});
test('the words a tap may land on, and the codes worth a look',()=>{
 for(const code of ['SEARCH_INPUT_UNAVAILABLE','CONTROL_MISS','UI_BLOCKED','SEARCH_CONTROL_UNAVAILABLE'])assert.ok(TRIAGE_CODES.has(code),code);
 for(const label of ['Later','暂不升级','以后再说','Not now']){assert.ok(isSafeDismissLabel(label),label);assert.doesNotThrow(()=>assertTap(screen('Free upgrade',label),label));}
 for(const label of ['Install now','立即安装','Free upgrade','免流量升级','Update now']){
  assert.match(label,FORBIDDEN_BUTTON_RE);assert.equal(isSafeDismissLabel(label),false);
  assert.throws(()=>assertTap(screen(label,'Later'),label),{code:'RED_LINE_TAP_TARGET'});
  assert.equal(findSafeDismissNode(screen(label,'Later'),label),null);
  // A point named by the model must not land on it either, clickable by itself or by its frame.
  for(const clickable of ['true','false'])assert.equal(validateSafeDismissPoint([node(label,{center:[540,1200],clickable})],[.5,.5],{width:1080,height:2400}),null,label);
 }
});

// ---- the search box ----
const box=(text='')=>node(text,{class:'android.widget.EditText',center:[400,100],width:600,height:60});
const page=text=>[box(text),node('Search',{class:'android.widget.Button',center:[950,100],height:60})];
const entry=()=>[node('Search',{center:[950,100],height:60})];
const popup=()=>screen('Try the new look','x');
function searching(views,visionDismiss){
 const p=phone(views),asked=[];
 const nav=new XhsNavigation(p.adb,{guard:()=>{},writeClipboard:async()=>{},visionDismiss:async(code,nodes)=>{asked.push(code);return visionDismiss(code,nodes);}});
 return {...p,p,nav,asked};
}
test('a popup that covers the search page is closed once, and the search goes on',async()=>{
 const f=searching([entry(),popup(),page(),page('coffee')],async()=>({dismissed:true,nodes:page()}));
 await f.nav.search('coffee',{submit:false});
 assert.deepEqual(f.asked,['SEARCH_INPUT_UNAVAILABLE']);
 assert.equal(f.p.incidents.filter(e=>e.kind==='control_miss').length,1);
 assert.ok(f.p.incidents.some(e=>e.kind==='dialog_dismissed'&&e.dialog==='vision:SEARCH_INPUT_UNAVAILABLE'));
});
test('a popup in front of the search entry is closed, and the entry is looked for again',async()=>{
 const cover=[node('Discover'),...popup()];
 const f=searching([cover,cover,page(),page(),page('coffee')],async()=>({dismissed:true,nodes:entry()}));
 await f.nav.search('coffee',{submit:false});
 assert.deepEqual(f.asked,['SEARCH_CONTROL_UNAVAILABLE']);
});
test('one look for one search: when it does not help, the search fails as before',async()=>{
 for(const answer of [null,{dismissed:false},{dismissed:true,nodes:popup()}]){
  const f=searching([entry(),popup()],async()=>answer);
  await assert.rejects(f.nav.search('coffee'),{code:'SEARCH_INPUT_UNAVAILABLE'});
  assert.equal(f.asked.length,1);
 }
 // Two looks for one job of the phone are the end of it, whatever asks.
 const f=searching([popup()],async()=>null);f.nav.visionAttempts=2;
 await assert.rejects(f.nav.search('coffee'),{code:'SEARCH_CONTROL_UNAVAILABLE'});assert.deepEqual(f.asked,[]);
});
test('no look at a page we know, and none at a login or a restriction; a captcha it finds stops the phone',async()=>{
 const profile=screen('Notes','Followers','rednote ID: 123');
 const feed=[1,2].map(i=>node('',{'content-desc':`Note, title ${i}, from someone, 12 likes`}));
 for(const known of [profile,[...feed,node('Discover')],[...screen('Try this'),node('Log in')],screen('Security Restrictions','Later')]){
  const f=searching([known],async()=>assert.fail('looked at '+known.map(n=>n.text)));
  await assert.rejects(f.nav.search('coffee'),{code:'SEARCH_CONTROL_UNAVAILABLE'});
 }
 const f=searching([entry(),popup()],async()=>({class:'security_captcha',dismissed:false}));
 await assert.rejects(f.nav.search('coffee'),{code:'VERIFICATION_REQUIRED'});
});

// ---- the watcher's look, on a phone in service ----
const REDMI='android:7e9c701e';
async function watching(t,{triage={class:'harmless_popup',dismiss_label:'Later',dismiss_box:null,reason:'update offer'}}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'control-miss-')),runtime=path.join(root,'runtime');fs.mkdirSync(runtime);
 let now=Date.UTC(2026,11,24,4);const store=new Store(path.join(runtime,'queue.db'),{now:()=>now}),token='fixture-control-miss-credential-000';
 store.register({id:REDMI,kind:'android',serial:'7e9c701e',capabilities:[{platform:'xiaohongshu',operation:'search.posts'}]});
 const server=createServer({store,token});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 const w=new Watcher({runtime,now:()=>now,service:{url:base,token},env:{FEISHU_QUIET_HOURS:'off'},fetchImpl:async(url,o)=>url.startsWith(base)?fetch(url,o):{ok:true,json:async()=>({})}});
 const s={nodes:screen('Free upgrade','Install now','Later'),taps:[],looks:[],owners:[]};
 w.visionTriage=async(device,code)=>{s.looks.push(code);return triage;};
 w.healer=createHealer(w,{standbys:()=>[],sleep:async()=>{},inspect:async()=>({status:'ok',screen_class:'popup',subject:'harmless_popup'}),
  screen:()=>({serial:'7e9c701e',ui:async()=>s.nodes,tap:async n=>{s.owners.push(store.devices()[0].owner);s.taps.push(n.text);s.nodes=screen('Discover');},shell:async()=>'',wait:async()=>{}})});
 w.newEvents();
 t.after(async()=>{w._brain?.close();w.db.close();await new Promise(r=>server.close(r));store.close();fs.rmSync(root,{recursive:true,force:true});});
 const device=()=>w.db.prepare('SELECT * FROM devices WHERE id=?').get(REDMI);
 return {w,store,s,device,now:()=>now,pass:ms=>{now+=ms;},look:(code='SEARCH_INPUT_UNAVAILABLE')=>w.triageControlMiss(device(),code,now)};
}
test('a control miss on a phone in service closes the popup under a lease, and the phone stays in service',async t=>{
 const f=await watching(t);
 f.store.event(null,'device.incident',{device_id:REDMI,kind:'control_miss',role:'search.input',reason:'SEARCH_INPUT_UNAVAILABLE',nodes:[]});
 f.pass(60000);await f.w.incidents(f.now());
 assert.deepEqual([f.s.looks,f.s.taps],[['SEARCH_INPUT_UNAVAILABLE'],['Later']]);
 assert.match(f.s.owners[0],/brain-playbook/);assert.equal(f.device().health,'ready');assert.equal(f.store.devices()[0].owner,null);
 // The same phone again within 20 minutes is the same popup: no second look.
 assert.equal(await f.look(),null);f.pass(21*60000);
 await f.look('SOME_LOCATOR_CODE');assert.equal(f.s.looks.at(-1),'CONTROL_MISS');
});
test('the red lines decide the tap: a login screen, a forbidden button and a running item are left alone',async t=>{
 const f=await watching(t);
 f.s.nodes=screen('Free upgrade','Later','Log in');
 assert.deepEqual((await f.look()).dismissal,{action:'playbook',dismissed:false,guard_blocked:'auth_or_risk_node'});
 f.pass(21*60000);f.s.nodes=screen('Free upgrade','Later');
 const lease=f.store.externalLease(REDMI,'work');
 assert.equal((await f.look()).dismissal.dismissed,false);
 f.store.releaseExternal(lease);assert.deepEqual(f.s.taps,[]);
 const g=await watching(t,{triage:{class:'harmless_popup',dismiss_label:'Install now',dismiss_box:null,reason:'x'}});
 assert.equal((await g.look()).dismissal.dismissed,false);assert.deepEqual(g.s.taps,[]);
 for(const cls of ['security_captcha','normal_page']){const h=await watching(t,{triage:{class:cls,dismiss_label:null,dismiss_box:null}});assert.equal((await h.look()).dismissal,null);assert.deepEqual(h.s.taps,[]);}
});
test('no look at a phone that is gone, isolated or waits for a person, and four looks an hour at most',async t=>{
 const f=await watching(t);
 for(const set of ["health='disconnected'","quarantined=1","faults='{\"xiaohongshu\":\"LOGIN_REQUIRED\"}'"]){
  f.store.db.prepare(`UPDATE devices SET ${set}`).run();assert.equal(await f.look(),null,set);
  f.store.db.prepare("UPDATE devices SET health='ready',quarantined=0,faults='{}'").run();
 }
 assert.deepEqual(f.s.looks,[]);
 for(let i=0;i<6;i++)await f.w.triageControlMiss({...f.device(),id:'android:p'+i},'CONTROL_MISS',f.now());
 assert.equal(f.s.looks.length,4);
});
