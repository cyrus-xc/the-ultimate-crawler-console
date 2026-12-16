'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {XhsNavigation}=require('../adapters/xhs-phone/navigation');
const node=(text,kind='android.widget.TextView')=>({text,class:kind,center:[20,30]});
const quickGeneral=()=>({...node('综合'),center:[20,5],selected:'true'});
test('obfuscated resource IDs do not prevent label-driven search input',async()=>{
 const submit=()=>node('搜索','android.widget.Button');const views=[[node('搜索')],[node('','android.widget.EditText'),submit()],[node('旧词','android.widget.EditText'),submit()],[node('咖啡','android.widget.EditText'),submit()]];const commands=[];let guards=0,clipboard;
 const adb={ui:async()=>views.shift(),shell:async(...a)=>commands.push(a),tap:async n=>commands.push(['tap',n.text]),wait:async()=>{}};
 const nav=new XhsNavigation(adb,{guard:()=>{guards++;},writeClipboard:async(a,value)=>{clipboard=value;}});await nav.search('咖啡');
 assert.equal(clipboard,'咖啡');assert.deepEqual(commands.at(-1),['input','keyevent','66']);assert.ok(guards>5);
});
test('ambiguous search controls stop rather than using a guessed coordinate',async()=>{
 const nav=new XhsNavigation({shell:async()=>{},ui:async()=>[node('搜索'),node('搜索')]},{guard:()=>{}});
 await assert.rejects(nav.search('coffee'),{code:'SEARCH_CONTROL_UNAVAILABLE'});
});
test('all five supported sort labels can be selected without changing semantics',async()=>{
 const {SORT_LABELS}=require('../adapters/xhs-phone/navigation');
 for(const [sort,label] of Object.entries(SORT_LABELS)){
  let tapped;const nav=new XhsNavigation({shell:async()=>{},ui:async()=>[quickGeneral(),node(label),node('重置'),...(label==='最多点赞'?[]:[node('最多点赞')])],tap:async n=>{tapped=n.text;},wait:async()=>{}},{guard:()=>{}});
  await nav.sort(sort);assert.equal(tapped,label);
 }
});
test('missing sort option is explicit and no alternate sort is selected',async()=>{
 let taps=0;const nav=new XhsNavigation({shell:async()=>{},ui:async()=>[quickGeneral(),node('综合'),node('重置'),node('最多点赞')],tap:async()=>{taps++;},wait:async()=>{}},{guard:()=>{}});
 await assert.rejects(nav.sort('collect_descending'),{code:'SORT_OPTION_UNAVAILABLE'});assert.equal(taps,1);
});
test('lost device lease prevents input',async()=>{
 let inputs=0;const nav=new XhsNavigation({shell:async()=>{inputs++;}},{guard:()=>{throw Object.assign(new Error('lost'),{code:'LEASE_LOST'});}});
 await assert.rejects(nav.openNote('a'.repeat(24)),{code:'LEASE_LOST'});assert.equal(inputs,0);
});

