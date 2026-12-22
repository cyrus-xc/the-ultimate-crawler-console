'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../service/store');
const {parallelism,normalize}=require('../service/contract');
function input(extra={}){return {schema_version:'crawler.request.v1',idempotency_key:'request',platform:'xiaohongshu',operation:'post.detail',effort:'full',targets:[{post_id:'n1'},{post_id:'n2'}],...extra};}
function phone(s,n=1,platform='xiaohongshu'){s.register({id:'phone'+n,serial:'SERIAL'+n,kind:'android',capabilities:[{platform,operation:'post.detail'}]});}
function setup(t,options={}){const s=new Store(':memory:',options);t.after(()=>s.close());return s;}
function done(s,c,key='note'){s.commit(c,{items:[{key,value:{observed_at:'2026-11-07T00:00:00Z',data:'original'}}],checkpoint:{last:key},done:true});}

test('effort uses compatible resources, rounds half up and permits singleton auto',()=>{
  for(const [n,full,half,auto,busy] of [[0,0,0,0,0],[1,1,1,1,1],[2,2,1,1,1],[3,3,2,2,1],[5,5,3,4,3]]){
    assert.equal(parallelism('full',n),full);assert.equal(parallelism('half',n),half);assert.equal(parallelism('auto',n),auto);assert.equal(parallelism('auto',n,true),busy);
  }
});
test('contract rejects unsupported operations, invalid target, unbounded limits, bad timestamps',()=>{
  for(const patch of [{operation:'arbitrary'}, {targets:[{uid:'wrong'}]}, {limits:{max_pages:0}}, {effort:'all'},
    {operation:'profile.posts',targets:[{user_id:'u'}],params:{published_after:'yesterday'}}, {context:{output_path:'/tmp'}}])assert.throws(()=>normalize(input(patch)));
});
test('idempotent submission is scoped and payload checked',t=>{
  const s=setup(t),r=s.submit(input());assert.equal(s.submit(input()).id,r.id);
  assert.throws(()=>s.submit(input({effort:'half'})),{code:'IDEMPOTENCY_CONFLICT'});
  assert.notEqual(s.submit(input(),'other').id,r.id);
});
test('single paginated target stays one indivisible work unit',t=>{
  const s=setup(t);for(let n=1;n<=3;n++)s.register({id:'phone'+n,serial:'s'+n,kind:'android',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
  s.submit(input({operation:'profile.posts',targets:[{user_id:'u'}]}));assert.ok(s.claim());assert.equal(s.claim(),null);
});
test('two physical devices parallelize while each remains exclusive',t=>{
  const s=setup(t);phone(s,1);phone(s,2);const r=s.submit(input());const a=s.claim(),b=s.claim();
  assert.notEqual(a.device_id,b.device_id);assert.equal(s.claim(),null);assert.throws(()=>s.externalLease(a.device_id,'manual'),{code:'DEVICE_BUSY'});
  done(s,a);done(s,b);assert.equal(s.request(r.id).state,'succeeded');
});
test('web resources are distinct per platform and reject unknown or malformed web ids',t=>{
  const s=setup(t);for(const [name,platform] of [['xhs','xiaohongshu'],['douyin','douyin']])s.register({id:`web:${name}:default`,kind:'web',capabilities:[{platform,operation:'post.detail'}]});
  s.submit(input());s.submit(input({idempotency_key:'douyin',platform:'douyin'}));const a=s.claim(),b=s.claim();assert.notEqual(a.device_id,b.device_id);assert.equal(s.claim(),null);
  assert.throws(()=>s.register({id:'web:unknown:second',kind:'web'}),{code:'INVALID_DEVICE'});
  assert.throws(()=>s.register({id:'web:xhs',kind:'web'}),{code:'INVALID_DEVICE'});
});
test('busy healthy peer receives failed device unfinished unit after its own work',t=>{
  const s=setup(t);phone(s,1);phone(s,2);const r=s.submit(input());const a=s.claim(),b=s.claim();
  s.commit(a,{items:[{key:'partial',value:{body:'kept'}}],checkpoint:{cursor:'opaque',device_id:a.device_id}});
  s.fail(a,{code:'LOGIN_REQUIRED',scope:'platform'});assert.equal(s.claim(),null);assert.equal(s.request(r.id).state,'running');
  done(s,b);const takeover=s.claim();assert.equal(takeover.device_id,b.device_id);assert.equal(takeover.unit_id,a.unit_id);assert.equal(takeover.checkpoint.cursor,'opaque');
  done(s,takeover,'resumed');assert.equal(s.request(r.id).state,'succeeded');assert.equal(s.results(r.id).length,3);
});
test('all devices fail with partial evidence retained and explicit retry can resume',t=>{
  const s=setup(t);phone(s);const r=s.submit(input());const a=s.claim();s.commit(a,{items:[{key:'partial',value:{body:'kept'}}],checkpoint:{page:1}});
  s.fail(a,{code:'DEVICE_DISCONNECTED',scope:'device'});assert.equal(s.claim(),null);assert.equal(s.request(r.id).state,'partial');
  s.recoverDevice(a.device_id,{stopped:true});s.transition(r.id,'retry');const next=s.claim();assert.equal(next.checkpoint.page,1);assert.equal(s.results(r.id).length,1);
});
test('device errors do not pause unrelated platforms or infer shared accounts',t=>{
  const s=setup(t);phone(s,1);phone(s,2);s.register({id:'phone3',serial:'SERIAL3',kind:'android',capabilities:[{platform:'douyin',operation:'post.detail'},{platform:'xiaohongshu',operation:'post.detail'}]});
  const x=s.submit(input({routing:{device_ids:['phone3']}}));s.fail(s.claim(),{code:'LOGIN_REQUIRED',scope:'platform'});
  s.submit(input({idempotency_key:'d',platform:'douyin'}));assert.equal(s.claim().payload.platform,'douyin');assert.ok(s.devices().find(d=>d.id==='phone1').health==='ready');
});
test('same-clock claim loop round-robins requests rather than full monopolizing',t=>{
  const s=setup(t,{now:()=>1});for(let i=1;i<=3;i++)phone(s,i);
  const a=s.submit(input()),b=s.submit(input({idempotency_key:'b'}));assert.equal(s.claim().request_id,a.id);assert.equal(s.claim().request_id,b.id);
});
test('external work occupies exact physical device, others remain schedulable',t=>{
  const s=setup(t);phone(s,1);phone(s,2);const l=s.externalLease('phone1','parse-links');s.submit(input());assert.equal(s.claim().device_id,'phone2');assert.equal(s.claim(),null);s.releaseExternal(l);assert.equal(s.claim().device_id,'phone1');
});
test('expired lease quarantines device and fences stale input/result until supervisor confirms stop',t=>{
  let clock=0;const s=setup(t,{now:()=>clock,leaseMs:30});phone(s);const r=s.submit(input());const a=s.claim();clock=31;s.expire();
  assert.throws(()=>done(s,a),{code:'LEASE_LOST'});assert.throws(()=>s.externalLease('phone1','manual'),{code:'DEVICE_UNAVAILABLE'});
  assert.throws(()=>s.recoverDevice('phone1'),{code:'WORKER_STOP_REQUIRED'});s.recoverDevice('phone1',{stopped:true});const b=s.claim();assert.ok(b.lease.generation>a.lease.generation);assert.equal(s.results(r.id).length,0);
});
test('registering an existing device cannot clear quarantine or platform fault',t=>{
  let clock=0;const s=setup(t,{now:()=>clock,leaseMs:30});phone(s);s.externalLease('phone1','other');clock=31;s.expire();phone(s);assert.equal(s.devices()[0].quarantined,1);
});
test('checkpoint and results commit atomically and retries preserve first observation',t=>{
  const s=setup(t);phone(s);const r=s.submit(input());const a=s.claim();
  s.commit(a,{items:[{key:'n',value:{observed_at:'old'}}],checkpoint:{page:1}});
  s.commit(a,{items:[{key:'n',value:{observed_at:'new'}}],checkpoint:{page:2}});
  assert.equal(s.results(r.id)[0].payload.observed_at,'old');assert.equal(s.request(r.id).units[0].checkpoint.page,2);
  assert.throws(()=>s.commit(a,{items:[{key:'ok',value:{}},{key:'',value:{}}],checkpoint:{page:3}}));assert.equal(s.results(r.id).length,1);assert.equal(s.request(r.id).units[0].checkpoint.page,2);
});
test('pause and cancel retain lease until stopped acknowledgement, late result cannot revive',t=>{
  const s=setup(t);phone(s);const r=s.submit(input());const a=s.claim();s.transition(r.id,'pause');assert.equal(s.request(r.id).state,'pausing');
  assert.throws(()=>s.externalLease(a.device_id,'manual'),{code:'DEVICE_BUSY'});s.stopped(a);assert.equal(s.request(r.id).state,'paused');assert.equal(s.claim(),null);
  s.transition(r.id,'resume');const b=s.claim();s.transition(r.id,'cancel');s.stopped(b);assert.equal(s.request(r.id).state,'cancelled');assert.throws(()=>done(s,b),{code:'LEASE_LOST'});
});
test('queue deadline terminates unavailable work without an eternal pending request',t=>{
  let clock=0;const s=setup(t,{now:()=>clock});const r=s.submit(input({limits:{queue_timeout_seconds:1}}));assert.equal(s.claim(),null);assert.equal(s.request(r.id).state,'waiting_resources');clock=1001;s.claim();assert.equal(s.request(r.id).state,'failed');
});
test('reopen durable store preserves accepted request, submitted evidence, lease and checkpoint',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crawler-store-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const file=path.join(dir,'queue.db');
  let s=new Store(file);phone(s);const r=s.submit(input()),a=s.claim();s.commit(a,{items:[{key:'one',value:{body:'kept'}}],checkpoint:{page:3}});s.close();
  s=new Store(file);t.after(()=>s.close());assert.equal(s.submit(input()).id,r.id);assert.equal(s.request(r.id).units[0].checkpoint.page,3);assert.equal(s.results(r.id).length,1);assert.equal(s.claim(),null);
});
test('two service handles cannot acquire same device',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crawler-race-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const file=path.join(dir,'queue.db');
  const a=new Store(file),b=new Store(file);t.after(()=>{a.close();b.close();});phone(a);a.submit(input());assert.ok(a.claim());assert.equal(b.claim(),null);
});

