'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Store}=require('../service/store');
const {PhoneWarmup,localDay,OWNER}=require('../service/phone_warmup');
const {browseFeed}=require('../adapters/xhs-phone/warmup');
const {makeTransport}=require('../adapters/xhs-phone/consumer');

const HOUR=3600000;
const phone='android:test-phone';
const request={schema_version:'crawler.request.v1',idempotency_key:'collection',platform:'xiaohongshu',
 operation:'search.posts',targets:[{keyword:'fixture'}],params:{max_items:1}};
function fixture(t,overrides={},leaseMs=30000){
 let now=Date.parse('2026-11-20T05:00:00Z');
 const store=new Store(':memory:',{now:()=>now,leaseMs});
 store.register({id:phone,kind:'android',serial:'test-phone',capabilities:[{platform:'xiaohongshu',operation:'search.posts'}]});
 store.register({id:'web:xhs:default',kind:'web',capabilities:[{platform:'xiaohongshu',operation:'search.posts'}]});
 const warmup=new PhoneWarmup(store,{retire:async()=>{},forgetReleased:()=>{}},{random:()=>.5,activeNow:()=>now,
  browse:({signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})),...overrides});
 t.after(async()=>{await warmup.close();store.close();});
 return {store,warmup,advance:ms=>{now+=ms;}};
}

test('only registered XHS phones receive a durable randomized daily schedule',t=>{
 const {store,warmup,advance}=fixture(t);
 warmup.tick();
 const device=store.devices().find(d=>d.id===phone);
 const first=warmup.view(device), start=Date.parse('2026-11-20T08:30:00Z');
 assert.equal(first.state,'scheduled');
 assert.equal(first.starts_at,start);
 assert.equal(first.target_ms,3.5*HOUR);
 assert.equal(first.stops_at,localDay(store.now())+24.5*HOUR);
 assert.equal(warmup.view(store.devices().find(d=>d.kind==='web')),null);
 assert.throws(()=>warmup.change('web:xhs:default',true),{code:'WARMUP_PHONE_REQUIRED'});
 advance(3.5*HOUR);
 warmup.tick();
 assert.equal(warmup.view(device).state,'running');
 assert.equal(store.devices().find(d=>d.id===phone).owner,OWNER);
 assert.equal(warmup.change(phone,true).starts_at,start);
});

test('queued collection interrupts a phone, retains active dwell, and resumes after release',async t=>{
 let entered;
 const {store,warmup,advance}=fixture(t,{
  wait:(_,value,{signal})=>new Promise((resolve,reject)=>{
   entered=resolve;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }),
  browse:({dwell})=>dwell(5000),
 });
 warmup.change(phone,true);
 warmup.tick();
 assert.equal(typeof entered,'function');
 advance(750);
 store.submit(request);
 const active=warmup.active.get(phone);
 warmup.tick();
 await active.done;
 assert.equal(warmup.latest(phone).state,'paused');
 assert.equal(warmup.latest(phone).elapsed_ms,750);
 warmup.tick();
 assert.equal(warmup.active.has(phone),false);
 const collection=store.claim([phone]);
 assert.equal(collection.device_id,phone);
 store.commit(collection,{done:true});
 advance(7000);
 warmup.tick();
 assert.equal(warmup.latest(phone).state,'running');
 assert.equal(warmup.latest(phone).elapsed_ms,750);
});

test('a busy phone starts late, then expires at its cutoff without using paused time',async t=>{
 const {store,warmup,advance}=fixture(t,{},24*HOUR);
 const day=localDay(store.now());
 const lease=store.externalLease(phone,'manual-control');
 advance(4*HOUR);
 warmup.tick();
 assert.equal(warmup.latest(phone).state,'queued');
 advance(7*HOUR);
 warmup.tick();
 advance(.5*HOUR);
 warmup.tick();
 const expired=store.db.prepare('SELECT * FROM phone_warmup WHERE device_id=? AND day=?').get(phone,day);
 assert.equal(expired.state,'expired');
 assert.equal(expired.elapsed_ms,0);
 assert.equal(warmup.latest(phone).state,'scheduled');
 assert.equal(store.assertLease(lease).owner,'manual-control');
});