test('latest shortcut is bypassed in favor of chronological menu sort',async()=>{
 const shortcut=node('最新');shortcut.center=[20,10];const menu=node('最新');menu.center=[20,80];
 const anchor=node('最多点赞');anchor.center=[80,80];
 const reset=node('重置');reset.center=[50,120];const closed=[node('全部'),shortcut,quickGeneral()];const views=[closed,[menu,anchor,reset,quickGeneral()],[menu,anchor,reset,quickGeneral()],closed];const taps=[];
 const nav=new XhsNavigation({ui:async()=>views.shift(),tap:async n=>taps.push(n),wait:async()=>{}},{guard:()=>{}});
 await nav.sort('time_descending');assert.equal(taps[0].text,'全部');assert.equal(taps[1],reset);assert.equal(taps[2],menu);
});
test('query control is re-resolved if first tap only dismisses a filter sheet',async()=>{
 const control=(text,x)=>({...node(text),center:[x,30],height:20,clickable:'true'});
 const query=control('旧词',50);const tree=[control('返回',10),query,control('全部删除',80),control('搜索',100)];
 const views=[tree,tree,[node('','android.widget.EditText'),node('搜索','android.widget.Button')],[node('','android.widget.EditText'),node('搜索','android.widget.Button')],[node('咖啡','android.widget.EditText'),node('搜索','android.widget.Button')]];
 const taps=[];const nav=new XhsNavigation({ui:async()=>views.shift(),shell:async()=>{},tap:async n=>taps.push(n),wait:async()=>{}},{guard:()=>{},writeClipboard:async()=>{}});
 await nav.search('咖啡');assert.equal(taps[0],query);assert.equal(taps[1],query);
});
// OPPO 12-06 14:06: a profile read left XHS on another user's profile; its
// notes-row 搜索 (搜索ta的笔记) was taken for the global search entry.
test('a profile page own notes search is passed by with Back, never tapped',async()=>{
 const row=(text,x)=>({...node(text),center:[x,384],height:40});
 const profile=[node('个人页头图'),node('发私信'),row('已选定笔记',135),row('笔记',135),{...row('搜索',1342),class:'android.widget.ImageView',clickable:'true'}];
 const views=[profile,[node('搜索')],[node('','android.widget.EditText'),node('搜索','android.widget.Button')],[node('','android.widget.EditText'),node('搜索','android.widget.Button')],[node('咖啡','android.widget.EditText'),node('搜索','android.widget.Button')]],commands=[],taps=[];
 const nav=new XhsNavigation({ui:async()=>views.shift(),shell:async(...a)=>commands.push(a),tap:async n=>taps.push(n),wait:async()=>{}},{guard:()=>{},writeClipboard:async()=>{}});
 await nav.search('咖啡');
 assert.ok(commands.some(a=>a.join(' ')==='input keyevent 4'));
 assert.ok(!taps.some(n=>n.center?.[1]===384),'the profile notes search was tapped');
});
// Redmi 12-13 11:16 and 12-16 22:15: a profile read drawn to the search path
// sat on a profile screen whose only 搜索 belongs to the notes tab row, backed
// out 4 times and stopped the phone with SEARCH_CONTROL_UNAVAILABLE (scope
// device) although the profile link was right there as the fallback.
test('a profile read drawn to the search path falls back when the search entry is not there',async()=>{
 const row=(text,x)=>({...node(text),center:[x,384],height:40});
 const profile=[node('个人页头图'),node('发私信'),row('已选定笔记',135),row('笔记',135),{...row('搜索',1342),class:'android.widget.ImageView',clickable:'true'}];
 const commands=[];
 const nav=new XhsNavigation({ui:async()=>profile,shell:async(...a)=>commands.push(a.join(' ')),tap:async()=>{},wait:async()=>{}},{guard:()=>{},writeClipboard:async()=>{}});
 assert.equal(await nav.openProfileBySearch('a'.repeat(24),{nickname:'一条司康',redId:'5567975693'}),false,'the caller uses the profile link');
 assert.ok(!commands.some(c=>c.startsWith('input tap')),'nothing is tapped on a screen with no search entry');
 // The typed search box that never appears is the same miss.
 const stale=[node('搜索')];
 const nav2=new XhsNavigation({ui:async()=>stale,shell:async()=>{},tap:async()=>{},wait:async()=>{}},{guard:()=>{},writeClipboard:async()=>{}});
 assert.equal(await nav2.openProfileBySearch('a'.repeat(24),{nickname:'一条司康',redId:'5567975693'}),false);
 // Any other navigation fault still stops the read instead of being swallowed.
 const nav3=new XhsNavigation({ui:async()=>profile,shell:async()=>{},tap:async()=>{},wait:async()=>{}},{guard:()=>{},writeClipboard:async()=>{}});
 nav3.search=async()=>{throw Object.assign(Error('blocked'),{code:'UI_BLOCKED_BY_OVERLAY'});};
 await assert.rejects(nav3.openProfileBySearch('a'.repeat(24),{nickname:'一条司康',redId:'5567975693'}),{code:'UI_BLOCKED_BY_OVERLAY'});
});
test('search returns from a previous detail by normal Back navigation',async()=>{
 const views=[[node('A previous post')],[node('搜索')],[node('','android.widget.EditText'),node('搜索','android.widget.Button')],[node('','android.widget.EditText'),node('搜索','android.widget.Button')],[node('咖啡','android.widget.EditText'),node('搜索','android.widget.Button')]],commands=[];
 const nav=new XhsNavigation({ui:async()=>views.shift(),shell:async(...a)=>commands.push(a),tap:async()=>{},wait:async()=>{}},{guard:()=>{},writeClipboard:async()=>{}});
 await nav.search('咖啡');assert.ok(commands.some(a=>a.join(' ')==='input keyevent 4'));
});
test('profile entry waits for the first response without sending any gesture',async()=>{
 let waits=0;
 const nav=new XhsNavigation({
  wait:async()=>{waits++;},
  shell:async()=>assert.fail('waiting for the profile must never send input'),
  ui:async()=>assert.fail('waiting for the profile must never inspect the grid'),
 },{guard:()=>{}});
 await nav.waitForProfileFirstPage(()=>waits===2);
 assert.equal(waits,2);
 waits=0;
 await assert.rejects(nav.waitForProfileFirstPage(()=>false),{code:'PHONE_FIRST_PAGE_UNOBSERVED'});
 assert.equal(waits,8);
});