test('explicit sorting requires declared matching capability, never silently defaults',t=>{
  const s=setup(t);
  s.register({id:'phone1',serial:'s1',kind:'android',capabilities:[{platform:'xiaohongshu',operation:'search.posts',sorts:['general']}]});
  s.register({id:'phone2',serial:'s2',kind:'android',capabilities:[{platform:'xiaohongshu',operation:'search.posts',sorts:['general','time_descending']}]});
  s.submit(input({operation:'search.posts',targets:[{keyword:'coffee'}],params:{sort:'time_descending'}}));assert.equal(s.claim().device_id,'phone2');
});

test('each phone gets a stable distinct clipboard port for simultaneous Unicode input',t=>{
 const s=setup(t);phone(s,1);phone(s,2);const first=s.devices();assert.notEqual(first[0].clipboard_port,first[1].clipboard_port);phone(s,1);assert.equal(s.devices()[0].clipboard_port,first[0].clipboard_port);
});

test('v1 database gains stable phone ports and role without deleting device state',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crawler-upgrade-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const file=path.join(dir,'queue.db');
 const Database=require('better-sqlite3'),old=new Database(file);old.exec(`CREATE TABLE devices(id TEXT PRIMARY KEY,kind TEXT NOT NULL,serial TEXT,capabilities TEXT NOT NULL,health TEXT NOT NULL,faults TEXT NOT NULL DEFAULT '{}',generation INTEGER NOT NULL DEFAULT 0,quarantined INTEGER NOT NULL DEFAULT 0);
 INSERT INTO devices(id,kind,serial,capabilities,health,quarantined) VALUES ('phone','android','serial','[]','unavailable',1); PRAGMA user_version=1;`);old.close();
 const s=new Store(file);t.after(()=>s.close());assert.equal(s.devices()[0].health,'unavailable');assert.equal(s.devices()[0].quarantined,1);assert.equal(s.devices()[0].clipboard_port,38620);assert.equal(s.devices()[0].role,'crawler');assert.equal(s.db.pragma('user_version',{simple:true}),7);
});

