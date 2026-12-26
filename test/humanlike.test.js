'use strict';
// Pacing, input evidence and warm-up sessions. (Screens and gestures: phone-dialogs.test.js.)
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../service/store');
const {Pacer,loadProfile,localDay}=require('../service/pacer');
const {createInputLog,describeInput}=require('../service/input_log');
const {PhoneWarmup}=require('../service/phone_warmup');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR;
const REDMI='android:7e9c701e',ONEPLUS='android:c7dee0b3';
const profile=loadProfile('human_v1');
// Usage blocks and speed levels are off unless a test asks for them, so the
// other pacing rules can be checked at any hour.
// Always the same draws: a random one here made the suite fail now and then, and with it every fix draft.
const seeded=(seed=42)=>()=>{seed=(seed*1664525+1013904223)>>>0;return seed/4294967296;};
function pacing(t,start,{usage=false,speed=false,random=seeded(),probation=null,devices=null}={}){
 let now=start;const store=new Store(':memory:',{now:()=>now});
 store.register({id:REDMI,kind:'android',serial:'7e9c701e'});store.register({id:ONEPLUS,kind:'android',serial:'c7dee0b3'});
 store.register({id:'web:xhs:default',kind:'web'});
 t.after(()=>store.close());
 const prof=JSON.parse(JSON.stringify(profile));
 for(const k of ["android","web"]){if(!usage)delete prof[k].usage;if(!speed)delete prof[k].speed;}
 // The live config may hold a dated probation; tests set their own.
 if(probation)prof.android.probation=probation;else delete prof.android.probation;
 // So may per-device caps and exclusions; tests that check them ask for them.
 for(const k of ['android','web']){if(devices)prof[k].devices=devices;else delete prof[k].devices;}
 const pacer=new Pacer(store,prof,{now:()=>now,random});
 return {store,pacer,at:value=>{now=value;},now:()=>now};
}
// 14:00 local on an ordinary day: both phones awake.
const afternoon=localDay(Date.UTC(2026,10,27,6))+14*HOUR;

test('gaps between items vary within the profile bounds and a device waits for its gap',t=>{
 const f=pacing(t,afternoon),gaps=[];f.pacer.profile.android.hourly_cap=0;
 f.pacer.state(REDMI);f.at(afternoon+60000);
 for(let i=0;i<200;i++){
  assert.equal(f.pacer.ready(REDMI),true);
  f.pacer.started(REDMI);f.pacer.finished(REDMI);
  assert.equal(f.pacer.ready(REDMI),false);
  const st=f.pacer.state(REDMI);if(st.state==='gap')gaps.push(st.until-f.now());f.at(st.until);
  while(!f.pacer.ready(REDMI))f.at(f.pacer.state(REDMI).until);
 }
 const real=gaps.filter(g=>g<=30000);
 assert.ok(real.every(g=>g>=8000&&g<=30000),'a phone never goes below its 8-15 s floor');
 assert.ok(new Set(real.map(g=>Math.round(g/10))).size>100,'gaps must not repeat a fixed value');
 const sorted=[...real].sort((a,b)=>a-b),median=sorted[sorted.length>>1];
 assert.ok(median>8000&&median<16000,'median inside the 8-15 s floor band: '+median);
});

test('a run of items is followed by a short break and the daily cap stops the device',t=>{
 const f=pacing(t,afternoon);f.pacer.profile.android.hourly_cap=0;f.at(afternoon+60000);let breaks=0;
 for(let i=0;i<120;i++){
  let st=f.pacer.state(REDMI);
  while(st.state!=='ready'){if(st.state==='break')breaks++;f.at(st.until);st=f.pacer.state(REDMI);}
  f.pacer.started(REDMI);f.pacer.finished(REDMI);
 }
 assert.ok(breaks>=3,'breaks after runs: '+breaks);
 f.at(f.now()+HOUR);
 assert.equal(f.pacer.state(REDMI).state,'daily_cap');
 assert.equal(f.pacer.view(REDMI).count,120);
 f.at(localDay(f.now())+DAY+15*HOUR);
 assert.equal(f.pacer.state(REDMI).state,'ready','a new day resets the cap');
});