test('page navigation stops at the first observed response instead of blind multi-swipes',async()=>{
 const nav=new XhsNavigation({}, {guard:()=>{}});let swipes=0;nav.swipe=async direction=>{assert.equal(direction,1);swipes++;};await nav.nextPage(()=>swipes===3);assert.equal(swipes,3);
 swipes=0;await assert.rejects(nav.nextPage(()=>false),{code:'PHONE_PAGE_RESPONSE_UNOBSERVED'});assert.equal(swipes,12);
});

test('profile restore uses the exact target deep link and checks profile UI before swiping',async()=>{
 const commands=[],views=[[node('首页')],[node('笔记'),node('粉丝')]];
 const nav=new XhsNavigation({shell:async(...a)=>commands.push(a),ui:async()=>views.shift(),wait:async()=>{}},{guard:()=>{}});
 await nav.restoreProfile('a'.repeat(24));assert.equal(commands[0][5],'xhsdiscover://user/'+ 'a'.repeat(24));
 const wrong=new XhsNavigation({shell:async()=>{},ui:async()=>[node('首页'),node('发现')],wait:async()=>{}},{guard:()=>{}});
 await assert.rejects(wrong.restoreProfile('a'.repeat(24)),{code:'PROFILE_RESTORE_UNCONFIRMED'});
});
test('restored profile replay has an explicit swipe bound and stops before touching on ready',async()=>{
 const nav=new XhsNavigation({}, {guard:()=>{}});let swipes=0;nav.swipe=async()=>{swipes++;};
 await nav.nextPage(()=>true,{maxSwipes:24});assert.equal(swipes,0);
 await assert.rejects(nav.nextPage(()=>false,{maxSwipes:24}),{code:'PHONE_PAGE_RESPONSE_UNOBSERVED'});assert.equal(swipes,24);
 await assert.rejects(nav.nextPage(()=>false,{maxSwipes:121}),{code:'INVALID_PAGE_SWIPE_LIMIT'});
});
const oplusWarning=()=>[
 {...node('“小红书”异常'),'package':'com.oplus.battery'},
 {...node('“小红书”运行异常，建议前往软件商店更新至最新版本。'),'package':'com.oplus.battery'},
 {...node('取消','android.widget.Button'),'package':'com.oplus.battery',clickable:'true',enabled:'true'},
 {...node('更新','android.widget.Button'),'package':'com.oplus.battery',clickable:'true',enabled:'true'},
];
test('known OnePlus XHS abnormal warning is cancelled and UI is read again',async()=>{
 const views=[oplusWarning(),[node('笔记'),node('粉丝')]],taps=[];
 const nav=new XhsNavigation({ui:async()=>views.shift(),tap:async n=>taps.push(n),wait:async()=>{}},{guard:()=>{}});
 assert.deepEqual((await nav.ui()).map(n=>n.text),['笔记','粉丝']);assert.equal(taps.length,1);assert.equal(taps[0].text,'取消');
});
test('OnePlus warning handler never accepts other packages, apps, or generic update dialogs',async()=>{
 for(const mutate of [ns=>ns.map(n=>({...n,package:'other.package'})),ns=>ns.map(n=>({...n,text:n.text.replaceAll('小红书','其他应用')})),ns=>ns.filter(n=>!n.text.includes('运行异常'))]){
  const nodes=mutate(oplusWarning()),taps=[];
  const nav=new XhsNavigation({ui:async()=>nodes,tap:async n=>taps.push(n),wait:async()=>{}},{guard:()=>{}});
  assert.equal(await nav.ui(),nodes);assert.equal(taps.length,0);
 }
});
test('known warning with no unique enabled cancel stops without tapping update',async()=>{
 for(const nodes of [oplusWarning().filter(n=>n.text!=='取消'),[...oplusWarning(),oplusWarning()[2]],oplusWarning().map(n=>n.text==='取消'?{...n,enabled:'false'}:n)]){
  let taps=0;const nav=new XhsNavigation({ui:async()=>nodes,tap:async()=>{taps++;},wait:async()=>{}},{guard:()=>{}});
  await assert.rejects(nav.ui(),{code:'APP_WARNING_CANCEL_UNAVAILABLE'});assert.equal(taps,0);
 }
});
test('persistent OnePlus warning is not clicked repeatedly',async()=>{
 let taps=0;const nav=new XhsNavigation({ui:async()=>oplusWarning(),tap:async()=>{taps++;},wait:async()=>{}},{guard:()=>{}});
 await assert.rejects(nav.ui(),{code:'APP_WARNING_DISMISS_FAILED'});assert.equal(taps,1);
});