test('v5 database with existing devices.role column migrates idempotently to v7',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crawler-upgrade-v5-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const file=path.join(dir,'queue.db');
 const Database=require('better-sqlite3'),old=new Database(file);old.exec(`CREATE TABLE devices(id TEXT PRIMARY KEY,kind TEXT NOT NULL,serial TEXT,clipboard_port INTEGER,capabilities TEXT NOT NULL,health TEXT NOT NULL,faults TEXT NOT NULL DEFAULT '{}',generation INTEGER NOT NULL DEFAULT 0,quarantined INTEGER NOT NULL DEFAULT 0,role TEXT NOT NULL DEFAULT 'crawler');
 INSERT INTO devices(id,kind,serial,clipboard_port,capabilities,health,role) VALUES ('phone','android','serial',38617,'[]','ready','nurture'); PRAGMA user_version=5;`);old.close();
 const s=new Store(file);t.after(()=>s.close());assert.equal(s.devices()[0].role,'nurture');assert.equal(s.db.pragma('user_version',{simple:true}),7);
});

test('business decisions are checkpoint-bound, idempotent and preserve paused unit state',t=>{
 const s=setup(t);phone(s);const r=s.submit(input({continuation:{mode:'manual'}})),c=s.claim();
 s.commit(c,{checkpoint:{page:1},items:[{key:'n',value:{body:'evidence'}}]});const d=s.requestDecision(c);assert.equal(s.request(r.id).units[0].state,'waiting_decision');
 assert.throws(()=>s.commit(c,{checkpoint:{page:2}}),{code:'BUSINESS_DECISION_REQUIRED'});
 s.transition(r.id,'pause');s.stopped(c);s.decide(r.id,d.id,'continue');assert.equal(s.request(r.id).state,'paused');assert.equal(s.request(r.id).units[0].state,'queued');
 assert.equal(s.decide(r.id,d.id,'continue').action,'continue');assert.throws(()=>s.decide(r.id,d.id,'stop'),{code:'DECISION_CONFLICT'});
});

