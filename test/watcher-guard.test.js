'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../service/store');
const {DeviceModes}=require('../service/device_modes');
const {Watcher}=require('../tools/watcher/watcher');
const {Guard,summarize,check,parseAdvice,HUMAN_BASELINE,burstLimit}=require('../tools/watcher/guard');
const {dayKey}=require('../service/input_log');

const MIN=60000,HOUR=60*MIN,PHONE='android:p';
const START=Date.UTC(2026,10,27,8);   // 16:00 local
const caps=[{platform:'xiaohongshu',operation:'profile.posts'},{platform:'xiaohongshu',operation:'search.posts'}];

function setup(t,{advice='VERDICT: ok\nWHY: Normal browsing.\nSUGGEST: none',serviceUp=true,envExtra={}}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'guard-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const runtime=path.join(dir,'runtime'),env={FEISHU_APP_ID:'app',PIPELINE_AGENT_APP_SECRET:'secret',FEISHU_CHAT_ID:'chat',...envExtra};
 fs.mkdirSync(path.join(runtime,'input-log'),{recursive:true});
 let now=START;
 const store=new Store(path.join(runtime,'queue.db'),{now:()=>now});
 store.register({id:PHONE,kind:'android',serial:'p',capabilities:caps});
 const modes=new DeviceModes(store);
 const calls=[];let reply=advice;
 // Fake model, Feishu and crawler service. The service applies a mode change for real.
 const fetchImpl=async(url,options)=>{
  const body=JSON.parse(options?.body||'{}');calls.push({url,body});
  if(url.endsWith('/v1/devices/mode')){
   if(!serviceUp)throw new TypeError('fetch failed');
   return {ok:true,json:async()=>modes.set(body.device_id,body)};
  }
  const json=url.includes('tenant_access_token')?{tenant_access_token:'t'}:url.includes('chat/completions')?{choices:[{message:{content:reply}}]}:{code:0};
  return {ok:true,json:async()=>json};
 };
 const watcher=()=>{
  const w=new Watcher({runtime,env,now:()=>now,fetchImpl,service:{url:'http://svc',token:'k'}});
  w.guard=new Guard(w,{profile:{android:{gap_s:{median:8},rate:{ops:['profile.get','profile.posts'],per_hour:60,spread:[0.4,1.6]}}}});
  return w;
 };
 const log=events=>{for(const e of events)fs.appendFileSync(path.join(runtime,'input-log',dayKey(e.at)+'.jsonl'),JSON.stringify({device_id:PHONE,...e})+'\n');};
 return {runtime,store,modes,calls,watcher,log,at:v=>{now=v;},now:()=>now,setReply:r=>{reply=r;},
  llm:()=>calls.filter(c=>c.url.includes('chat/completions')),
  sent:()=>calls.filter(c=>c.url.includes('/im/v1/messages')).map(c=>JSON.parse(c.body.content).text),
  modeCalls:()=>calls.filter(c=>c.url.endsWith('/v1/devices/mode')).map(c=>c.body)};
}
// A calm hour: a deep link every 6 minutes, swipes 20 s apart in between.
const calm=end=>{const out=[];for(let at=end-HOUR+MIN;at<end;at+=20000)out.push({at,kind:'swipe',values:[1,2,3,4,300]});
 for(let at=end-HOUR+2*MIN;at<end;at+=6*MIN)out.push({at:at+5000,kind:'open_link',target:'xhsdiscover://user/ab…'});return out;};
// The 07:38 pattern: 20 profiles opened through deep links in 9 minutes.
const burst=end=>{const out=calm(end);for(let i=0;i<20;i++){const at=end-15*MIN+i*27000;out.push({at,kind:'keyevent',values:[4]},{at:at+300,kind:'open_link',target:'xhsdiscover://user/cd…'});}return out;};