const XHS='com.xingin.xhs';
const n=(text,extra={})=>({text,package:XHS,center:[200,350],width:400,height:700,...extra});
const home=kind=>[n('首页'),n('发现'),n(kind+',样本,来自作者,12赞',{clickable:'true'})];
const post=()=>[n('',{'resource-id':XHS+':id/moreOperateIV'}),n('',{class:'android.widget.ImageView',center:[200,230],width:390,height:360}),n('点赞')];
function browser(views,randomValues){
 const actions=[],stopped=Error('end of fixture');
 const adb={
  ui:async()=>{if(!views.length)throw stopped;return views.shift();},
  wait:async()=>{},tap:async node=>actions.push(['tap',node.text]),logIncident:event=>actions.push(['incident',event]),
  shell:async(...args)=>actions.push(args),
 };
 const browse=()=>browseFeed(adb,{guard:()=>{},random:()=>randomValues.shift()??.5,dwell:async ms=>actions.push(['dwell',ms])});
 return {actions,stopped,browse};
}
test('photo browse swipes image, reads observed comments, then can double tap and return home',async()=>{
 const comments=[n('全部评论')], entry=[...post(),n('共 10 条评论',{clickable:'true'})];
 const f=browser([home('图文'),home('图文'),post(),post(),entry,comments,post(),post(),home('图文')],[0,.5,.01,.5,.01]);
 await assert.rejects(f.browse(),error=>error===f.stopped);
 assert.deepEqual(f.actions.filter(a=>a[0]==='dwell'),[['dwell',4000],['dwell',17500]]);
 assert.equal(f.actions.filter(a=>a[0]==='tap'&&a[1]==='').length,2);
 assert.equal(f.actions.filter(a=>a[0]==='input'&&a[1]==='keyevent').length,2);
 assert.ok(f.actions.some(a=>a[1]==='swipe'&&a[3]===a[5]&&a[2]>a[4]));
});

test('video browse uses the visible like button and advances upward',async()=>{
 const video=['matrixAvatarView','matrixNickNameView','noteContentText']
  .map(id=>n('',{'resource-id':XHS+':id/'+id})).concat(
   n('',{clickable:'true',center:[100,630],width:90,height:40,class:'android.widget.LinearLayout'}),
   n('Collect12',{clickable:'true',center:[200,630],width:100,height:40,class:'android.widget.Button'}),
   n('Comment 5',{clickable:'true',center:[300,630],width:100,height:40,class:'android.widget.Button'}),
  );
 const feed=[n('首页'),n('发现'),n('视频 样本，来自作者，12赞',{clickable:'false',class:'android.widget.FrameLayout'}),
  n('卡片容器',{clickable:'true',class:'android.widget.FrameLayout'})];
 const f=browser([feed,feed,video,video],[0,.5,.01]);
 await assert.rejects(f.browse(),error=>error===f.stopped);
 assert.ok(f.actions.some(a=>a[0]==='tap'&&a[1]==='卡片容器'));
 assert.ok(f.actions.some(a=>a[0]==='dwell'&&a[1]===9000));
 assert.ok(f.actions.some(a=>a[0]==='tap'&&a[1]===''));
 assert.ok(f.actions.some(a=>a[1]==='swipe'&&a[3]>a[5]));
});

test('an unfamiliar video page returns to the feed and opens another post',async()=>{
 const video=[n('暂停')],unfamiliar=[n('Video interstitial')],next=home('图文');
 const f=browser([home('视频'),home('视频'),video,video,unfamiliar,next,next,post()],[0,.5,.7,0,.5]);
 await assert.rejects(f.browse(),error=>error===f.stopped);
 assert.ok(f.actions.some(a=>a[0]==='input'&&a[1]==='keyevent'&&a[2]==='4'));
 assert.ok(f.actions.some(a=>a[0]==='tap'&&a[1].startsWith('图文')));
 assert.deepEqual(f.actions.filter(a=>a[0]==='dwell'),[['dwell',9000],['dwell',4000]]);
});

test('an XHS 9.56 video page with hidden resource names is browsed as a video',async()=>{
 const obfuscated={'resource-id':XHS+':id/0_resource_name_obfuscated'};
 const video=[n('',{...obfuscated,class:'com.xingin.redview.widgets.VideoSeekBar'}),n('',{...obfuscated,'content-desc':'已播放到0分9秒，共3分56秒'})];
 const f=browser([home('图文'),home('图文'),video,video],[0,.5,.01]);
 await assert.rejects(f.browse(),error=>error===f.stopped);
 assert.ok(f.actions.some(a=>a[0]==='dwell'&&a[1]===9000),'watched as a video');
 assert.ok(f.actions.some(a=>a[1]==='swipe'&&a[3]>a[5]),'advanced upward');
});