test('a delayed decision cannot authorize a different checkpoint',t=>{
 const s=setup(t);phone(s);const r=s.submit(input({continuation:{mode:'manual'}})),c=s.claim();
 s.commit(c,{checkpoint:{page:1}});const d=s.requestDecision(c);
 // Model a recovered adapter advancing its durable checkpoint after failure.
 s.db.prepare('UPDATE units SET checkpoint=? WHERE id=?').run(JSON.stringify({page:2}),c.unit_id);
 assert.throws(()=>s.decide(r.id,d.id,'continue'),{code:'DECISION_STALE'});
 assert.equal(s.request(r.id).decisions.length,0);
 assert.equal(s.request(r.id).units[0].state,'waiting_decision');
});
test('share decisions are explicit, phase-bound, and idempotent',t=>{
 const s=setup(t);phone(s);const r=s.submit(input({continuation:{mode:'manual'}})),c=s.claim();
 s.commit(c,{checkpoint:{decision:{phase:'detail_ready',subject_id:'n1'}}});const d=s.requestDecision(c);
 assert.equal(d.phase,'detail_ready');assert.equal(s.request(r.id).decisions[0].subject_id,'n1');
 assert.throws(()=>s.decide(r.id,d.id,'continue'),{code:'INVALID_SHARE_DECISION'});
 assert.throws(()=>s.decide(r.id,d.id,'stop',true),{code:'INVALID_SHARE_DECISION'});
 assert.equal(s.decide(r.id,d.id,'continue',false).capture_share,false);
 assert.equal(s.decide(r.id,d.id,'continue',false).capture_share,false);
 assert.throws(()=>s.decide(r.id,d.id,'continue',true),{code:'DECISION_CONFLICT'});
 s.commit(c,{checkpoint:{decision:{phase:'profile_note',subject_id:'n1'}}});const next=s.requestDecision(c);
 assert.notEqual(next.id,d.id);assert.throws(()=>s.decide(r.id,next.id,'continue',true),{code:'SHARE_DECISION_NOT_APPLICABLE'});
});
test('v3 pending decisions survive schema upgrade with page semantics',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crawler-decision-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const file=path.join(dir,'queue.db');
 const original=new Store(file);phone(original);const r=original.submit(input({continuation:{mode:'manual'}})),c=original.claim();
 original.commit(c,{checkpoint:{page:1}});const d=original.requestDecision(c);original.close();
 const Database=require('better-sqlite3'),legacy=new Database(file);
 for(const column of ['phase','subject_id','capture_share'])legacy.exec('ALTER TABLE decisions DROP COLUMN '+column);
 legacy.pragma('user_version = 3');legacy.close();
 const restored=new Store(file);t.after(()=>restored.close());
 assert.equal(restored.decision(d.id).phase,'page');assert.equal(restored.decision(d.id).capture_share,null);
 assert.equal(restored.request(r.id).units[0].state,'waiting_decision');assert.equal(restored.decision(d.id).checkpoint_hash,d.checkpoint_hash);
});
test('a search page missing its filter controls fails that keyword; two keywords in a row take the phone out',t=>{
  const s=setup(t);
  s.register({id:'phone1',serial:'s1',kind:'android',capabilities:[{platform:'xiaohongshu',operation:'search.posts',sorts:['general','time_descending']}]});
  const search=(key,keyword,sort='general')=>s.submit(input({idempotency_key:key,operation:'search.posts',targets:[{keyword}],params:{sort}}));
  const health=()=>s.devices()[0].health,unit=c=>s.db.prepare('SELECT state FROM units WHERE id=?').get(c.unit_id).state;
  search('a','上海精酿');search('b','上海精酿','time_descending');search('c','上海美食');search('d','上海咖啡');search('e','上海面包');
  let c=s.claim();s.fail(c,{code:'QUICK_FILTER_RESET_UNAVAILABLE',scope:'device'});
  assert.equal(health(),'ready','one miss is the keyword: the phone stays in service');assert.equal(unit(c),'failed');
  c=s.claim();s.fail(c,{code:'FILTER_RESET_UNAVAILABLE',scope:'device'});
  assert.equal(health(),'ready','the same keyword again is still the keyword');assert.equal(unit(c),'failed');
  c=s.claim();s.commit(c,{done:true});
  c=s.claim();s.fail(c,{code:'FILTER_RESET_UNAVAILABLE',scope:'device'});
  assert.equal(health(),'ready','a search that worked in between breaks the run');assert.equal(unit(c),'failed');
  c=s.claim();s.fail(c,{code:'SORT_OPTION_UNAVAILABLE',scope:'device'});
  assert.equal(health(),'unavailable','two different keywords missing in a row: the phone');assert.equal(unit(c),'queued');
});

