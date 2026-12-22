'use strict';
// Pacing, gesture variety, dialog handling, input evidence and warm-up sessions.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../service/store');
const {Pacer,loadProfile,localDay}=require('../service/pacer');
const {XhsNavigation}=require('../adapters/xhs-phone/navigation');
const {createInputLog,describeInput}=require('../service/input_log');
const {PhoneWarmup}=require('../service/phone_warmup');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR;
const REDMI='android:7e9c701e',ONEPLUS='android:c7dee0b3';
const profile=loadProfile('human_v1');
// Usage blocks and speed levels are off unless a test asks for them, so the
// other pacing rules can be checked at any hour.
function pacing(t,start,{usage=false,speed=false,random,probation=null,devices=null}={}){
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
 const pacer=new Pacer(store,prof,{now:()=>now,...(random?{random}:{})});
 return {store,pacer,at:value=>{now=value;},now:()=>now};
}
// 14:00 local on an ordinary day: both phones awake.
const afternoon=localDay(Date.UTC(2026,10,27,6))+14*HOUR;

test('gaps between items vary within the profile bounds and a device waits for its gap',t=>{
 const f=pacing(t,afternoon),gaps=[];
 f.pacer.state(REDMI);f.at(afternoon+60000);
 for(let i=0;i<200;i++){
  assert.equal(f.pacer.ready(REDMI),true);
  f.pacer.started(REDMI);f.pacer.finished(REDMI);
  assert.equal(f.pacer.ready(REDMI),false);
  const st=f.pacer.state(REDMI);gaps.push(st.until-f.now());f.at(st.until);
  while(!f.pacer.ready(REDMI))f.at(f.pacer.state(REDMI).until);
 }
 const real=gaps.filter(g=>g<=30000);
 assert.ok(real.every(g=>g>=8000&&g<=30000),'a phone never goes below its 8-15 s floor');
 assert.ok(new Set(real.map(g=>Math.round(g/10))).size>100,'gaps must not repeat a fixed value');
 const sorted=[...real].sort((a,b)=>a-b),median=sorted[sorted.length>>1];
 assert.ok(median>8000&&median<16000,'median inside the 8-15 s floor band: '+median);
});