test('a post still opening after the tap is read again before browsing gives up',async()=>{
 const f=browser([home('图文'),home('图文'),home('图文'),post()],[0,.5]);
 await assert.rejects(f.browse(),error=>error===f.stopped);
 assert.ok(f.actions.some(a=>a[0]==='dwell'&&a[1]===4000),'the photo was viewed');
});

test('an odd page after a tap is recorded, left for the feed, and another post is opened',async()=>{
 const odd=()=>[n('精选视频·收录内容')];
 const f=browser([home('图文'),home('图文'),odd(),odd(),odd(),home('图文'),home('图文'),post()],[0,0,.5,.5]);
 await assert.rejects(f.browse(),error=>error===f.stopped);
 const incident=f.actions.find(a=>a[0]==='incident')?.[1];
 assert.equal(incident.kind,'warmup_post_unconfirmed');assert.deepEqual(incident.labels,['精选视频·收录内容']);
 assert.ok(f.actions.some(a=>a[0]==='input'&&a[1]==='keyevent'&&a[2]==='4'),'backed out');
 assert.ok(f.actions.some(a=>a[0]==='dwell'&&a[1]===4000),'the next post was viewed');
});

test('three odd pages in a row fail the session as a screen miss',async()=>{
 const odd=()=>[n('Unknown sheet')],round=()=>[home('图文'),odd(),odd(),odd(),home('图文')];
 const f=browser([home('图文'),...round(),...round(),home('图文'),odd(),odd(),odd()],[0,0,0]);
 await assert.rejects(f.browse(),error=>error.code==='WARMUP_POST_UNCONFIRMED');
 assert.equal(f.actions.filter(a=>a[0]==='incident').length,3);
});

test('a platform restriction stops browsing before any tap or swipe',async()=>{
 const f=browser([[n('检测到异常访问，本次访问已被限制')]],[]);
 await assert.rejects(f.browse(),{code:'XHS_ACCESS_RESTRICTED'});
 assert.equal(f.actions.length,1);
 assert.equal(f.actions[0][0],'monkey');
});

test('completion caps active time at the assigned target and preserves the next daily schedule',async t=>{
 const {store,warmup,advance}=fixture(t,{},5*HOUR);
 warmup.change(phone,true);warmup.tick();
 advance(3.5*HOUR+2000);
 const active=warmup.active.get(phone);
 warmup.tick();await active.done;
 assert.equal(warmup.latest(phone).state,'completed');
 assert.equal(warmup.latest(phone).elapsed_ms,3.5*HOUR);
 assert.equal(store.devices().find(d=>d.id===phone).owner,null);
 const day=localDay(store.now());
 advance(11*HOUR);warmup.tick();
 assert.equal(warmup.latest(phone).day,day+24*HOUR);
 assert.equal(warmup.latest(phone).state,'scheduled');
});

test('an external discovery handoff drains before a new lease and manual stop prevents resumption',async t=>{
 const {store,warmup,advance}=fixture(t);
 warmup.change(phone,true);warmup.tick();
 advance(2000);
 await warmup.yieldDevice(phone);
 const lease=store.externalLease(phone,'discovery:fixture');
 assert.equal(warmup.latest(phone).state,'paused');
 assert.equal(warmup.latest(phone).elapsed_ms,2000);
 warmup.change(phone,false);
 store.releaseExternal(lease);
 advance(2000);warmup.tick();
 assert.equal(warmup.latest(phone).state,'stopped');
 assert.equal(warmup.active.has(phone),false);
});

test('warm-up hands off after the active phone command closes without sending further input',async t=>{
 const {store}=fixture(t);
 const lease=store.externalLease(phone,OWNER),controller=new AbortController(), stopped=Error('preempted');
 let finish;
 const calls=[];
 const gateway={execute:(_lease,_command,options)=>{
  calls.push(options);
  return new Promise(resolve=>{finish=resolve;});
 }};
 const adb=makeTransport({gateway,store,claim:{device_id:phone,lease},drainOnStop:true,
  context:{signal:controller.signal,guard:()=>controller.signal.throwIfAborted()}});
 const active=adb.shell('input','swipe','100','500','100','100','380');
 assert.equal(calls[0].signal,undefined);
 controller.abort(stopped);
 finish({stdout:''});
 await active;
 await assert.rejects(adb.shell('input','tap','100','100'),error=>error===stopped);
 assert.equal(calls.length,1);
 store.releaseExternal(lease);
});