test('cancelling a paused request cancels its waiting units too',t=>{
 const s=setup(t);phone(s);
 const r=s.submit(input({idempotency_key:'cancel-units'}));
 s.transition(r.id,'pause');assert.equal(s.request(r.id).state,'paused');
 s.transition(r.id,'cancel');
 const after=s.request(r.id);
 assert.equal(after.state,'cancelled');
 assert.deepEqual(after.units.map(u=>u.state),['cancelled','cancelled'],'no unit left queued under a cancelled request');
});

// 12-05: dispatch by ID order gave the Redmi every item and left OPPO idle for
// days. Among free phones the one that worked least in the last 24 hours goes
// first; phones still go before web.
test('dispatch prefers the phone that worked least today, phones before web',()=>{
 const {Store}=require('../service/store');
 let now=Date.UTC(2026,11,5,6);const store=new Store(':memory:',{now:()=>now});
 const caps=[{platform:'xiaohongshu',operation:'post.detail'}];
 for(const [id,kind] of [['android:a','android'],['android:b','android'],['web:xhs:default','web']])store.register({id,kind,...(kind==='android'?{serial:id.slice(8)}:{}),capabilities:caps});
 const submit=k=>store.submit({schema_version:'crawler.request.v1',idempotency_key:k,platform:'xiaohongshu',operation:'post.detail',effort:'full',targets:[{post_id:k}]});
 const order=[];
 for(const k of ['p1','p2','p3','p4']){submit(k);const c=store.claim();order.push(c.device_id);store.commit(c,{done:true});now+=60000;}
 assert.deepEqual(order,['android:a','android:b','android:a','android:b'],'turns, not always the first ID');
 now+=25*3600000;submit('p5');assert.equal(store.claim().device_id,'android:a','yesterday no longer counts');
 store.close();
});