test('the web account spreads its daily items: at most 12 per hour',t=>{
 const f=pacing(t,afternoon),WEB='web:xhs:default';f.at(afternoon+60000);
 const starts=[];let capped=0;
 for(let i=0;i<100;i++){
  let st=f.pacer.state(WEB);
  while(st.state!=='ready'){if(st.state==='hourly_cap')capped++;f.at(st.until);st=f.pacer.state(WEB);}
  starts.push(f.now());f.pacer.started(WEB);f.pacer.finished(WEB);
 }
 assert.ok(capped>0,'the hourly cap was reached');
 for(let i=0;i+12<starts.length;i++)assert.ok(starts[i+12]-starts[i]>=HOUR,'13 items within an hour at '+i);
 assert.ok(f.now()-afternoon>=7*HOUR,'100 items take most of the day, not two hours');
 const st=f.pacer.state(REDMI);
 assert.notEqual(st.state,'hourly_cap','phones have no hourly cap');
});

test('the two phones sleep at different times so one phone is always awake',t=>{
 const f=pacing(t,afternoon);let redmiSlept=0,oneplusSlept=0;
 for(let day=0;day<60;day++)for(let m=0;m<DAY;m+=10*MIN){
  const now=afternoon+day*DAY+m;
  const a=!!f.pacer.sleepWindow(REDMI,now),b=!!f.pacer.sleepWindow(ONEPLUS,now);
  assert.ok(!(a&&b),'both phones asleep at '+new Date(now).toISOString());
  redmiSlept+=a;oneplusSlept+=b;
 }
 // 10-minute ticks over 60 days: about five hours a night on average.
 assert.ok(redmiSlept/60>=24&&oneplusSlept/60>=27&&oneplusSlept/60<=33,'about five hours a night: '+redmiSlept/60+' '+oneplusSlept/60);
 assert.equal(f.pacer.sleepWindow('web:xhs:default',afternoon),null);
});

test('sleep windows move a little every day, around the same hours',t=>{
 const f=pacing(t,afternoon),starts=new Set();
 for(let day=1;day<=20;day++){
  const base=localDay(afternoon)+day*DAY;let from=null;
  for(let m=3*HOUR;m<12*HOUR;m+=MIN)if(f.pacer.sleepWindow(REDMI,base+m)){from=m;break;}
  assert.ok(from>=3.2*HOUR&&from<=7*HOUR,'Redmi falls asleep around 05:00: '+from/HOUR);
  starts.add(from);
 }
 assert.ok(starts.size>=10,'not the same minute every day');
 assert.ok(Math.max(...starts)-Math.min(...starts)>=15*MIN,'bed time moves with +-20m seeded jitter across days');
 assert.ok(f.pacer.sleepWindow('web:xhs:default',localDay(afternoon)+DAY+4*HOUR),'live web:xhs:default sleeps 02:00-06:30 CST');
 assert.equal(f.pacer.sleepWindow('web:xhs:default',localDay(afternoon)+DAY+8*HOUR),null,'live web:xhs:default is awake by 08:00 CST');
 f.store.register({id:'web:bili:default',kind:'web'});
 assert.equal(f.pacer.sleepWindow('web:bili:default',localDay(afternoon)+DAY+4*HOUR),null,'web:bili:default stays 24/7 with no sleep window');
});

test('after a break the first item waits 10-25 seconds more',t=>{
 // A fixed draw: with random gaps the next item's own gap can outlast the resume wait (flaky).
 const f=pacing(t,afternoon,{random:()=>.5});f.pacer.profile.android.hourly_cap=0;f.at(afternoon+60000);
 for(let i=0;i<200;i++){
  let st=f.pacer.state(REDMI);
  if(st.state==='break'){
   f.at(st.until);const next=f.pacer.state(REDMI);
   assert.equal(next.state,'gap');assert.ok(next.until-f.now()>=10000&&next.until-f.now()<=25000,'resume wait '+(next.until-f.now()));
   return;
  }
  while(st.state!=='ready'){f.at(st.until);st=f.pacer.state(REDMI);}
  f.pacer.started(REDMI,'profile.posts');f.pacer.finished(REDMI,null,f.now(),'profile.posts');
 }
 assert.fail('no break seen');
});