test('read-only profile assertion never dismisses an overlay or navigates',async()=>{
 let inputs=0;const adb={ui:async()=>[node('笔记'),node('粉丝')],tap:async()=>{inputs++;},shell:async()=>{inputs++;}};
 const nav=new XhsNavigation(adb,{guard:()=>{}});await nav.assertProfile();assert.equal(inputs,0);
 adb.ui=async()=>oplusWarning();await assert.rejects(nav.assertProfile(),{code:'PROFILE_RESTORE_UNCONFIRMED'});assert.equal(inputs,0);
});
test('discovery relocates backwards one screen and taps only the unique observed card title',async()=>{
 const target={title:'older target',index:2},current={title:'current',index:10},commands=[];let view=0;
 const adb={ui:async()=>[{...node('已选定笔记'),width:0,height:0},{...node(view?'older target':'current'),center:[300,500],width:600,height:1000}],shell:async(...args)=>{commands.push(args);view=1;},tap:async n=>commands.push(['tap',n.text]),wait:async()=>{}};
 const nav=new XhsNavigation(adb,{guard:()=>{}}),state={card:target,cards:[target,current],index:10};await nav.openDiscoveryCard(state);
 assert.equal(commands[0][0],'input');assert.equal(commands[0][1],'swipe');assert.ok(commands[0][3]<commands[0][5]);assert.deepEqual(commands.at(-1),['tap','older target']);assert.equal(state.index,2);
});
test('discovery refuses ambiguous card titles without deep-link or blind swipe',async()=>{
 let inputs=0;const nav=new XhsNavigation({ui:async()=>[node('已选定笔记'),{...node('same'),center:[10,20]},{...node('same'),center:[30,40]}],shell:async()=>inputs++,tap:async()=>inputs++},{guard:()=>{}});
 await assert.rejects(nav.openDiscoveryCard({card:{title:'same',index:1},cards:[],index:3}),{code:'DISCOVERY_CARD_LOCATOR_AMBIGUOUS'});assert.equal(inputs,0);
});
test('observed combined accessibility card description identifies full title without substring guessing',async()=>{
 const {discoveryTitle}=require('../adapters/xhs-phone/navigation');const title='完整标题,内含逗号';
 const card={'content-desc':'视频,'+title+',来自测试作者,18840赞，',center:[300,500],class:'android.widget.FrameLayout',clickable:'true'};
 assert.equal(discoveryTitle(card),title);assert.notEqual(discoveryTitle({'content-desc':'不相关说明'+title}),title);
 let tapped;const nav=new XhsNavigation({ui:async()=>[node('已选定笔记'),card],tap:async n=>{tapped=n;},wait:async()=>{}},{guard:()=>{}});
 await nav.openDiscoveryCard({card:{title,index:2},cards:[{title,index:2}],index:20});assert.equal(tapped,card);
});
test('scrolled discovery profile restore is proven by profile tab and known grid without requiring offscreen header',async()=>{
 const nav=new XhsNavigation({ui:async()=>[node('已选定笔记'),{'content-desc':'视频,known title,来自测试作者,10赞，'}],wait:async()=>{}},{guard:()=>{}});
 await nav.assertDiscoveryProfile({cards:[{title:'known title'}]});
 await assert.rejects(nav.assertDiscoveryProfile({cards:[{title:'different'}]}),{code:'PROFILE_RESTORE_UNCONFIRMED'});
});
test('profile pagination obeys capture-local cancellation before another gesture',async()=>{
 let inputs=0;const nav=new XhsNavigation({ui:async()=>[],shell:async()=>inputs++},{guard:()=>{}});const guard=()=>{throw Object.assign(Error('capture stopped'),{code:'CAPTURE_TIMEOUT'});};
 await assert.rejects(nav.waitForProfileFirstPage(()=>false,{guard}),{code:'CAPTURE_TIMEOUT'});await assert.rejects(nav.nextPage(()=>false,{guard}),{code:'CAPTURE_TIMEOUT'});assert.equal(inputs,0);
});
test('discovery waits for observed grid readiness without an input while cards render',async()=>{
 let reads=0,taps=0,swipes=0;const card={'content-desc':'视频,title,来自测试作者,1赞，',center:[200,500]};
 const nav=new XhsNavigation({ui:async()=>++reads<3?[node('已选定笔记')]:[node('已选定笔记'),card],wait:async()=>{},tap:async()=>taps++,shell:async()=>swipes++},{guard:()=>{}});
 const state={card:{title:'title',index:2},cards:[{title:'title',index:2}],index:20};await nav.openDiscoveryCard(state);assert.equal(reads,3);assert.equal(taps,1);assert.equal(swipes,0);assert.equal(state.trace.filter(x=>x.action==='wait_for_profile_grid').length,2);
});