test('manual start runs an already queued phone despite its prior XHS fault',async t=>{
 const {store,warmup,advance}=fixture(t,{browse:async()=>{throw Object.assign(Error('live restriction'),{code:'XHS_ACCESS_RESTRICTED'});}});
 store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({xiaohongshu:'XHS_ACCESS_RESTRICTED'}),phone);
 advance(4*HOUR);
 warmup.tick();
 assert.equal(warmup.latest(phone).state,'queued');
 assert.equal(warmup.active.has(phone),false);
 assert.equal(warmup.change(phone,true).manual,1);
 warmup.tick();
 const task=warmup.active.get(phone);
 assert.ok(task);
 await task.done;
 assert.equal(warmup.latest(phone).state,'failed');
 assert.equal(warmup.latest(phone).error,'XHS_ACCESS_RESTRICTED');
});

test('an account held for a person check is never warmed up, even by a manual start',t=>{
 const {store,warmup,advance}=fixture(t);
 store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({xiaohongshu:'XHS_ACCOUNT_RESTRICTED'}),phone);
 advance(4*HOUR);
 warmup.tick();
 assert.throws(()=>warmup.change(phone,true),{code:'WARMUP_ACCOUNT_HELD'});
 warmup.store.db.prepare("UPDATE phone_warmup SET manual=1,state='queued' WHERE device_id=?").run(phone);
 warmup.tick();
 assert.equal(warmup.active.has(phone),false);
 assert.equal(warmup.change(phone,false).state,'stopped');
});

test('a screen the browser cannot place is retried a few minutes later, three times a day at most',async t=>{
 let runs=0;
 const {warmup,advance}=fixture(t,{browse:async()=>{runs++;throw Object.assign(Error('WARMUP_HOME_UNCONFIRMED'),{code:'WARMUP_HOME_UNCONFIRMED'});}});
 warmup.change(phone,true);
 for(let i=0;i<4;i++){
  warmup.tick();await warmup.active.get(phone)?.done;
  if(i<3){
   assert.equal(warmup.latest(phone).state,'paused','retry '+i);
   warmup.tick();assert.equal(warmup.active.has(phone),false,'not straight away');
   advance(7*60000);
  }
 }
 assert.equal(runs,4);
 assert.equal(warmup.latest(phone).state,'failed');
 assert.equal(warmup.latest(phone).error,'WARMUP_HOME_UNCONFIRMED');
});

test('an unplaced post page or an unreadable video screen is retried, not the end of the day',async t=>{
 for(const code of ['WARMUP_POST_UNCONFIRMED','UI_DUMP_UNAVAILABLE']){
  const {warmup}=fixture(t,{browse:async()=>{throw Object.assign(Error(code),{code});}});
  warmup.change(phone,true);warmup.tick();await warmup.active.get(phone)?.done;
  assert.equal(warmup.latest(phone).state,'paused',code);
 }
});

test('approved phone work takes the phone from browsing and browsing resumes after it',async t=>{
 let due=false;
 const {store,warmup}=fixture(t,{activityDue:()=>due});
 warmup.change(phone,true);
 warmup.tick();
 assert.equal(store.devices().find(d=>d.id===phone).owner,OWNER);
 due=true;
 const active=warmup.active.get(phone);
 warmup.tick();
 await active.done;
 assert.equal(warmup.latest(phone).state,'paused');
 assert.equal(store.devices().find(d=>d.id===phone).owner,null,'phone handed over');
 warmup.tick();
 assert.equal(store.devices().find(d=>d.id===phone).owner,null,'no browsing while the work is due');
 due=false;
 warmup.handoff.clear();
 warmup.tick();
 assert.equal(store.devices().find(d=>d.id===phone).owner,OWNER,'browsing resumes');
});