test('a second signal within a day escalates the brake to 18-24 hours (capped at 24h)',t=>{
 const f=pacing(t,afternoon);f.at(afternoon+60000);
 f.pacer.started(ONEPLUS);f.pacer.finished(ONEPLUS,'VERIFICATION_REQUIRED');
 const firstAt=f.now(),first=f.pacer.state(ONEPLUS);
 assert.equal(first.state,'brake');
 assert.ok(first.until>=firstAt+6*HOUR&&first.until<=firstAt+12*HOUR,'first brake is 6-12 hours');
 f.at(first.until);
 assert.notEqual(f.pacer.state(ONEPLUS).state,'brake');
 f.pacer.started(ONEPLUS);f.pacer.finished(ONEPLUS,'VERIFICATION_REQUIRED');
 const secondAt=f.now(),second=f.pacer.state(ONEPLUS);
 assert.equal(second.state,'brake');
 assert.ok(second.until>=secondAt+18*HOUR&&second.until<=secondAt+24*HOUR,'repeat brake is 18-24 hours, capped at 24h');
 const events=f.store.db.prepare("SELECT payload FROM events WHERE type='device.pacing_brake'").all().map(e=>JSON.parse(e.payload).repeat);
 assert.deepEqual(events,[false,true]);
 // A signal more than a day after the last one is treated as a first one.
 const g=pacing(t,afternoon);g.at(afternoon+60000);
 g.pacer.started(ONEPLUS);g.pacer.finished(ONEPLUS,'VERIFICATION_REQUIRED');
 g.at(afternoon+25*HOUR);
 g.pacer.started(ONEPLUS);g.pacer.finished(ONEPLUS,'VERIFICATION_REQUIRED');
 const againAt=g.now(),again=g.pacer.state(ONEPLUS);
 assert.ok(again.until>=againAt+6*HOUR&&again.until<=againAt+12*HOUR,'back to 6-12 hours after repeat window');
});

test('a detection signal brakes for 6-12 hours (respecting sleep if overnight), with no slowed phase',t=>{
 const f=pacing(t,afternoon);f.at(afternoon+60000);
 const start=f.now();
 f.pacer.started(ONEPLUS);f.pacer.finished(ONEPLUS,'XHS_ACCESS_RESTRICTED');
 const brake=f.pacer.state(ONEPLUS);
 assert.equal(brake.state,'brake');
 assert.ok(brake.until>=start+6*HOUR&&brake.until<=start+12*HOUR,'first brake rests 6-12 hours');
 f.pacer.started(REDMI);f.pacer.finished(REDMI,'NATIVE_DETAIL_BODY_UNOBSERVED');
 assert.equal(f.pacer.state(REDMI).state,'gap','ordinary item errors do not brake');
 f.at(brake.until);
 assert.notEqual(f.pacer.state(ONEPLUS).state,'brake');
 while(f.pacer.state(ONEPLUS).state==='sleep')f.at(f.pacer.state(ONEPLUS).until);
 f.pacer.started(ONEPLUS);f.pacer.finished(ONEPLUS);
 assert.ok(f.pacer.state(ONEPLUS).until-f.now()<=30000,'no 1.5x slowed phase after a brake');
});

test('pacing state survives a restart of the service',t=>{
 const f=pacing(t,afternoon);f.at(afternoon+60000);
 f.pacer.started(REDMI);f.pacer.finished(REDMI,'VERIFICATION_REQUIRED');
 const again=new Pacer(f.store,profile,{now:f.now});
 assert.equal(again.state(REDMI).state,'brake');assert.equal(again.view(REDMI).count,1);
});

test('input evidence is one JSON line per event and old days are pruned',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'input-log-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.writeFileSync(path.join(dir,'2026-01-01.jsonl'),'{}\n');
 let now=Date.UTC(2026,10,27,6);const log=createInputLog(dir,{now:()=>now});
 log('android:x',describeInput(['input','swipe','1','2','3','4','400']));
 log('android:x',describeInput(['am','start','-a','android.intent.action.VIEW','-d','xhsdiscover://item/'+'a'.repeat(24),'-p','com.xingin.xhs']));
 const files=fs.readdirSync(dir);assert.deepEqual(files,['2026-11-27.jsonl']);
 const lines=fs.readFileSync(path.join(dir,files[0]),'utf8').trim().split('\n').map(JSON.parse);
 assert.equal(lines[0].kind,'swipe');assert.deepEqual(lines[0].values,[1,2,3,4,400]);
 assert.equal(lines[1].kind,'open_link');assert.ok(!lines[1].target.includes('a'.repeat(24)));
 assert.equal(describeInput(['uiautomator','dump','/sdcard/x.xml']),null);
});

