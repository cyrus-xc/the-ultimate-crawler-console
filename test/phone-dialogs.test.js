'use strict';
// What the phone does with the screens it meets: notices, list ends, swipes. (Pacing: humanlike.test.js.)
const test=require('node:test'),assert=require('node:assert/strict');
const {XhsNavigation}=require('../adapters/xhs-phone/navigation');

function screen(labels){return labels.map((text,i)=>({text,package:'com.xingin.xhs',center:[540,200+i*100],width:600,height:80,clickable:'true',enabled:'true'}));}
function fakeAdb(views){
 const commands=[],incidents=[];let index=0;
 return {commands,incidents,adb:{ui:async()=>views[Math.min(index++,views.length-1)],shell:async(...a)=>{commands.push(a);},tap:async n=>{commands.push(['tap',n.text]);},
  wait:async()=>{},logIncident:e=>incidents.push(e)}};
}

test('the XHS update prompt is dismissed with "later" and never installed',async()=>{
 const dialog=screen(['免流量升级','立即安装','稍后再说']),grid=screen(['笔记','粉丝']);
 const f=fakeAdb([dialog,grid]);
 const nav=new XhsNavigation(f.adb,{guard:()=>{}});
 const nodes=await nav.ui();
 assert.deepEqual(nodes.map(n=>n.text),['笔记','粉丝']);
 assert.deepEqual(f.commands,[['tap','稍后再说']]);
 assert.equal(f.incidents[0].dialog,'xhs_update_prompt');
});

test('an XHS notice with one "Got it" is acknowledged and its text recorded',async()=>{
 const notice=screen(['New feature','You can now pin notes','Got it']),grid=screen(['Notes','Followers']);
 const f=fakeAdb([notice,grid]);
 const nodes=await new XhsNavigation(f.adb,{guard:()=>{}}).ui();
 assert.deepEqual(nodes.map(n=>n.text),['Notes','Followers']);
 assert.deepEqual(f.commands,[['tap','Got it']]);
 assert.equal(f.incidents[0].dialog,'xhs_notice');
 assert.deepEqual(f.incidents[0].labels,['New feature','You can now pin notes','Got it']);
});

test('a risk notice is recorded and stops collection BEFORE tapping (Red-Line #1)',async()=>{
 const f=fakeAdb([screen(['账号异常提醒','检测到你的账号操作频繁','知道了']),screen(['笔记','粉丝'])]);
 await assert.rejects(new XhsNavigation(f.adb,{guard:()=>{}}).ui(),{code:'XHS_ACCESS_RESTRICTED'});
 assert.deepEqual(f.commands,[]);
 assert.ok(f.incidents[0].labels.includes('检测到你的账号操作频繁'));
});

test('a login or verification prompt is never acknowledged automatically',async()=>{
 const prompt=screen(['安全验证','请完成滑块验证','知道了']);
 const f=fakeAdb([prompt]);
 const nodes=await new XhsNavigation(f.adb,{guard:()=>{}}).ui();
 assert.equal(nodes,prompt);
 assert.deepEqual(f.commands,[]);
});

test('pagination stops after two swipes leave the screen unchanged and names the overlay',async()=>{
 const stuck=screen(['笔记','粉丝','允许']);
 const f=fakeAdb([stuck]);
 // Fixed draw: no 7% thumb-correction swipe, so the count is exact (Math.random made it flaky).
 const nav=new XhsNavigation(f.adb,{guard:()=>{},random:()=>.5});
 await assert.rejects(nav.nextPage(()=>false,{maxSwipes:12}),{code:'UI_BLOCKED_BY_OVERLAY'});
 assert.equal(f.commands.filter(c=>c[1]==='swipe').length<=4,true);
 assert.equal(f.incidents.at(-1).kind,'ui_blocked');assert.equal(f.incidents.at(-1).overlay,'prompt:允许');
});

test('a list that stops with no overlay records whether it was loading, at its end, or still scrollable',async()=>{
 const stuck=screen(['Top','Latest','Nearby','卤味 探店','小吃 合集']).concat(
  {class:'android.widget.ProgressBar',text:'',center:[540,2200],width:80,height:80},
  {class:'androidx.recyclerview.widget.RecyclerView','resource-id':'com.xingin.xhs:id/list',scrollable:'true',text:'',center:[540,1300],width:1080,height:1900});
 const f=fakeAdb([stuck]);
 const nav=new XhsNavigation(f.adb,{guard:()=>{},random:()=>.5});
 await assert.rejects(nav.nextPage(()=>false,{maxSwipes:12}),{code:'PHONE_PAGE_RESPONSE_UNOBSERVED'});
 const e=f.incidents.at(-1);
 assert.equal(e.kind,'ui_blocked');assert.equal(e.overlay,null);
 assert.equal(e.loading,true);assert.equal(e.end,null);
 assert.deepEqual(e.lists,[{c:'RecyclerView',id:'com.xingin.xhs:id/list',h:1900}]);
 assert.ok(e.labels.includes('Latest'));
 // Reading the screen adds no input: only the swipes before the stop.
 assert.ok(f.commands.every(c=>c[1]==='swipe'));
});

test('the end of the list is named when the stopped screen shows it',async()=>{
 const f=fakeAdb([screen(['卤味 探店','- THE END -']).concat({text:'',center:[540,1170],width:1080,height:2340})]);
 const nav=new XhsNavigation(f.adb,{guard:()=>{},random:()=>.5});
 await assert.rejects(nav.nextPage(()=>false,{maxSwipes:12}),{code:'PHONE_PAGE_RESPONSE_UNOBSERVED'});
 assert.equal(f.incidents.at(-1).end,'- THE END -');assert.equal(f.incidents.at(-1).loading,false);
});