test('a positioned discovery card can only be revalidated and tapped under the observer',async()=>{
 const target={title:'expected',index:2},other={title:'another',index:10};let scrolls=0,taps=0;
 const adb={ui:async()=>[node('已选定笔记'),node(scrolls===0?other.title:target.title)],shell:async()=>scrolls++,tap:async()=>taps++,wait:async()=>{}};
 const nav=new XhsNavigation(adb,{guard:()=>{}}),state={card:target,cards:[target,other],index:10};
 await nav.positionDiscoveryCard(state);
 assert.equal(scrolls,1);assert.equal(taps,0);
 await nav.openDiscoveryCard(state,{},true);
 assert.equal(scrolls,1);assert.equal(taps,1);
 adb.ui=async()=>[node('已选定笔记'),node(other.title)];
 await assert.rejects(nav.openDiscoveryCard(state,{},true),{code:'DISCOVERY_CARD_LOCATOR_UNAVAILABLE'});
 assert.equal(scrolls,1);assert.equal(taps,1);
});

test('a phone without the clipboard helper searches through the XHS search link and verifies the query',async()=>{
 const commands=[];let views=[[{text:'上海美食',class:'android.widget.EditText',center:[400,160]}]];
 const nav=new XhsNavigation({shell:async(...a)=>commands.push(a),ui:async()=>views[0],wait:async()=>{}},{guard:()=>{},searchInput:'deeplink',writeClipboard:async()=>{throw Error('no clipboard');}});
 await nav.search('上海美食',{submit:false});assert.equal(commands.length,0,'nothing happens before the observed action');
 await nav.submitSearch();
 assert.deepEqual(commands[0],['am','start','-a','android.intent.action.VIEW','-d','xhsdiscover://search/result?keyword=%E4%B8%8A%E6%B5%B7%E7%BE%8E%E9%A3%9F','-p','com.xingin.xhs']);
 views=[[{text:'别的词',class:'android.widget.EditText',center:[400,160]}]];
 await nav.search('上海探店',{submit:false});await assert.rejects(nav.submitSearch(),{code:'SEARCH_INPUT_MISMATCH'});
});

// 12-01: OPPO's Chinese search page missed 综合 9 times and left no trace of
// what it showed instead.
test('a missing search filter control is recorded with what the screen showed',async()=>{
 const incidents=[];const tab=(text,x,y)=>({...node(text),center:[x,y],clickable:'true'});
 const nav=new XhsNavigation({shell:async()=>{},ui:async()=>[tab('全部',100,300),tab('最新',300,300),tab('筛选',900,300)],tap:async()=>{},wait:async()=>{},logIncident:e=>incidents.push(e)},{guard:()=>{}});
 await assert.rejects(nav.sort('general'),{code:'QUICK_FILTER_RESET_UNAVAILABLE'});
 assert.equal(incidents.length,1);assert.equal(incidents[0].kind,'control_miss');assert.equal(incidents[0].role,'filter.quick_general');
 assert.equal(incidents[0].reason,'UI_CONTROL_NOT_FOUND');
 assert.deepEqual(incidents[0].nodes.map(n=>n.t),['全部','最新','筛选']);assert.deepEqual(incidents[0].nodes[2],{t:'筛选',c:'TextView',x:900,y:300,click:true});
});