test('warm-up sessions are short daytime windows and likes have a daily budget',t=>{
 const store=new Store(':memory:');t.after(()=>store.close());
 store.register({id:REDMI,kind:'android',serial:'7e9c701e',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 const warmup=new PhoneWarmup(store,{},{browse:async()=>{},sessions:true});
 const day=localDay(Date.UTC(2026,10,27,6));
 warmup.plan(REDMI,day);
 const row=store.db.prepare('SELECT * FROM phone_warmup WHERE device_id=?').get(REDMI);
 const windows=JSON.parse(row.windows);
 // 2.5-3.5 h in 20-40 min sessions: between 4 and 11 of them.
 assert.ok(windows.length>=4&&windows.length<=11,'sessions: '+windows.length);
 for(const [from,to] of windows){assert.ok(from>=day+10*HOUR&&to<=day+23*HOUR);assert.ok(to-from<=40*MIN);}
 for(let i=1;i<windows.length;i++)assert.ok(windows[i][0]-windows[i-1][1]>=25*MIN);
 let liked=0;for(let i=0;i<20;i++)liked+=warmup.likeOk(REDMI,day);assert.equal(liked,8);
 assert.equal(warmup.inSession(REDMI,{...row,manual:0},windows[0][0]+MIN),true);
 assert.equal(warmup.inSession(REDMI,{...row,manual:0},windows[0][1]+MIN),false);
});

test('Web XHS operations can be kept on phones only',t=>{
 const {registerWebAdapters}=require('../service/web_adapters');
 const store=new Store(':memory:');t.after(()=>store.close());
 registerWebAdapters(store,{env:{CRAWLER_XHS_WEB_ENABLED:'true',CRAWLER_XHS_WEB_EXCLUDE:'search.posts'}});
 const ops=store.devices().find(d=>d.id==='web:xhs:default').capabilities.map(c=>c.operation);
 assert.ok(!ops.includes('search.posts'));assert.ok(ops.includes('post.detail'));
});

test('warm-up closes and reopens XHS once when Back cannot reach Home through stacked pages',async()=>{
 const {browseFeed}=require('../adapters/xhs-phone/warmup');
 const XHS='com.xingin.xhs',node=(text,extra={})=>({text,package:XHS,center:[200,350],width:400,height:700,...extra});
 const profile=[node('Notes'),node('Follow')],home=[node('首页'),node('发现'),node('图文,样本,来自作者,12赞',{clickable:'true'})];
 const commands=[];let restarted=false,reads=0;
 const adb={ui:async()=>{reads++;if(restarted&&reads>40)throw Object.assign(Error('STOP'),{code:'STOP'});return restarted?home:profile;},
  shell:async(...a)=>{commands.push(a.join(' '));if(a[0]==='am'&&a[1]==='force-stop')restarted=true;},tap:async()=>{},wait:async()=>{}};
 // After reaching Home it opens a card; the fixture has no post page, so it stops there.
 await assert.rejects(browseFeed(adb,{guard:()=>{},dwell:async()=>{},random:()=>0}),error=>error.code!=='WARMUP_HOME_UNCONFIRMED');
 assert.equal(commands.filter(c=>c==='am force-stop com.xingin.xhs').length,1);
 assert.ok(commands.filter(c=>c==='input keyevent 4').length>=6);
});

test('a phone on probation has lower day/hour caps and takes no search until the probation ends',t=>{
 const until=new Date(afternoon+2*DAY).toISOString();
 const f=pacing(t,afternoon,{probation:{[ONEPLUS]:{until,daily_cap:60,hourly_cap:10,exclude_ops:['search.posts']}}});
 assert.equal(f.pacer.settings(ONEPLUS).daily_cap,60);assert.equal(f.pacer.settings(REDMI).daily_cap,120,'the other phone keeps its caps');
 assert.equal(f.pacer.excludes(ONEPLUS,'search.posts'),true);assert.equal(f.pacer.excludes(ONEPLUS,'post.detail'),false);assert.equal(f.pacer.excludes(REDMI,'search.posts'),false);
 assert.equal(f.pacer.excludes(ONEPLUS,'search.posts',undefined,{pinned:true}),true,'probation holds even a pinned request');
 for(let i=0;i<10;i++){f.pacer.started(ONEPLUS,'post.detail');}
 assert.equal(f.pacer.state(ONEPLUS).state,'hourly_cap','10 an hour at most');
 f.at(afternoon+2*DAY+MIN);
 assert.equal(f.pacer.settings(ONEPLUS).daily_cap,120);assert.equal(f.pacer.excludes(ONEPLUS,'search.posts'),false,'back to normal after the probation');
});

// 12-05: web search back as a fallback, with its own small day/hour caps.
test('web search stops at its own hourly and daily caps; other web reads go on',t=>{
 const f=pacing(t,afternoon),WEB='web:xhs:default';
 assert.deepEqual(f.pacer.opCap(WEB,'search.posts'),profile.web.op_caps['search.posts'],'the live config caps web search');
 f.pacer.profile.web.op_caps={'search.posts':{daily:5,hourly:2}};
 f.pacer.started(WEB,'search.posts');f.pacer.started(WEB,'profile.posts');
 assert.equal(f.pacer.excludes(WEB,'search.posts'),false);
 f.pacer.started(WEB,'search.posts');
 assert.equal(f.pacer.excludes(WEB,'search.posts'),true,'2 an hour');
 assert.equal(f.pacer.excludes(WEB,'profile.posts'),false);assert.equal(f.pacer.excludes(REDMI,'search.posts'),false,'a phone has its own caps');
 for(const h of [1,2,3]){f.at(afternoon+h*HOUR+MIN);assert.equal(f.pacer.excludes(WEB,'search.posts'),false,`hour ${h}`);f.pacer.started(WEB,'search.posts');}
 assert.equal(f.pacer.excludes(WEB,'search.posts'),true,'5 a day');
 f.at(localDay(afternoon)+DAY+12*HOUR);
 assert.equal(f.pacer.excludes(WEB,'search.posts'),false,'a new day');
});

test('the worker does not give a probation phone an excluded operation',()=>{
 const store=new Store(':memory:');
 store.register({id:ONEPLUS,kind:'android',serial:'c7dee0b3',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 store.submit({schema_version:'crawler.request.v1',idempotency_key:'probation-1',platform:'xiaohongshu',operation:'post.detail',effort:'full',targets:[{post_id:'n1'}]});
 assert.equal(store.claim({accepts:(id,p)=>p.operation!=='post.detail'}),null);
 assert.ok(store.claim({accepts:()=>true}),'claimable once accepted');
 store.close();
});

// 12-05 18:37 (and 12-02 09:47): after two or three deep searches in a row the
// Redmi's next search found no page 2, and more searches went out 4-13 s apart.
// A phone now spaces its searches, rests search after a stalled page, and reads
// profiles meanwhile; the other phone is not held back.
test('a phone spaces its searches and rests search after a stalled page; other work goes on',t=>{
 const f=pacing(t,afternoon),cap=profile.android.op_caps['search.posts'];
 assert.deepEqual(f.pacer.opCap(REDMI,'search.posts'),cap,'the live config spaces phone search');
 assert.equal(f.pacer.excludes(REDMI,'search.posts'),false);
 f.pacer.started(REDMI,'search.posts');f.at(afternoon+3*MIN);f.pacer.finished(REDMI,null,f.now(),'search.posts');
 assert.equal(f.pacer.excludes(REDMI,'search.posts'),true,'no search right after a search');
 assert.equal(f.pacer.excludes(REDMI,'profile.posts'),false,'profiles meanwhile');
 assert.equal(f.pacer.excludes(ONEPLUS,'search.posts'),false,'the other phone may search');
 f.at(afternoon+3*MIN+cap.gap_min[1]*MIN+1000);
 assert.equal(f.pacer.excludes(REDMI,'search.posts'),false,'after the gap');
 f.pacer.started(REDMI,'search.posts');f.pacer.finished(REDMI,'SEARCH_NEXT_PAGE_UNAVAILABLE',f.now(),'search.posts');
 const stalled=f.now();
 f.at(stalled+cap.rest_after.min[0]*MIN-1000);
 assert.equal(f.pacer.excludes(REDMI,'search.posts'),true,'a stalled page rests search');
 assert.equal(f.pacer.excludes(REDMI,'profile.posts'),false);
 assert.ok(f.pacer.plan(REDMI).ops_resting['search.posts']>f.now(),'the plan shows the rest');
 f.at(stalled+cap.rest_after.min[1]*MIN+1000);
 assert.equal(f.pacer.excludes(REDMI,'search.posts'),false,'then it may search again');
 assert.equal(f.pacer.plan(REDMI).ops_resting,undefined);
 const rests=f.store.db.prepare("SELECT payload FROM events WHERE type='device.op_rest'").all().map(e=>JSON.parse(e.payload));
 assert.deepEqual(rests.map(e=>[e.device_id,e.operation,e.code]),[[REDMI,'search.posts','SEARCH_NEXT_PAGE_UNAVAILABLE']]);
});
test('a phone takes at most its hourly searches, even at the shortest gaps',t=>{
 const f=pacing(t,afternoon,{random:()=>0}),cap=profile.android.op_caps['search.posts'];let at=afternoon;
 for(let i=0;i<cap.hourly;i++){
  assert.equal(f.pacer.excludes(REDMI,'search.posts'),false,`search ${i+1}`);
  f.pacer.started(REDMI,'search.posts');at+=MIN;f.at(at);f.pacer.finished(REDMI,null,at,'search.posts');at+=cap.gap_min[0]*MIN+1000;f.at(at);
 }
 assert.equal(f.pacer.excludes(REDMI,'search.posts'),true,`${cap.hourly} an hour`);
});
// 12-05: each account has its own caps. OPPO took no search until its search
// page was fixed; a live OPPO search passed on 12-06 07:40 and it searches again.
test('each phone has its own day/hour caps and excluded operations; probation lowers them further',t=>{
 const live=profile.android.devices;
 assert.equal(live[REDMI].daily_cap,118,'the live config caps the Redmi steady-state at 118 (randomized [105,130])');
 assert.equal(live[ONEPLUS].daily_cap,118,'and OPPO at 118');
 assert.deepEqual(live[ONEPLUS].exclude_ops,['search.posts'],'OPPO permanently excludes phone search.posts');
 assert.deepEqual(live[REDMI].exclude_ops,['search.posts'],'Redmi permanently excludes phone search.posts');
 const f=pacing(t,afternoon,{devices:live});
 assert.equal(f.pacer.settings(REDMI).daily_cap,118);assert.equal(f.pacer.settings(ONEPLUS).daily_cap,118);
 assert.equal(f.pacer.settings(ONEPLUS).hourly_cap,20);assert.equal(f.pacer.settings('web:xhs:default').daily_cap,100,'web keeps its own');
 assert.equal(f.pacer.excludes(ONEPLUS,'search.posts'),true);assert.equal(f.pacer.excludes(ONEPLUS,'profile.posts'),false);
 assert.equal(f.pacer.excludes(REDMI,'search.posts'),true);assert.equal(f.pacer.excludes(REDMI,'profile.posts'),false);
 // A device's excluded operation (how OPPO was held back) still works.
 const held=pacing(t,afternoon,{devices:{...live,[ONEPLUS]:{...live[ONEPLUS],exclude_ops:['search.posts']}}});
 assert.equal(held.pacer.excludes(ONEPLUS,'search.posts'),true);assert.equal(held.pacer.excludes(ONEPLUS,'profile.posts'),false);
 assert.equal(held.pacer.excludes(ONEPLUS,'search.posts',undefined,{pinned:true}),false,'a request pinned to the device (a test of the fix) still runs');
 for(let i=0;i<140;i++)f.pacer.started(REDMI,'profile.posts');
 assert.equal(f.pacer.state(REDMI).state,'daily_cap','hits randomized daily cap (<=138)');
 const until=new Date(afternoon+DAY).toISOString();
 const g=pacing(t,afternoon,{devices:live,probation:{[REDMI]:{until,daily_cap:50}}});
 assert.equal(g.pacer.settings(REDMI).daily_cap,50,'probation is lower still');
 g.at(afternoon+DAY+MIN);assert.equal(g.pacer.settings(REDMI).daily_cap,118,'then the device cap again');
});

// 12-04 00:00-00:43: web read 23 profiles in 43 minutes, 11 at the end of one
// fixed hour window and 12 at the start of the next.
test('the hourly cap is a rolling hour: no window edge lets twice the cap through',t=>{
 const f=pacing(t,afternoon),WEB='web:xhs:default';
 f.at(afternoon);f.pacer.started(WEB);f.pacer.finished(WEB);
 for(let i=0;i<11;i++){f.at(afternoon+50*MIN+i*MIN);f.pacer.started(WEB);f.pacer.finished(WEB);}
 // 61 min: the first item left the hour, so one more fits (12 in the hour).
 f.at(afternoon+61*MIN);assert.equal(f.pacer.state(WEB).state,'ready');f.pacer.started(WEB);f.pacer.finished(WEB);
 // 62 min: a fixed window would have restarted at 61 and let 11 more through.
 f.at(afternoon+62*MIN);
 const st=f.pacer.state(WEB);
 assert.equal(st.state,'hourly_cap','12 already in the last hour');
 assert.equal(st.until,afternoon+50*MIN+HOUR,'free again an hour after the oldest of those 12');
});
test('a legacy live DB row with hour_start/hour_count keeps its last window count',t=>{
 const f=pacing(t,afternoon),WEB='web:xhs:default';
 f.store.db.exec('ALTER TABLE device_pacing ADD COLUMN hour_start INTEGER; ALTER TABLE device_pacing ADD COLUMN hour_count INTEGER;');
 f.at(afternoon);f.pacer.started(WEB);
 f.store.db.prepare("UPDATE device_pacing SET hour_times=NULL,hour_start=?,hour_count=12 WHERE device_id=?").run(afternoon,WEB);
 f.at(afternoon+30*MIN);assert.equal(f.pacer.state(WEB).state,'hourly_cap');
});

test('web keeps the last 10 of its day for campaign work; the cap itself holds for everyone',t=>{
 const WEB='web:xhs:default';
 const f=pacing(t,afternoon,{devices:{[WEB]:{reserve:{campaign:{daily:10}}}}});f.at(afternoon+MIN);
 const live=loadProfile('human_v1').web.devices[WEB].reserve.campaign.daily;
 assert.equal(live,10,'the live config keeps 10 web reads a day for campaign work');
 f.store.db.prepare('UPDATE device_pacing SET count=89 WHERE device_id=?').run(WEB);f.pacer.row(WEB);
 f.store.db.prepare('UPDATE device_pacing SET count=89 WHERE device_id=?').run(WEB);
 assert.equal(f.pacer.excludes(WEB,'profile.get'),false,'89 of 100: anyone');
 f.store.db.prepare('UPDATE device_pacing SET count=90 WHERE device_id=?').run(WEB);
 assert.equal(f.pacer.excludes(WEB,'profile.get'),true,'90 of 100: the rest is kept');
 assert.equal(f.pacer.excludes(WEB,'link.resolve',undefined,{priority:'background'}),true);
 assert.equal(f.pacer.excludes(WEB,'link.resolve',undefined,{priority:'campaign'}),false,'campaign work uses the reserve');
 assert.equal(f.pacer.reserved(REDMI),false,'phones keep no reserve');
 f.store.db.prepare('UPDATE device_pacing SET count=100 WHERE device_id=?').run(WEB);
 assert.equal(f.pacer.state(WEB).state,'daily_cap','the day cap still stops campaign work too');
});
test('background work leaves the web its last 40: 30 for normal work, then the campaign 10 (12-06 pm)',t=>{
 const WEB='web:xhs:default';
 const f=pacing(t,afternoon,{devices:{[WEB]:{reserve:{campaign:{daily:10},normal:{daily:30}}}}});f.at(afternoon+MIN);
 const live=loadProfile('human_v1').web.devices[WEB].reserve;
 assert.deepEqual([live.campaign.daily,live.normal.daily],[10,30],'live: background stops at 60, normal at 90');
 f.pacer.row(WEB);
 const at=(n,priority)=>{f.store.db.prepare('UPDATE device_pacing SET count=? WHERE device_id=?').run(n,WEB);return f.pacer.excludes(WEB,'profile.posts',undefined,{priority});};
 assert.equal(at(59,'background'),false,'59 of 100: background still reads');
 assert.equal(at(60,'background'),true,'60: background stops');
 assert.equal(at(60,'normal'),false,'a food search still finds the web');
 assert.equal(at(89,'normal'),false);
 assert.equal(at(90,'normal'),true,'90: the campaign 10 stays');
 assert.equal(at(99,'campaign'),false);
 assert.equal(f.pacer.reserved(REDMI,undefined,'background'),false,'phones keep no reserve');
});
test('the worker gives the web to a food search and leaves a background read waiting past 60',t=>{
 const {pacedAccepts}=require('../service/worker');
 const WEB='web:xhs:default';
 const f=pacing(t,afternoon,{devices:{[WEB]:{reserve:{campaign:{daily:10},normal:{daily:30}}}}});f.at(afternoon+MIN);
 f.store.register({id:WEB,kind:'web',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 f.pacer.row(WEB);f.store.db.prepare('UPDATE device_pacing SET count=70 WHERE device_id=?').run(WEB);
 const submit=(k,extra={})=>f.store.submit({schema_version:'crawler.request.v1',idempotency_key:k,platform:'xiaohongshu',operation:'post.detail',effort:'full',targets:[{post_id:k}],routing:{kinds:['web']},...extra});
 const background=submit('refresh',{priority:'background'});f.at(afternoon+2*MIN);
 const food=submit('food');
 const accepts=pacedAccepts(f.pacer);
 const c=f.store.claim({deviceIds:[WEB],accepts});
 assert.equal(c.request_id,food.id);
 f.store.commit(c,{done:true});
 assert.equal(f.store.claim({deviceIds:[WEB],accepts}),null,'the background read waits for a phone or tomorrow');
 assert.notEqual(f.store.request(background.id).state,'succeeded');
});
test('a brake reason shows only while the brake holds; afterwards it is history',t=>{
 const f=pacing(t,afternoon);f.at(afternoon+60000);
 f.pacer.started(REDMI);f.pacer.finished(REDMI,'VERIFICATION_REQUIRED');
 const held=f.pacer.view(REDMI);
 assert.equal(held.state,'brake');assert.equal(held.reason,'VERIFICATION_REQUIRED');
 f.at(held.until+DAY);
 const later=f.pacer.view(REDMI);
 assert.notEqual(later.state,'brake');
 assert.equal(later.reason,null,'a rest days later is not a verification');
 assert.equal(later.last_brake.reason,'VERIFICATION_REQUIRED');
});
test('the worker hands the reserved web to campaign work and leaves older food reads waiting',t=>{
 const {pacedAccepts}=require('../service/worker');
 const WEB='web:xhs:default';
 const f=pacing(t,afternoon,{devices:{[WEB]:{reserve:{campaign:{daily:10}}}}});f.at(afternoon+MIN);
 f.store.register({id:WEB,kind:'web',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 f.pacer.row(WEB);f.store.db.prepare('UPDATE device_pacing SET count=95 WHERE device_id=?').run(WEB);
 const submit=(k,extra={})=>f.store.submit({schema_version:'crawler.request.v1',idempotency_key:k,platform:'xiaohongshu',operation:'post.detail',effort:'full',targets:[{post_id:k}],routing:{kinds:['web']},...extra});
 const food=submit('food');f.at(afternoon+2*MIN);
 const campaign=submit('campaign',{priority:'campaign'});
 const accepts=pacedAccepts(f.pacer);
 const c=f.store.claim({deviceIds:[WEB],accepts});
 assert.equal(c.request_id,campaign.id);
 f.store.commit(c,{done:true});
 assert.equal(f.store.claim({deviceIds:[WEB],accepts}),null,'the food read waits for tomorrow or another device');
 assert.equal(f.store.request(food.id).state==='succeeded',false);
});