test('summary counts inputs by kind, merges sub-second gestures and finds the longest deep-link run',()=>{
 const end=START,events=burst(end);
 const s=summarize(events,[{op:'profile.posts',state:'succeeded'},{op:'profile.posts',state:'failed'}],{from:end-HOUR,to:end});
 assert.equal(s.kinds.open_link,events.filter(e=>e.kind==='open_link').length);
 assert.ok(s.open_link_max_10min>=20,'all 20 burst links fall in one 10-minute window');
 assert.ok(s.actions<s.inputs,'BACK + deep link 300 ms apart is one gesture');
 assert.deepEqual(s.ops['profile.posts'],{n:2,failed:1});
 assert.deepEqual(check(s).map(h=>h.code),['OPEN_LINK_BURST']);
 assert.deepEqual(check(summarize(calm(end),[],{from:end-HOUR,to:end})),[],'a calm hour passes');
});

test('the fast-input rule needs more than 30 gestures with a p10 gap under 2 s',()=>{
 const fast=[];for(let i=0;i<40;i++)fast.push({at:START-HOUR+i*1500,kind:'swipe'});
 assert.deepEqual(check(summarize(fast,[],{from:START-HOUR,to:START})).map(h=>h.code),['FAST_INPUT']);
 assert.deepEqual(check(summarize(fast.slice(0,25),[],{from:START-HOUR,to:START})),[],'too few gestures to judge');
 // touch+tap pairs 100 ms apart are one gesture each, 6 s apart: human.
 const taps=[];for(let i=0;i<40;i++)taps.push({at:START-HOUR+i*6000,kind:'touch'},{at:START-HOUR+i*6000+100,kind:'tap'});
 assert.deepEqual(check(summarize(taps,[],{from:START-HOUR,to:START})),[]);
});

test('a rule hit pauses the phone 60-120 min, alerts with numbers, and the model only explains',async t=>{
 const f=setup(t,{advice:'VERDICT: ok\nWHY: Twenty profiles were opened by deep link in nine minutes.\nSUGGEST: set pace to 3 and raise the daily cap'});
 f.modes.set(PHONE,{mode:'crawl'});
 f.log(burst(START));
 const w=f.watcher();
 await w.guard.cycle(START);
 const [mode]=f.modeCalls();
 assert.equal(mode.mode,'off');assert.ok(mode.hours>=1&&mode.hours<=2,'pause between 60 and 120 minutes');
 assert.equal(f.modeCalls().length,1,'the model asked for more speed; nothing else was called');
 assert.equal(f.llm().length,1);
 const [text]=f.sent();
 assert.ok(!text.includes('<at user_id="all">'),'@All is disabled by default');assert.match(text,/paused android:p for \d+ min/);
 assert.match(text,/OPEN_LINK_BURST: \d+ deep links opened within 10 min \(limit 15, from the service cap 60\/h\)/);
 assert.match(text,/Suggestion: set pace to 3/,'the model text is shown, not acted on');
 assert.ok(!/[가-힣]/.test(text),'English for partners');
 assert.equal(f.modes.get(PHONE).mode,'off');
 const record=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','guard.jsonl'),'utf8').trim());
 assert.equal(record.hits[0].code,'OPEN_LINK_BURST');
 // While paused the phone is not reviewed again and the model is not asked.
 f.at(START+30*MIN);await w.guard.cycle(f.now());
 assert.equal(f.llm().length,1);assert.equal(f.modeCalls().length,1);
});

test('after the pause the previous mode comes back, unless a person changed it',async t=>{
 const f=setup(t);
 f.modes.set(PHONE,{mode:'crawl',projects:['food']});
 f.log(burst(START));
 const w=f.watcher();await w.guard.cycle(START);
 const until=w.state.guard.pauses[PHONE].until;
 f.at(until+MIN);await w.guard.cycle(f.now());
 assert.deepEqual(f.modeCalls().at(-1),{device_id:PHONE,mode:'crawl',projects:['food'],topics:[]});
 assert.equal(f.modes.get(PHONE).mode,'crawl');assert.equal(w.state.guard.pauses[PHONE],undefined);

 const g=setup(t);
 g.modes.set(PHONE,{mode:'crawl'});g.log(burst(START));
 const w2=g.watcher();await w2.guard.cycle(START);
 g.modes.set(PHONE,{mode:'nurture'});   // a person decided during the pause
 g.at(w2.state.guard.pauses[PHONE].until+MIN);await w2.guard.cycle(g.now());
 assert.equal(g.modeCalls().length,1,'only the pause itself');assert.equal(g.modes.get(PHONE).mode,'nurture');
});