test('a request may carry priority campaign, normal or background; absent stays absent',()=>{
  for(const priority of ['campaign','normal','background'])assert.equal(normalize(input({priority})).priority,priority);
  assert.equal('priority' in normalize(input()),false,'an older submission keeps its digest');
  for(const priority of ['high','urgent',1,null])assert.throws(()=>normalize(input({priority})),{code:'INVALID_PRIORITY'});
});
test('campaign work is claimed before older normal work, and normal before background',t=>{
  // 12-06: Miyaki's link reads waited behind food and backfill reads and were cancelled.
  let now=1;const s=setup(t,{now:()=>now});phone(s,1);
  const bg=s.submit(input({idempotency_key:'bg',priority:'background',targets:[{post_id:'b'}]}));now++;
  const normal=s.submit(input({idempotency_key:'normal',targets:[{post_id:'n'}]}));now++;
  const campaign=s.submit(input({idempotency_key:'campaign',priority:'campaign',targets:[{post_id:'c'}]}));now++;
  const order=[];
  for(let i=0;i<3;i++){const c=s.claim();order.push(c.request_id);s.commit(c,{done:true});now++;}
  assert.deepEqual(order,[campaign.id,normal.id,bg.id]);
});

test('a lone web timeout puts the read back in the queue; two in a row take the web out',t=>{
  // 12-06 10:46: one slow post.detail left the web unavailable until an operator resumed it.
  const s=setup(t);
  s.register({id:'web:xhs:default',kind:'web',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
  const health=()=>s.devices()[0].health,unit=c=>s.db.prepare('SELECT state FROM units WHERE id=?').get(c.unit_id).state;
  s.submit(input({idempotency_key:'a',targets:[{post_id:'a'}]}));s.submit(input({idempotency_key:'b',targets:[{post_id:'b'}]}));
  let c=s.claim();s.fail(c,{code:'CRAWLER_TIMEOUT',scope:'device'});
  assert.equal(health(),'ready','one slow page is not the web');assert.equal(unit(c),'queued','the read goes back in the queue');
  c=s.claim();s.commit(c,{done:true});
  c=s.claim();s.fail(c,{code:'CRAWLER_TIMEOUT',scope:'device'});
  assert.equal(health(),'ready','a read that worked in between breaks the run');
  c=s.claim();s.fail(c,{code:'CRAWLER_TIMEOUT',scope:'device'});
  assert.equal(health(),'unavailable','two timeouts in a row: the web is out');
  const phone2=setup(t);phone(phone2,1);phone2.submit(input({idempotency_key:'p',targets:[{post_id:'p'}]}));
  c=phone2.claim();phone2.fail(c,{code:'CRAWLER_TIMEOUT',scope:'device'});
  assert.equal(phone2.devices()[0].health,'unavailable','phones keep their own rules');
});
test('a lone unclassified web error leaves that note off the web, not the web; two in a row take it out',t=>{
  // 12-06 15:51: one post.detail sent without its xsec_token failed CRAWLER_ACCESS_UNAVAILABLE
  // and left the web unavailable; no web browse or campaign short-link read ran after it.
  let now=1;const s=setup(t,{now:()=>now});
  s.register({id:'web:xhs:default',kind:'web',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
  const health=()=>s.devices()[0].health,unit=id=>s.db.prepare('SELECT state FROM units WHERE id=?').get(id).state;
  for(const k of ['a','b'])s.submit(input({idempotency_key:k,targets:[{post_id:k}]}));
  let c=s.claim();const first=c.unit_id;s.fail(c,{code:'CRAWLER_ACCESS_UNAVAILABLE',scope:'device'});now++;
  assert.equal(health(),'ready','one unreadable note is not the web');
  c=s.claim();assert.notEqual(c.unit_id,first,'that note is not read on the web again');
  s.commit(c,{done:true});now++;
  assert.equal(s.claim(),null);
  assert.equal(unit(first),'failed','with no other device the note fails alone');
  assert.equal(health(),'ready');
  for(const k of ['c','d'])s.submit(input({idempotency_key:k,targets:[{post_id:k}]}));
  c=s.claim();s.fail(c,{code:'CRAWLER_TIMEOUT',scope:'device'});now++;
  assert.equal(health(),'ready');
  c=s.claim();s.fail(c,{code:'CRAWLER_ACCESS_UNAVAILABLE',scope:'device'});
  assert.equal(health(),'unavailable','two in a row: the web is out');
  for(const code of ['CRAWLER_ACCESS_RESTRICTED','CRAWLER_RATE_LIMITED']){
    const w=setup(t);w.register({id:'web:xhs:default',kind:'web',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
    w.submit(input({idempotency_key:'x',targets:[{post_id:'x'}]}));
    const x=w.claim();w.fail(x,{code,scope:'device'});
    assert.equal(w.devices()[0].health,'unavailable',code+' is never let through');
  }
});
test('a web left out by one lone unclassified error comes back at start',t=>{
  const s=setup(t);
  s.register({id:'web:xhs:default',kind:'web',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
  s.submit(input({idempotency_key:'a',targets:[{post_id:'a'}]}));
  let c=s.claim();s.commit(c,{done:true,items:[]});
  s.submit(input({idempotency_key:'b',targets:[{post_id:'b'}]}));
  c=s.claim();s.fail(c,{code:'CRAWLER_ACCESS_UNAVAILABLE',scope:'device'});
  s.db.prepare("UPDATE devices SET health='unavailable'").run(); // as on 12-06 15:51, before the rule
  assert.deepEqual(s.restoreLoneWebFailure(),['web:xhs:default']);
  assert.ok(s.db.prepare("SELECT 1 FROM events WHERE type='device.recovered' AND json_extract(payload,'$.reason')='CRAWLER_ACCESS_UNAVAILABLE'").get());
});
test('a web left out by one lone timeout comes back at start, two in a row stay out',t=>{
  const s=setup(t);
  s.register({id:'web:xhs:default',kind:'web',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
  s.submit(input({idempotency_key:'a',targets:[{post_id:'a'}]}));
  let c=s.claim();s.commit(c,{done:true,items:[]});
  s.submit(input({idempotency_key:'b',targets:[{post_id:'b'}]}));
  c=s.claim();s.fail(c,{code:'CRAWLER_TIMEOUT',scope:'device'});
  s.db.prepare("UPDATE devices SET health='unavailable'").run(); // as before the rule
  assert.deepEqual(s.restoreLoneWebFailure(),['web:xhs:default']);
  assert.equal(s.devices()[0].health,'ready');
  assert.ok(s.db.prepare("SELECT 1 FROM events WHERE type='device.recovered' AND json_extract(payload,'$.lone')=1").get());
  c=s.claim();s.fail(c,{code:'CRAWLER_TIMEOUT',scope:'device'});
  assert.equal(s.devices()[0].health,'unavailable');
  assert.deepEqual(s.restoreLoneWebFailure(),[],'two in a row wait for an operator');
  s.db.prepare("UPDATE devices SET health='unavailable',faults=? ").run(JSON.stringify({xiaohongshu:'VERIFICATION_REQUIRED'}));
  assert.deepEqual(s.restoreLoneWebFailure(),[],'a platform fault is never cleared here');
});