// OPPO 12-06 06:21: XHS reopened on a video note; its comment EditText was
// taken for the search box and the query went nowhere (UI_CONTROL_AMBIGUOUS).
{
 const fs=require('node:fs'),path=require('node:path');
 const {nodesFromXml}=require('../android/android_adb');
 const {UiLocator}=require('../android/ui_locator');
 const real=name=>nodesFromXml(fs.readFileSync(path.join(__dirname,'fixtures','xhs-phone-social',name+'.xml'),'utf8'));
 const comment=real('dm_empty').find(n=>/EditText$/.test(n.class));
 const noteWithComment=()=>[...real('note'),comment,{...comment,bounds:'[225,2700][1072,2850]',center:[648,2775]}];
 test('only the top-bar EditText is the search input on the real Chinese screens',()=>{
  const l=new UiLocator({serial:'c7dee0b3',appVersion:'9.56.0'});
  assert.equal(l.locate('search.input',real('search_input')).node.text,'搜索, ');
  assert.throws(()=>l.locate('search.input',noteWithComment()),{code:'UI_CONTROL_NOT_FOUND'});
  assert.throws(()=>l.locate('search.input',real('editor')),{code:'UI_CONTROL_NOT_FOUND'},'title/body fields are lower down');
 });
 test('search started on a note with comment boxes goes back to the search entry before pasting',async()=>{
  const typed=()=>real('search_input').map(n=>/EditText$/.test(n.class)?{...n,text:'搜索, 咖啡'}:n);
  const views=[noteWithComment(),real('home_feed'),real('search_input'),real('search_input'),typed()];
  const log=[];let clipboard=null;
  const adb={serial:'c7dee0b3',ui:async()=>views.shift(),shell:async(...a)=>log.push(a.join(' ')),tap:async n=>log.push('tap '+(n.text||n['content-desc'])),wait:async()=>{}};
  const nav=new XhsNavigation(adb,{guard:()=>{},writeClipboard:async(a,value)=>{clipboard=value;log.push('clipboard');}});
  await nav.search('咖啡');
  assert.equal(clipboard,'咖啡');
  assert.ok(log.indexOf('input keyevent 4')<log.indexOf('tap 搜索'),'Back off the note first');
  assert.ok(log.indexOf('tap 搜索')<log.indexOf('clipboard'),'the query is written only once the search box shows');
  assert.equal(log.at(-1),'input keyevent 66');
 });
}

// OPPO 12-06 06:39: on a playing video note (real dump) XHS held a hidden
// EditText in the top bar (the phone tapped it at 510,240; its label was 71
// characters); the query was pasted there and no search box was left.
{
 const fs=require('node:fs'),path=require('node:path');
 const {nodesFromXml}=require('../android/android_adb');
 const real=name=>nodesFromXml(fs.readFileSync(path.join(__dirname,'fixtures','xhs-phone-social',name+'.xml'),'utf8'));
 const hidden={class:'android.widget.EditText',text:'说点什么，让大家都听到你的声音～发条友善的评论吧，你的每一句话都很重要哦，期待你的精彩发言啦啦啦啦啦啦啦啦啦啦啦啦啦啦',bounds:'[0,190][1020,290]',center:[510,240],width:1020,height:100,enabled:'true'};
 test('a video note with a hidden top EditText is not the search page: its 搜索 icon is tapped first',async()=>{
  const typed=()=>real('search_input').map(n=>/EditText$/.test(n.class)?{...n,text:'搜索, 咖啡'}:n);
  const views=[[...real('note_video_detail'),hidden],real('search_input'),real('search_input'),typed()];
  const log=[];let clipboard=null;
  const adb={serial:'c7dee0b3',ui:async()=>views.shift(),shell:async(...a)=>log.push(a.join(' ')),tap:async n=>log.push('tap '+(n.text||n['content-desc'])),wait:async()=>{}};
  const nav=new XhsNavigation(adb,{guard:()=>{},writeClipboard:async(a,value)=>{clipboard=value;log.push('clipboard');}});
  await nav.search('咖啡');
  assert.equal(clipboard,'咖啡');
  assert.ok(log.indexOf('tap 搜索')>=0&&log.indexOf('tap 搜索')<log.indexOf('clipboard'));
  assert.equal(log.some(e=>e.startsWith('tap 说点什么')),false,'the hidden box is never typed into');
 });
 test('a search box gone after relaunch stops with what the screen showed',async()=>{
  const views=[real('search_input'),[...real('note_video_detail'),hidden]];const incidents=[];
  const adb={serial:'c7dee0b3',ui:async()=>views.shift(),shell:async()=>{},tap:async()=>{},wait:async()=>{},logIncident:e=>incidents.push(e)};
  const nav=new XhsNavigation(adb,{guard:()=>{},writeClipboard:async()=>{}});
  await assert.rejects(nav.search('咖啡'),{code:'SEARCH_INPUT_UNAVAILABLE'});
  assert.equal(incidents[0].kind,'control_miss');assert.equal(incidents[0].role,'search.input');
  assert.ok(incidents[0].nodes.some(n=>n.c==='EditText'&&n.y===240));
 });
}