// Swipes only, plus n profile deep links (BACK + link) spread over 9 minutes.
const links=(end,n)=>{const out=[];for(let at=end-HOUR+MIN;at<end;at+=20000)out.push({at,kind:'swipe',values:[1,2,3,4,300]});
 for(let i=0;i<n;i++){const at=end-15*MIN+Math.round(i*9*MIN/n);out.push({at,kind:'keyevent',values:[4]},{at:at+300,kind:'open_link',target:'xhsdiscover://user/ef…'});}return out;};

test('the deep-link burst limit uses fixed pace=1, ignores legacy pace=0.6446, and works on fresh Pacer DB without pace column',async t=>{
 // max(8, ceil(per_hour x pace / 6 x 1.5))
 assert.equal(burstLimit(60,1),15);assert.equal(burstLimit(60,1.2),18);assert.equal(burstLimit(60,0.5),8);
 const at=n=>summarize(links(START,n),[],{from:START-HOUR,to:START});
 assert.equal(at(12).open_link_max_10min,12);
 assert.deepEqual(check(at(12),HUMAN_BASELINE,{linkLimit:burstLimit(60,1)}),[],'12 in 10 min at pace 1.0 is the cap rate, not a burst');
 assert.deepEqual(check(at(20),HUMAN_BASELINE,{linkLimit:burstLimit(60,1)}).map(h=>h.code),['OPEN_LINK_BURST'],'the 07:38 pattern still fires');

 const run=async(n)=>{
  const f=setup(t);
  f.log(links(START,n));
  const w=f.watcher();await w.guard.cycle(START);
  return {paused:f.modeCalls().length===1,text:f.sent()[0]||'',limits:w.guard.limits(PHONE)};
 };
 const calm12=await run(12);
 assert.equal(calm12.paused,false);assert.equal(calm12.limits.pace,1);assert.equal(calm12.limits.linkLimit,15);
 const burst20=await run(20);
 assert.equal(burst20.paused,true);
 assert.match(burst20.text,/20 deep links opened within 10 min \(limit 15, from the service cap 60\/h\)/);

 // (a) Legacy queue.db row with frozen pace=0.644608916217797 MUST NOT double-stack or shrink cap
 const {Pacer,loadProfile}=require('../service/pacer');
 const OPPO='android:c7dee0b3',REDMI='android:7e9c701e';
 const legacy=setup(t);
 legacy.store.register({id:OPPO,kind:'android',serial:'c7dee0b3',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 legacy.store.db.exec('CREATE TABLE IF NOT EXISTS device_pacing(device_id TEXT PRIMARY KEY, pace REAL, last_brake_at INTEGER, brake_until INTEGER)');
 legacy.store.db.prepare('INSERT INTO device_pacing(device_id,pace,last_brake_at,brake_until) VALUES (?,?,?,?)').run(OPPO,0.644608916217797,START-2*HOUR,START-HOUR);
 const wLegacy=legacy.watcher(),gLegacy=new Guard(wLegacy);
 assert.deepEqual({pace:gLegacy.limits(OPPO,START).pace,cap:gLegacy.limits(OPPO,START).cap},{pace:1,cap:13},'24h post-Class-C cap stays 13/h, never 8/h');
 assert.deepEqual({pace:gLegacy.limits(OPPO,START+48*HOUR).pace,cap:gLegacy.limits(OPPO,START+48*HOUR).cap},{pace:1,cap:20},'steady cap restores to 20/h, never stuck at 12/h');

 // (b) Fresh Pacer-initialized device_pacing table with NO pace column MUST NOT throw SqliteError
 const fresh=setup(t);
 fresh.store.register({id:REDMI,kind:'android',serial:'7e9c701e',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 const pacer=new Pacer(fresh.store,loadProfile('human_v1'),{now:()=>START,random:()=>0.5});
 pacer.row(REDMI,START);
 assert.equal(fresh.store.db.pragma('table_info(device_pacing)').some(c=>c.name==='pace'),false,'fresh Pacer table has no pace column');
 const wFresh=fresh.watcher(),gFresh=new Guard(wFresh);
 assert.deepEqual({pace:gFresh.limits(REDMI,START).pace,cap:gFresh.limits(REDMI,START).cap},{pace:1,cap:20},'fresh DB steady cap is 20/h');
 await gFresh.preflight(START);
 pacer.finished(REDMI,'XHS_ACCOUNT_RESTRICTED',START,'profile.posts');
 const brakeEnd=pacer.view(REDMI,START).brake_until;
 assert.deepEqual({pace:gFresh.limits(REDMI,brakeEnd+HOUR).pace,cap:gFresh.limits(REDMI,brakeEnd+HOUR).cap},{pace:1,cap:13},'fresh DB 24h post-Class-C cap is 13/h');
 assert.deepEqual({pace:gFresh.limits(REDMI,brakeEnd+25*HOUR).pace,cap:gFresh.limits(REDMI,brakeEnd+25*HOUR).cap},{pace:1,cap:20},'fresh DB restores to 20/h after 24h');
});

test('when the service cannot pause, the alert says so and asks a person',async t=>{
 const f=setup(t,{serviceUp:false});
 f.log(burst(START));
 const w=f.watcher();await w.guard.cycle(START);
 const [text]=f.sent();
 assert.match(text,/could not pause android:p \(MODE_UNREACHABLE\)/);assert.match(text,/fleetctl set android:p off/);
 assert.equal(w.state.guard.pauses[PHONE],undefined);
});

test('without a rule hit the model may only recommend a pause on near-threshold hours, reported but not applied',async t=>{
 const f=setup(t,{advice:'VERDICT: pause\nWHY: Swipes look evenly spaced.\nSUGGEST: vary the scroll length',envExtra:{FEISHU_INFRA_CHAT_ID:'infra'}});
 f.log(links(START,11));   // 11/15 = 73% of link limit: near-threshold without firing rule
 const w=f.watcher();await w.guard.cycle(START);
 assert.equal(f.modeCalls().length,0,'no mode change');
 const [text]=f.sent();
 assert.match(text,/the local model suggests pausing android:p \(not applied; the fixed rules did not fire\)/);
 assert.ok(!text.includes('<at'),'a suggestion is not an @All alert');
 f.setReply('VERDICT: ok\nWHY: Fine.\nSUGGEST: none');
 f.log(links(START+HOUR,11));f.at(START+HOUR);await w.guard.cycle(f.now());
 assert.equal(f.sent().length,1,'an ok review sends nothing');
 assert.equal(f.llm().length,2,'one model call per phone per hour when near threshold');
});

test('Q3 regression: clean calm hours (<70% of thresholds) take 0-LLM fast path and hit prompts clarify rules already fired',async t=>{
 const f=setup(t);
 f.log(calm(START));
 const w=f.watcher();await w.guard.cycle(START);
 assert.equal(f.llm().length,0,'calm hour must not burn a Qwen call');
 const rec=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','guard.jsonl'),'utf8').trim());
 assert.equal(rec.advice.verdict,'ok');
 assert.equal(rec.advice.by,'rules');
 // When a rule hit fires, system prompt must state fixed rules ALREADY FIRED
 f.log(burst(START+HOUR));f.at(START+HOUR);await w.guard.cycle(f.now());
 assert.equal(f.llm().length,1);
 assert.match(f.llm()[0].body.messages[0].content,/ALREADY FIRED/);
});

test('model calls are bounded: idle, off or already-reviewed phones are skipped',async t=>{
 const f=setup(t);
 f.log(calm(START).slice(0,5));   // 5 inputs: idle
 const w=f.watcher();await w.guard.cycle(START);
 assert.equal(f.llm().length,0);
 f.log(links(START+HOUR,11));f.modes.set(PHONE,{mode:'off'});
 f.at(START+HOUR);await w.guard.cycle(f.now());
 assert.equal(f.llm().length,0,'a phone switched off is not reviewed');
 f.modes.set(PHONE,{mode:'mixed'});f.log(links(START+2*HOUR,11));
 f.at(START+2*HOUR);await w.guard.cycle(f.now());
 f.at(START+2*HOUR+20*MIN);await w.guard.cycle(f.now());
 assert.equal(f.llm().length,1,'at most one call within the hour');
 assert.deepEqual(parseAdvice('free text only'),{verdict:'ok',why:'free text only',suggest:null});
});

function profiles(store,n,{key='job',context={pipeline:'food-round-3'},routing}={}){
 for(let i=0;i<n;i++)store.submit({schema_version:'crawler.request.v1',idempotency_key:`${key}-${i}`,platform:'xiaohongshu',operation:'profile.posts',
  effort:'auto',targets:[{user_id:'u'+String(i).padStart(4,'0')}],context,...(routing?{routing}:{})},'pipeline');
}

test('pre-flight: a bulk profile job above 60 x speed per hour posts one informational note',async t=>{
 const f=setup(t,{envExtra:{FEISHU_INFRA_CHAT_ID:'infra'}});
 const w=f.watcher();
 f.at(START+MIN);profiles(f.store,100);
 await w.guard.cycle(f.now());
 const notes=f.sent().filter(s=>s.includes('pre-flight'));
 assert.equal(notes.length,1);
 assert.match(notes[0],/job "food-round-3" \(100 new requests, profile\.posts\)/);
 assert.match(notes[0],/android:p: about \d+ profile reads .* cap 60\/h/);
 assert.match(notes[0],/service cap holds the extra back/);
 assert.ok(!notes[0].includes('<at'));
 assert.equal(f.modeCalls().length,0,'informational only');
 f.at(START+10*MIN);profiles(f.store,50,{key:'more'});await w.guard.cycle(f.now());
 assert.equal(f.sent().filter(s=>s.includes('pre-flight')).length,1,'one note per job within 6 hours');
});

test('pre-flight counts work already queued, and stays quiet under the cap or for phones that take no queue work',async t=>{
 const f=setup(t,{envExtra:{FEISHU_INFRA_CHAT_ID:'infra'}});
 f.at(START-HOUR);profiles(f.store,200,{key:'old'});   // queued before the first start
 const w=f.watcher();
 f.at(START);profiles(f.store,30,{key:'small',context:{pipeline:'small'}});
 await w.guard.cycle(f.now());
 assert.equal(f.sent().filter(s=>s.includes('pre-flight')).length,1,'200 old + 30 new are queued: the new job is reported');
 const g=setup(t);
 const w2=g.watcher();
 g.at(START+MIN);profiles(g.store,40);await w2.guard.cycle(g.now());
 assert.equal(g.sent().filter(s=>s.includes('pre-flight')).length,0,'40 in an hour is under 60');
 g.modes.set(PHONE,{mode:'nurture'});
 g.at(START+2*MIN);profiles(g.store,100,{key:'b',context:{pipeline:'other'}});await w2.guard.cycle(g.now());
 assert.equal(g.sent().filter(s=>s.includes('pre-flight')).length,0,'a nurturing phone takes no queue work');
 assert.equal(HUMAN_BASELINE.profile_cap_per_pace,60);
});

test('the watcher runs the guard each cycle and shows active pauses in status.json',async t=>{
 const f=setup(t);
 f.log(burst(START));
 const w=f.watcher();await w.cycle();
 const status=JSON.parse(fs.readFileSync(path.join(f.runtime,'watcher','status.json'),'utf8'));
 assert.deepEqual(Object.keys(status.guard.pauses),[PHONE]);
 assert.deepEqual(status.guard.pauses[PHONE].codes,['OPEN_LINK_BURST']);
});

test('the guard takes the hours of sleep from the settings the service uses',t=>{
 const f=setup(t),w=f.watcher(),guard=new Guard(w),id='android:c7dee0b3';
 const {Pacer,loadProfile}=require('../service/pacer');
 f.store.register({id,kind:'android',serial:'c7dee0b3',capabilities:caps});
 const pacer=new Pacer(f.store,loadProfile('human_v1'),{now:f.now});
 const hours=asleep=>Array.from({length:48},(_,h)=>asleep(START+h*HOUR)?'z':'.').join('');
 assert.equal(hours(at=>guard.asleep(id,at)),hours(at=>!!pacer.sleepWindow(id,at)));
 assert.match(hours(at=>guard.asleep(id,at)),/zzz/);
});