test('swipes vary in column, length, drift and speed',async()=>{
 const views=Array.from({length:60},(_,i)=>screen(['笔记 '+i,'粉丝']).concat({text:'',center:[540,1170],width:1080,height:2340}));
 const f=fakeAdb(views);
 const nav=new XhsNavigation(f.adb,{guard:()=>{}});
 for(let i=0;i<50;i++)await nav.swipe(1);
 const swipes=f.commands.filter(c=>c[1]==='swipe').map(c=>c.slice(2).join(','));
 assert.ok(new Set(swipes).size/swipes.length>=.9);
 // A scroll starts in the middle columns; the small correction back after an overshoot may start further out.
 for(const s of swipes){const [x0,y0,,y1,ms]=s.split(',').map(Number),[lo,hi]=y1<y0?[.35,.65]:[.2,.8];assert.ok(x0>=1080*lo&&x0<=1080*hi,s);assert.ok(ms>=250&&ms<=650);assert.ok(y0!==y1);}
});

test('a known dialog we cannot dismiss is recorded with its text before stopping',async()=>{
 const notice=screen(['New feature','Got it']).map(n=>n.text==='Got it'?{...n,clickable:'false'}:n);
 const f=fakeAdb([notice]);
 await assert.rejects(new XhsNavigation(f.adb,{guard:()=>{}}).ui(),{code:'APP_WARNING_CANCEL_UNAVAILABLE'});
 assert.deepEqual(f.commands,[]);
 assert.equal(f.incidents[0].kind,'dialog_unhandled');assert.deepEqual(f.incidents[0].labels,['New feature','Got it']);
});

test('a risk notice whose button cannot be tapped is a restriction, not a repairable miss',async()=>{
 const notice=screen(['账号异常提醒','检测到你的账号操作频繁','知道了']).map(n=>n.text==='知道了'?{...n,clickable:'false'}:n);
 const f=fakeAdb([notice]);
 await assert.rejects(new XhsNavigation(f.adb,{guard:()=>{}}).ui(),{code:'XHS_ACCESS_RESTRICTED'});
 assert.deepEqual(f.commands,[]);
});

// 12-05: the search paging was 16 even 4-7 s scrolls in a row.
test('paging stops to read the cards every few scrolls',async()=>{
 const views=Array.from({length:12},(_,k)=>screen(['笔记','粉丝','卡片'+k]));
 const f=fakeAdb(views),waits=[];f.adb.wait=async ms=>{waits.push(ms);};
 const nav=new XhsNavigation(f.adb,{guard:()=>{},random:()=>.5});
 await assert.rejects(nav.nextPage(()=>false,{maxSwipes:10}),{code:'PHONE_PAGE_RESPONSE_UNOBSERVED'});
 // random .5: a 9.5 s read on every 5th scroll, a 2.2 s look after the others.
 assert.deepEqual(waits,[2200,2200,2200,2200,9500,2200,2200,2200,2200,9500]);
});
test('a list end that does not move is given time to load before the next scroll',async()=>{
 const stuck=screen(['笔记','粉丝','卡片']);
 const f=fakeAdb([stuck]),waits=[];f.adb.wait=async ms=>{waits.push(ms);};
 const nav=new XhsNavigation(f.adb,{guard:()=>{},random:()=>.5});
 await assert.rejects(nav.nextPage(()=>false,{maxSwipes:12}),{code:'PHONE_PAGE_RESPONSE_UNOBSERVED'});
 assert.deepEqual(waits,[2200,2200,4250,2200],'a 4.25 s wait after the first unchanged screen, then it stops');
 assert.equal(f.commands.filter(c=>c[1]==='swipe').length,3);
});

test('a feed card with author nickname 知道了 does not falsely trigger xhs_notice or crash warmup', async () => {
  const feedWithNickname = [
    { text: '', 'content-desc': '笔记  小白菜 来自知道了 351赞', package: 'com.xingin.xhs', center: [270, 600], width: 500, height: 600, clickable: 'true', enabled: 'true' },
    { text: '知道了', package: 'com.xingin.xhs', center: [180, 920], width: 120, height: 40, clickable: 'false', enabled: 'true' },
    { text: '351', package: 'com.xingin.xhs', center: [420, 920], width: 60, height: 40, clickable: 'false', enabled: 'true' },
    { text: '', 'content-desc': '笔记  上海探店 来自吃货小王 120赞', package: 'com.xingin.xhs', center: [810, 600], width: 500, height: 600, clickable: 'true', enabled: 'true' },
  ];
  const f = fakeAdb([feedWithNickname]);
  const nodes = await new XhsNavigation(f.adb, { guard: () => {} }).ui();
  assert.equal(nodes, feedWithNickname);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.incidents, []);

  // Even if the author label were clickable on a normal multi-card feed without risk wording, do not treat as dialog.
  const clickableFeed = feedWithNickname.map((n) => (n.text === '知道了' ? { ...n, clickable: 'true' } : n));
  const f2 = fakeAdb([clickableFeed]);
  const nodes2 = await new XhsNavigation(f2.adb, { guard: () => {} }).ui();
  assert.equal(nodes2, clickableFeed);
  assert.deepEqual(f2.commands, []);
});