test('outside its usage blocks the phone is put down once, then picked up again in the next block',async t=>{
 let inBlock=true;const downs=[];
 const pacer={usage:()=>({blocks:[]}),sleepWindow:()=>null,inUse:()=>inBlock,inBreak:()=>false};
 const {store,warmup,advance}=fixture(t,{pacer,sessions:true,putDown:async({device})=>{
  downs.push(device.id);assert.equal(store.devices().find(d=>d.id===device.id).owner,OWNER,'put down under the warm-up lease');}});
 const owner=()=>store.devices().find(d=>d.id===phone).owner;
 warmup.tick();
 assert.equal(owner(),OWNER,'browses inside its block');
 inBlock=false;warmup.tick();
 await warmup.active.get(phone)?.done;
 assert.deepEqual(downs,[],'not while the browse hands the phone back');
 advance(2000);warmup.tick();
 await warmup.active.get(phone)?.done;
 assert.deepEqual(downs,[phone]);
 assert.equal(owner(),null,'the lease is returned');
 assert.equal(store.db.prepare("SELECT count(*) n FROM events WHERE type='device.put_down'").get().n,1);
 for(let i=0;i<5;i++){advance(1000);warmup.tick();await warmup.active.get(phone)?.done;}
 assert.deepEqual(downs,[phone],'once per time away');
 inBlock=true;advance(1000);warmup.tick();
 assert.equal(owner(),OWNER,'picked up again in the next block');
 inBlock=false;warmup.tick();await warmup.active.get(phone)?.done;
 advance(2000);warmup.tick();await warmup.active.get(phone)?.done;
 assert.deepEqual(downs,[phone,phone],'and put down after it');
});

test('a phone picked up for approved work while it was put down is put down again after it',async t=>{
 const downs=[],pacer={usage:()=>({blocks:[]}),sleepWindow:()=>null,inUse:()=>false,inBreak:()=>false};
 const {store,warmup,advance}=fixture(t,{pacer,sessions:true,putDown:async({device})=>{downs.push(device.id);}});
 const round=async()=>{advance(2000);warmup.tick();await warmup.active.get(phone)?.done;};
 await round();await round();
 assert.deepEqual(downs,[phone]);
 const lease=store.externalLease(phone,require('../service/web_activity').OWNER);
 await round();assert.deepEqual(downs,[phone],'not while the work holds it');
 store.releaseExternal(lease);await round();await round();
 assert.deepEqual(downs,[phone,phone]);
});

test('a phone someone holds or one with an account fault is left alone',async t=>{
 const downs=[];
 const pacer={usage:()=>({blocks:[]}),sleepWindow:()=>null,inUse:()=>false,inBreak:()=>false};
 const {store,warmup}=fixture(t,{pacer,sessions:true,putDown:async({device})=>{downs.push(device.id);}});
 const lease=store.externalLease(phone,'external:console:person');
 warmup.tick();await warmup.active.get(phone)?.done;
 assert.deepEqual(downs,[]);
 store.releaseExternal(lease);
 store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({xiaohongshu:'LOGIN_REQUIRED'}),phone);
 warmup.tick();await warmup.active.get(phone)?.done;
 assert.deepEqual(downs,[]);
});

test('putting the phone down presses Home and nothing else',async t=>{
 const {warmupPutDown}=require('../adapters/xhs-phone/warmup');
 const store=new Store(':memory:');t.after(()=>store.close());
 store.register({id:phone,kind:'android',serial:'test-phone',capabilities:[{platform:'xiaohongshu',operation:'search.posts'}]});
 const lease=store.externalLease(phone,OWNER),sent=[];
 const gateway={execute:async(_,{args})=>{sent.push(args.join(' '));return {stdout:'',stderr:''};},
  executeTrusted:async(_,{args})=>{sent.push(args.join(' '));return {stdout:'',stderr:''};}};
 await warmupPutDown(store,gateway)({device:store.devices().find(d=>d.id===phone),lease,guard:()=>{},signal:new AbortController().signal});
 assert.equal(sent.length,1,sent.join(' | '));
 assert.match(sent[0],/input'? '?keyevent'? '?3'?$/);
});

test('a phone used by a discovery session or a person is put down again after them, and a Home that failed is tried again',async t=>{
 const downs=[];let fails=1;
 const pacer={usage:()=>({blocks:[]}),sleepWindow:()=>null,inUse:()=>false,inBreak:()=>false};
 const {store,warmup,advance}=fixture(t,{pacer,sessions:true,putDown:async({device})=>{downs.push(device.id);if(fails-->0)throw Error('adb');}});
 const round=async(ms=2000)=>{advance(ms);warmup.tick();await warmup.active.get(phone)?.done;};
 await round();await round();
 assert.equal(downs.length,1,'the key failed: not again at once');
 await round(5*60000);await round();
 assert.equal(downs.length,2);
 for(const owner of ['discovery:pipeline:x','external:pipeline:console:person']){
  const lease=store.externalLease(phone,owner);
  await round();store.releaseExternal(lease);await round();await round();
 }
 assert.equal(downs.length,4);
});