// OPPO 12-06 06:50: the sort panel was looked for 350 ms after 全部 was tapped
// and was not there yet (labels from that control_miss).
{
 const at=(text,x,y,extra={})=>({text,class:'android.widget.TextView',center:[x,y],height:60,...extra});
 const results=()=>[at('全部',120,414,{selected:'true'}),at('用户',390,414),at('综合',142,579,{selected:'true'}),at('最新',336,579),at('附近',530,579),
  {class:'android.widget.ImageView',clickable:'true',center:[1410,579],width:60,height:120,text:''},at('咖啡日记',364,2399)];
 const panel=()=>[...results(),at('综合',200,1000),at('最新',500,1000),at('最多点赞',800,1000),at('重置',300,1400)];
 test('a sort panel that slides in slowly is waited for',async()=>{
  const views=[results(),results(),results(),panel(),panel(),results()];const taps=[];
  const nav=new XhsNavigation({ui:async()=>views.shift(),tap:async n=>taps.push(n.text+'@'+n.center[1]),wait:async()=>{}},{guard:()=>{}});
  await nav.sort('general');
  assert.deepEqual(taps,['全部@414','重置@1400','综合@1000']);
 });
 test('a panel that never opens is reported with the unlabeled buttons near the top',async()=>{
  const incidents=[];
  const nav=new XhsNavigation({ui:async()=>results(),tap:async()=>{},wait:async()=>{},logIncident:e=>incidents.push(e)},{guard:()=>{}});
  await assert.rejects(nav.sort('general'),{code:'FILTER_RESET_UNAVAILABLE'});
  const icon=incidents[0].nodes.find(n=>n.c==='ImageView');
  assert.deepEqual([icon.x,icon.y,icon.w,icon.h,icon.click],[1410,579,60,120,true]);
  assert.equal(incidents[0].nodes.some(n=>n.t==='咖啡日记'),true,'labels anywhere are still kept');
 });
}

// Redmi and OPPO 12-07 11:02-11:04: the filter sheet stays open after a sort is
// picked. Scrolls that began on it (Redmi y 1681-1708, its Reset row at 1777)
// never reached the results: page 2 "did not load". Positions are the Redmi's.
{
 const at=(text,x,y,extra={})=>({text,class:'android.widget.TextView',package:'com.xingin.xhs',center:[x,y],width:120,height:80,...extra});
 const SHEET_BOTTOM=1842;
 const phone=({autoClose=false,stuck=false}={})=>{
  const state={sheet:false,scrolled:0,taps:[],notesOpened:0,incidents:[]};
  const screen=()=>[at('All',68,302),at('Users',250,302),at('Top',120,420,{selected:'true'}),at('Latest',300,420),
   {class:'androidx.recyclerview.widget.RecyclerView',scrollable:'true',package:'com.xingin.xhs',center:[540,1300],width:1080,height:2200},
   at('note '+state.scrolled,300,900),at('note '+(state.scrolled+1),300,2100),
   ...(state.sheet?[at('Sort by',120,420),at('Top',150,494),at('Latest',406,494),at('Most liked',660,494),at('Most saved',406,600),at('Reset',287,1777),at('Image',406,760)]:[])];
  const adb={ui:async()=>screen(),wait:async()=>{},logIncident:e=>state.incidents.push(e),
   tap:async n=>{
    const [x,y]=n.center;assert.ok(Number.isInteger(x)&&Number.isInteger(y),'whole pixels only');state.taps.push([n.text||'',x,y]);
    if(!state.sheet){if(n.text==='All')state.sheet=true;else if(y>500)state.notesOpened++;return;}
    if(y>SHEET_BOTTOM){if(!stuck)state.sheet=false;}else if(autoClose&&y<700)state.sheet=false;},
   shell:async(...a)=>{
    if(a[1]!=='swipe')return;
    const y0=Number(a[3]);
    if(state.sheet){if(y0>SHEET_BOTTOM&&!stuck)state.sheet=false;return;}
    state.scrolled++;}};
  // random .1: every scroll starts at y 1716, on the sheet.
  return {state,nav:new XhsNavigation(adb,{guard:()=>{},random:()=>.1})};
 };
 test('the filter sheet is closed after a sort is picked, so scrolling reaches the results',async()=>{
  const {state,nav}=phone();
  await nav.sort('time_descending');
  assert.deepEqual(state.taps.slice(0,3).map(t=>t[0]),['All','Reset','Latest']);
  assert.equal(state.sheet,false);assert.equal(state.taps.length,4,'one tap closes it');
  assert.ok(state.taps[3][2]>SHEET_BOTTOM+100&&state.taps[3][2]<2300,'on the dimmed results well below the sheet');
  await nav.nextPage(()=>state.scrolled>=4);
  assert.equal(state.scrolled,4);assert.equal(state.notesOpened,0);assert.equal(state.incidents.length,0);
 });
 test('a sheet that closed by itself is not tapped: that tap would open a note',async()=>{
  const {state,nav}=phone({autoClose:true});
  await nav.sort('time_descending');
  assert.equal(state.taps.length,3);assert.equal(state.notesOpened,0);
 });
 test('a sheet that will not close is recorded, and a blocked page says the sheet was open',async()=>{
  const {state,nav}=phone({stuck:true});
  await nav.sort('time_descending');
  assert.equal(state.taps.length,4,'no repeated tapping');
  assert.equal(state.incidents[0].kind,'control_miss');assert.equal(state.incidents[0].role,'sort.close');assert.equal(state.incidents[0].reason,'SORT_PANEL_STILL_OPEN');
  await assert.rejects(nav.nextPage(()=>false),{code:'PHONE_PAGE_RESPONSE_UNOBSERVED'});
  assert.equal(state.incidents[1].kind,'ui_blocked');assert.equal(state.incidents[1].panel,true);
 });
}