test('a run of items is followed by a short break and the daily cap stops the device',t=>{
 const f=pacing(t,afternoon);f.at(afternoon+60000);let breaks=0;
 for(let i=0;i<400;i++){
  let st=f.pacer.state(REDMI);
  while(st.state!=='ready'){if(st.state==='break')breaks++;f.at(st.until);st=f.pacer.state(REDMI);}
  f.pacer.started(REDMI);f.pacer.finished(REDMI);
 }
 assert.ok(breaks>=10,'breaks after runs: '+breaks);
 f.at(f.now()+HOUR);
 assert.equal(f.pacer.state(REDMI).state,'daily_cap');
 assert.equal(f.pacer.view(REDMI).count,400);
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

test('profile visits come in short runs with a break, other operations keep the long burst',t=>{
 const f=pacing(t,afternoon);f.at(afternoon+60000);
 const run=[],other=[];let n=0;
 for(let i=0;i<60;i++){
  let st=f.pacer.state(REDMI);
  while(st.state!=='ready'){if(st.state==='break'){run.push(n);n=0;}f.at(st.until);st=f.pacer.state(REDMI);}
  f.pacer.started(REDMI,'profile.posts');f.pacer.finished(REDMI,null,f.now(),'profile.posts');n++;
 }
 assert.ok(run.length>=3,'breaks: '+run);
 // A general burst break can cut a run short; a run never exceeds 12.
 assert.ok(run.every(k=>k>=1&&k<=12),'runs of at most 12 profiles: '+run);
 assert.ok([...run].sort((a,b)=>a-b)[run.length>>1]>=6,'most runs are 6-12: '+run);
 const g=pacing(t,afternoon);g.at(afternoon+60000);n=0;
 for(let i=0;i<40;i++){
  let st=g.pacer.state(REDMI);
  while(st.state!=='ready'){if(st.state==='break'){other.push(n);n=0;}g.at(st.until);st=g.pacer.state(REDMI);}
  g.pacer.started(REDMI,'search.posts');g.pacer.finished(REDMI,null,g.now(),'search.posts');n++;
 }
 assert.ok(other.every(k=>k>=20&&k<=35),'searches keep the 20-35 burst: '+other);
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
 assert.ok(Math.max(...starts)-Math.min(...starts)>=HOUR,'bed time moves by an hour or more across days');
 assert.ok(f.pacer.sleepWindow('web:xhs:default',localDay(afternoon)+DAY+4*HOUR),'live web:xhs:default sleeps 02:00-06:30 CST');
 assert.equal(f.pacer.sleepWindow('web:xhs:default',localDay(afternoon)+DAY+8*HOUR),null,'live web:xhs:default is awake by 08:00 CST');
 f.store.register({id:'web:bili:default',kind:'web'});
 assert.equal(f.pacer.sleepWindow('web:bili:default',localDay(afternoon)+DAY+4*HOUR),null,'web:bili:default stays 24/7 with no sleep window');
});

test('a phone is used 7-9 hours a day in 30-120 minute blocks, never while asleep',t=>{
 const f=pacing(t,afternoon,{usage:true});
 for(let day=1;day<=20;day++){
  const noon=localDay(afternoon)+day*DAY+12*HOUR,use=f.pacer.usage(REDMI,noon);
  const total=use.blocks.reduce((a,[x,y])=>a+y-x,0);
  assert.ok(total>=7*HOUR-1&&total<=9*HOUR+1,'daily use '+total/HOUR);
  assert.ok(use.blocks.every(([x,y])=>y-x>=30*MIN-1&&y-x<=120*MIN+1),'block lengths');
  assert.ok(use.blocks.every(([x,y],k)=>x>=use.wake&&y<=use.bed&&(k===0||x>use.blocks[k-1][1])),'blocks inside the waking day, in order');
  const lengths=new Set(use.blocks.map(([x,y])=>Math.round((y-x)/MIN)));
  assert.ok(lengths.size>=Math.min(3,use.blocks.length),'blocks differ in length');
  for(let m=0;m<DAY;m+=7*MIN){const at=localDay(noon)+m;if(f.pacer.sleepWindow(REDMI,at))assert.notEqual(f.pacer.state(REDMI,at).state,'ready');}
 }
 const at=f.pacer.usage(REDMI,localDay(afternoon)+DAY+12*HOUR);
 const between=at.blocks[0][1]+60000;
 if(between<at.blocks[1][0])assert.equal(f.pacer.state(REDMI,between).state,'rest','put down between blocks');
 assert.equal(f.pacer.usage('web:xhs:default',afternoon),null,'the web account has no usage blocks');
});

test('a clean day speeds a device up 5%, a brake returns to the last clean level and caps the failed one',t=>{
 const f=pacing(t,afternoon,{speed:true});f.at(afternoon+60000);
 f.pacer.state(ONEPLUS);
 assert.equal(f.pacer.pace(ONEPLUS),1);
 f.at(f.now()+25*HOUR);assert.ok(Math.abs(f.pacer.pace(ONEPLUS)-1.05)<1e-9);
 f.at(f.now()+25*HOUR);assert.ok(Math.abs(f.pacer.pace(ONEPLUS)-1.1025)<1e-9);
 f.pacer.started(ONEPLUS);f.pacer.finished(ONEPLUS,'XHS_ACCESS_RESTRICTED');
 assert.ok(Math.abs(f.pacer.pace(ONEPLUS)-1.05)<1e-9,'back to the last clean level');
 f.at(f.now()+25*HOUR);assert.ok(Math.abs(f.pacer.pace(ONEPLUS)-1.05)<1e-9,'no speed-up for 48 h');
 f.at(f.now()+30*HOUR);assert.ok(Math.abs(f.pacer.pace(ONEPLUS)-1.05)<1e-9,'the failed level stays capped for 7 days');
 f.at(f.now()+7*DAY);f.pacer.pace(ONEPLUS);f.at(f.now()+25*HOUR);
 assert.ok(f.pacer.pace(ONEPLUS)>1.05,'after the cap expires it may try again');
});

test('a faster level shortens the gaps between items, on a phone never below the 8 s floor',t=>{
 const draw=(id,pace)=>{
  let seed=42;const rng=()=>{seed=(seed*1664525+1013904223)>>>0;return seed/4294967296;};
  const f=pacing(t,afternoon,{speed:true,random:rng});f.at(afternoon+60000);f.pacer.state(id);
  f.store.db.prepare('UPDATE device_pacing SET pace=?,pace_since=? WHERE device_id=?').run(pace,f.now(),id);
  const gaps=[];
  for(let i=0;i<50;i++){let st=f.pacer.state(id);while(st.state!=='ready'){f.at(st.until);st=f.pacer.state(id);}
   f.pacer.started(id);f.pacer.finished(id);const g=f.pacer.state(id);if(g.state==='gap')gaps.push(g.until-f.now());}
  const sorted=gaps.sort((a,b)=>a-b);
  return {sorted,median:sorted[sorted.length>>1]};
 };
 const slow=draw('web:xhs:default',1),fast=draw('web:xhs:default',2);
 assert.ok(fast.median<slow.median*0.75,'double speed shortens median gap: '+fast.median+' vs '+slow.median);
 assert.ok(fast.sorted[0]>=2999,'never below 3 s (rounding aside)');
 assert.ok(draw(REDMI,2).sorted[0]>=8000,'double speed does not break the phone floor');
});

test('after a break the first item waits 10-25 seconds more',t=>{
 // A fixed draw: with random gaps the next item's own gap can outlast the resume wait (flaky).
 const f=pacing(t,afternoon,{random:()=>.5});f.at(afternoon+60000);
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

test('a second signal within a day keeps the device off for the next waking day too',t=>{
 const f=pacing(t,afternoon);f.at(afternoon+60000);
 f.pacer.started(ONEPLUS);f.pacer.finished(ONEPLUS,'VERIFICATION_REQUIRED');
 const first=f.pacer.state(ONEPLUS);f.at(first.until);
 assert.notEqual(f.pacer.state(ONEPLUS).state,'brake');
 f.pacer.started(ONEPLUS);f.pacer.finished(ONEPLUS,'VERIFICATION_REQUIRED');
 const next=f.pacer.nextWake(ONEPLUS,f.now()),after=f.pacer.nextWake(ONEPLUS,next+MIN),second=f.pacer.state(ONEPLUS);
 assert.equal(second.state,'brake');
 assert.ok(after-next>=20*HOUR,'the wake after next is a day later');
 assert.ok(second.until>=after+10*MIN&&second.until<=after+40*MIN,'sits out the next waking day');
 const events=f.store.db.prepare("SELECT payload FROM events WHERE type='device.pacing_brake'").all().map(e=>JSON.parse(e.payload).repeat);
 assert.deepEqual(events,[false,true]);
 // A signal more than a day after the last one is treated as a first one.
 const g=pacing(t,afternoon);g.at(afternoon+60000);
 g.pacer.started(ONEPLUS);g.pacer.finished(ONEPLUS,'VERIFICATION_REQUIRED');
 g.at(afternoon+25*HOUR);
 g.pacer.started(ONEPLUS);g.pacer.finished(ONEPLUS,'VERIFICATION_REQUIRED');
 const wake=g.pacer.nextWake(ONEPLUS,g.now()),again=g.pacer.state(ONEPLUS);
 assert.ok(again.until>=wake+10*MIN&&again.until<=wake+40*MIN,'back after the next wake-up');
});

test('a detection signal ends the day: the device rests until shortly after its next wake-up, with no slowed phase',t=>{
 const f=pacing(t,afternoon);f.at(afternoon+60000);
 f.pacer.started(ONEPLUS);f.pacer.finished(ONEPLUS,'XHS_ACCESS_RESTRICTED');
 const brake=f.pacer.state(ONEPLUS),wake=f.pacer.nextWake(ONEPLUS,f.now());
 assert.equal(brake.state,'brake');
 assert.ok(wake>f.now()+6*HOUR,'the next wake is after tonight\'s sleep');
 assert.ok(brake.until>=wake+10*MIN&&brake.until<=wake+40*MIN,'rests until 10-40 min after waking');
 f.pacer.started(REDMI);f.pacer.finished(REDMI,'NATIVE_DETAIL_BODY_UNOBSERVED');
 assert.equal(f.pacer.state(REDMI).state,'gap','ordinary item errors do not brake');
 f.at(brake.until);
 assert.notEqual(f.pacer.state(ONEPLUS).state,'brake');
 f.pacer.started(ONEPLUS);f.pacer.finished(ONEPLUS);
 assert.ok(f.pacer.state(ONEPLUS).until-f.now()<=30000,'no 1.5x slowed phase after a brake');
});

test('profile reads never exceed 60 x speed level in any rolling hour and are spread, not burst',t=>{
 const f=pacing(t,afternoon,{speed:true});f.at(afternoon+60000);
 const starts=[];
 while(f.now()<afternoon+3*HOUR){
  const st=f.pacer.state(REDMI);
  if(st.state!=='ready'){f.at(Math.max(st.until,f.now()+1000));continue;}
  starts.push(f.now());f.pacer.started(REDMI,'profile.posts');f.at(f.now()+15000);f.pacer.finished(REDMI,null,f.now(),'profile.posts');
 }
 const cap=Math.floor(60*f.pacer.pace(REDMI,f.now()));
 for(const s of starts)assert.ok(starts.filter(x=>x>=s&&x<s+HOUR).length<=cap,'rolling hour within cap');
 for(const s of starts)assert.ok(starts.filter(x=>x>=s&&x<s+10*MIN).length<=Math.ceil(cap/6*2),'no 10-minute burst');
 const perHour=starts.length/3;
 assert.ok(perHour>=25&&perHour<=cap,'still reads at a useful pace: '+perHour.toFixed(1)+'/h');
 // Other operations are not spread this way.
 const g=pacing(t,afternoon);g.at(afternoon+60000);g.pacer.started(REDMI,'search.posts');g.pacer.finished(REDMI,null,g.now(),'search.posts');
 assert.ok(g.pacer.state(REDMI).until-g.now()<=30000);
});

test('web profile reads are spread over the hour, not read 12 at a time',t=>{
 const f=pacing(t,afternoon,{speed:true}),WEB='web:xhs:default';f.at(afternoon+60000);
 const live=profile.web.rate;
 assert.deepEqual(live.ops,['profile.get','profile.posts']);assert.equal(live.per_hour,12);
 const starts=[];
 while(f.now()<afternoon+4*HOUR){
  const st=f.pacer.state(WEB);
  if(st.state!=='ready'){f.at(Math.max(st.until,f.now()+1000));continue;}
  starts.push(f.now());f.pacer.started(WEB,'profile.posts');f.at(f.now()+10000);f.pacer.finished(WEB,null,f.now(),'profile.posts');
 }
 const pace=f.pacer.pace(WEB,f.now()),least=HOUR/12*0.4/pace;
 for(let i=1;i<starts.length;i++)assert.ok(starts[i]-starts[i-1]>=least-1,'reads '+((starts[i]-starts[i-1])/1000).toFixed(0)+'s apart at '+i);
 for(const s of starts)assert.ok(starts.filter(x=>x>=s&&x<s+HOUR).length<=12,'rolling hour within the web cap');
 for(const s of starts)assert.ok(starts.filter(x=>x>=s&&x<s+10*MIN).length<=Math.ceil(10*MIN/least),'no 10-minute run');
 const perHour=starts.length/4;
 assert.ok(perHour>=8&&perHour<=12,'still reads at a useful pace: '+perHour.toFixed(1)+'/h');
 // Searches keep their own spacing, not the profile rate.
 const g=pacing(t,afternoon);g.at(afternoon+60000);g.pacer.started(WEB,'search.posts');g.pacer.finished(WEB,null,g.now(),'search.posts');
 assert.ok(g.pacer.state(WEB).until-g.now()<=60000);
});

test('pacing state survives a restart of the service',t=>{
 const f=pacing(t,afternoon);f.at(afternoon+60000);
 f.pacer.started(REDMI);f.pacer.finished(REDMI,'VERIFICATION_REQUIRED');
 const again=new Pacer(f.store,profile,{now:f.now});
 assert.equal(again.state(REDMI).state,'brake');assert.equal(again.view(REDMI).count,1);
});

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
 for(const s of swipes){const [x0,y0,,y1,ms]=s.split(',').map(Number);assert.ok(x0>=1080*.3&&x0<=1080*.7);assert.ok(ms>=250&&ms<=650);assert.ok(y0!==y1);}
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

test('a phone on probation has lower day/hour caps and takes no search until the probation ends',t=>{
 const until=new Date(afternoon+2*DAY).toISOString();
 const f=pacing(t,afternoon,{probation:{[ONEPLUS]:{until,daily_cap:120,hourly_cap:40,exclude_ops:['search.posts']}}});
 assert.equal(f.pacer.settings(ONEPLUS).daily_cap,120);assert.equal(f.pacer.settings(REDMI).daily_cap,400,'the other phone keeps its caps');
 assert.equal(f.pacer.excludes(ONEPLUS,'search.posts'),true);assert.equal(f.pacer.excludes(ONEPLUS,'post.detail'),false);assert.equal(f.pacer.excludes(REDMI,'search.posts'),false);
 assert.equal(f.pacer.excludes(ONEPLUS,'search.posts',undefined,{pinned:true}),true,'probation holds even a pinned request');
 for(let i=0;i<40;i++){f.pacer.started(ONEPLUS,'post.detail');}
 assert.equal(f.pacer.state(ONEPLUS).state,'hourly_cap','40 an hour at most');
 f.at(afternoon+2*DAY+MIN);
 assert.equal(f.pacer.settings(ONEPLUS).daily_cap,400);assert.equal(f.pacer.excludes(ONEPLUS,'search.posts'),false,'back to normal after the probation');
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

// 12-05: each account has its own caps. OPPO took no search until its search
// page was fixed; a live OPPO search passed on 12-06 07:40 and it searches again.
test('each phone has its own day/hour caps and excluded operations; probation lowers them further',t=>{
 const live=profile.android.devices;
 assert.equal(live[REDMI].daily_cap,120,'the live config caps the Redmi steady-state at 120 (randomized [102,138])');
 assert.equal(live[ONEPLUS].daily_cap,120,'and OPPO at 120');
 assert.deepEqual(live[ONEPLUS].exclude_ops,['search.posts'],'OPPO permanently excludes phone search.posts');
 assert.deepEqual(live[REDMI].exclude_ops,['search.posts'],'Redmi permanently excludes phone search.posts');
 const f=pacing(t,afternoon,{devices:live});
 assert.equal(f.pacer.settings(REDMI).daily_cap,120);assert.equal(f.pacer.settings(ONEPLUS).daily_cap,120);
 assert.equal(f.pacer.settings(ONEPLUS).hourly_cap,18);assert.equal(f.pacer.settings('web:xhs:default').daily_cap,100,'web keeps its own');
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
 g.at(afternoon+DAY+MIN);assert.equal(g.pacer.settings(REDMI).daily_cap,120,'then the device cap again');
});

// 12-06: OPPO searches again, but fewer than the Redmi until it has been clean
// for a few days; it keeps the phones' spacing. The pace stops at 1.5.
test('a device can search less than the others and keeps the shared spacing',t=>{
 const live=profile.android.devices,shared=profile.android.op_caps['search.posts'];
 assert.deepEqual(live[ONEPLUS].op_caps['search.posts'],{daily:4,hourly:2},'the live config ramps OPPO search');
 const f=pacing(t,afternoon,{devices:live});
 assert.deepEqual(f.pacer.opCap(ONEPLUS,'search.posts'),{...shared,daily:4,hourly:2});
 assert.deepEqual(f.pacer.opCap(REDMI,'search.posts'),shared,'the Redmi keeps the phones’ caps');
 let at=afternoon;
 assert.equal(f.pacer.excludes(ONEPLUS,'search.posts'),true,'OPPO permanently excludes unpinned search.posts');
 for(let i=0;i<4;i++){f.at(at);assert.equal(f.pacer.excludes(ONEPLUS,'search.posts',undefined,{pinned:true}),false,'pinned search '+(i+1));f.pacer.started(ONEPLUS,'search.posts');f.pacer.finished(ONEPLUS,null,f.now(),'search.posts');at+=31*MIN;}
 f.at(at);assert.equal(f.pacer.excludes(ONEPLUS,'search.posts',undefined,{pinned:true}),true,'a fifth pinned search waits for tomorrow');
 assert.equal(f.pacer.excludes(REDMI,'search.posts'),true,'Redmi permanently excludes unpinned search.posts');
 assert.equal(f.pacer.excludes(REDMI,'search.posts',undefined,{pinned:true}),false,'OPPO cap does not spill over to Redmi');
 assert.equal(profile.android.speed.max,1.5);assert.equal(profile.web.speed.max,1.5,'the pace never passes 1.5');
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
test('a row from before the rolling hour keeps its last window count',t=>{
 const f=pacing(t,afternoon),WEB='web:xhs:default';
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