// OPPO 12-07 15:24, 上海美食避雷: the results had their tabs and cards but no
// shortcut row (综合 最新 附近), and the search failed before the sheet behind
// 全部 was tried. Positions are from that control_miss.
{
 const at=(text,x,y,extra={})=>({text,class:'android.widget.TextView',center:[x,y],width:120,height:60,...extra});
 const row=()=>[at('综合',142,579,{selected:'true'}),at('最新',336,579),at('附近',530,579)];
 const phone=(rowAfter=Infinity,extra=[])=>{
  const state={sheet:false,reads:0,taps:[],incidents:[]};
  const adb={wait:async()=>{},logIncident:e=>state.incidents.push(e),
   ui:async()=>{state.reads++;return [at('全部',120,414,{selected:'true'}),at('用户',390,414),at('商品',600,414),at('图片',810,414),at('笔记标题',364,2399),...extra,
    ...(state.reads>rowAfter?row():[]),...(state.sheet?[at('综合',200,1000),at('最新',500,1000),at('最多点赞',800,1000),at('重置',300,1400)]:[])];},
   tap:async n=>{state.taps.push(n.text?n.text+'@'+n.center[1]:'below');if(n.text==='全部')state.sheet=true;else if(!n.text)state.sheet=false;}};
  return {state,nav:new XhsNavigation(adb,{guard:()=>{},random:()=>.5})};
 };
 test('results without the shortcut row are still reset and sorted through the sheet',async()=>{
  const {state,nav}=phone();
  await nav.sort('time_descending');
  assert.deepEqual(state.taps,['全部@414','重置@1400','最新@1000','below']);assert.equal(state.incidents.length,0);
  assert.throws(()=>nav.confirmSortResponse('general'),{code:'SORT_RESPONSE_MISMATCH'},'the response still has to carry the sort');
 });
 test('a shortcut row drawn after the results is waited for',async()=>{
  const {state,nav}=phone(2);
  const seen=[];const locate=nav.locator.locate.bind(nav.locator);
  nav.locator.locate=(role,nodes)=>{const found=locate(role,nodes);seen.push(role);return found;};
  await nav.sort('general');
  assert.equal(seen[0],'filter.quick_general');assert.deepEqual(state.taps,['全部@414','重置@1400','综合@1000','below']);
 });
 test('a shortcut row that shows without 综合 still stops the search',async()=>{
  const {state,nav}=phone(Infinity,[at('最新',336,579)]);
  await assert.rejects(nav.sort('general'),{code:'QUICK_FILTER_RESET_UNAVAILABLE'});
  assert.equal(state.taps.length,0);assert.equal(state.incidents.length,1);
 });
 test('a page without the results tabs is not taken for results that lack the row',async()=>{
  const incidents=[];let taps=0;
  const nav=new XhsNavigation({ui:async()=>[at('全部',120,414),at('用户',390,900)],tap:async()=>taps++,wait:async()=>{},logIncident:e=>incidents.push(e)},{guard:()=>{}});
  await assert.rejects(nav.sort('general'),{code:'QUICK_FILTER_RESET_UNAVAILABLE'});assert.equal(taps,0);assert.equal(incidents.length,1);
 });
}
