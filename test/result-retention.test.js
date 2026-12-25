'use strict';
// Old results lose what the archive has, and nothing else. All on temporary databases.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const Database=require('better-sqlite3');
const {Store}=require('../service/store'),{RawEvidenceStore}=require('../service/raw_evidence'),{canonical}=require('../service/contract');
const {ResultRetention,retentionDays,survey}=require('../service/result_retention');
const DAY=86400000,BIG='文'.repeat(9000);

function setup(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'retention-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 let now=Date.UTC(2026,10,1),n=0;const archive=new RawEvidenceStore(path.join(root,'raw')),file=path.join(root,'queue.db');
 const store=new Store(file,{now:()=>now,rawEvidence:archive});t.after(()=>store.close());
 store.register({id:'phone',kind:'android',serial:'phone',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 // A phone's read of `pages` responses, as adapters/xhs-phone/consumer.js commits it.
 const read=({pages=1,end=true}={})=>{
  const key=String(++n).padStart(24,'0'),request=store.submit({schema_version:'crawler.request.v1',idempotency_key:key,platform:'xiaohongshu',operation:'profile.posts',effort:'full',targets:[{user_id:key}]});
  const claim=store.claim(),bodies=Array.from({length:pages},(_,i)=>({z:i,data:{notes:[{id:key+i,desc:BIG}],cursor:'c'+i}})),asked={path:'/posted',query:[{name:'cursor',value:''}]};
  const evidence=i=>({operation:'user_posted',observed_at:new Date(now+i).toISOString(),request:asked});
  store.commit(claim,{items:[{key:'page',value:{phase:'result',observed_at:new Date(now).toISOString(),transport:'native_phone',data:{response:bodies[0],request:asked,end_observed:true,stop_reason:'native_end_observed',native_evidence:bodies.map((_,i)=>evidence(i)),
   raw:{feeds:bodies.map(b=>({id:b.data.notes[0].id,noteCard:{title:'t',desc:BIG}}))},native_list_observations:{[key+'0']:{note_id:key+'0',liked_count:3}},
   native_responses:bodies.map((response,i)=>({operation:'user_posted',response,request:i?{path:'/posted',query:[{name:'cursor',value:'c'}]}:asked,observed_at:new Date(now+i).toISOString()}))}}}],done:end});
  return {id:request.id,bodies};
 };
 const text=id=>store.db.prepare('SELECT payload FROM results WHERE request_id=?').get(id).payload,row=id=>JSON.parse(text(id));
 // As rows were stored until 12-25: each response inline, and only the first one archived.
 const legacy=(r,{archived=1}={})=>{const v=row(r.id);v.data.native_responses=v.data.native_responses.map((page,i)=>{const {response_ref,...rest}=page;return {...rest,response:r.bodies[i]};});
  v.data.native_evidence=v.data.native_evidence.map(e=>({...e,raw_ref:v.data.response_ref}));if(!archived)delete v.data.response_ref;store.db.prepare('UPDATE results SET payload=? WHERE request_id=?').run(canonical(v),r.id);return r;};
 const lines=[],errors=[],retention=(options={})=>new ResultRetention(store,{log:l=>lines.push(l),onError:e=>errors.push(e.code),...options});
 return {root,file,store,archive,read,text,row,legacy,lines,errors,retention,pass:ms=>{now+=ms;},events:()=>store.db.prepare("SELECT payload FROM events WHERE type='results.pruned'").all().map(e=>JSON.parse(e.payload))};
}

test('each response of a read is archived when it is committed, with its own evidence, and none stays in the queue',t=>{
 const f=setup(t),r=f.read({pages:2}),{data}=f.row(r.id);
 assert.deepEqual(data.native_responses.map(p=>[p.response,p.operation,f.archive.readJson(p.response_ref)]),r.bodies.map(b=>[undefined,'user_posted',b]));
 assert.deepEqual(data.native_responses[0].response_ref,data.response_ref);
 assert.deepEqual(data.native_evidence.map(e=>f.archive.readJson(e.raw_ref)),r.bodies,'the evidence of the second response is the second response');
 assert.notEqual(f.archive.observation(data.native_evidence[1].raw_ref).observed_at,f.archive.observation(data.response_ref).observed_at);
});

test('after two weeks a row gives up what is archived, keeps the rest, and every response can be read back',async t=>{
 const f=setup(t),old=f.legacy(f.read()),newer=f.read({pages:2});f.pass(10*DAY);const young=f.legacy(f.read());f.pass(5*DAY);
 const before=f.row(old.id),youngText=f.text(young.id),count=f.store.db.prepare('SELECT count(*) n FROM results').get().n;
 const {rows,freed,kept,done}=await f.retention().run();
 assert.deepEqual([rows,kept,done],[2,0,true]);assert.ok(freed>50000);
 for(const r of [old,newer]){
  const {data,...top}=f.store.results(r.id)[0].payload;
  assert.deepEqual([top.phase,top.transport,data.end_observed,data.stop_reason,data.raw,data.native_list_observations],['result','native_phone',true,'native_end_observed',undefined,undefined]);
  assert.deepEqual(data.native_responses.map(p=>f.archive.readJson(p.response_ref)),r.bodies);
  assert.deepEqual(data.pruned.fields,['raw','native_list_observations','native_responses.response']);assert.ok(data.pruned.bytes>50000);
 }
 assert.deepEqual(f.row(old.id).data.native_evidence,before.data.native_evidence);assert.equal(f.row(newer.id).data.native_responses[1].request.query[0].value,'c','a request of its own stays');
 assert.equal(f.text(young.id),youngText,'ten days are not two weeks');
 assert.equal(f.store.db.prepare('SELECT count(*) n FROM results').get().n,count);
 assert.match(f.lines[0],/^\[retention\] 2 results older than 14 days gave up 0\.\d MB/);
 assert.deepEqual(f.events().map(e=>[e.rows,e.kept_not_archived,e.older_than_days,e.bytes===freed]),[[2,0,14,true]]);
 // The same again finds nothing, and the store still opens on it.
 assert.deepEqual(await f.retention().run(),{rows:0,freed:0,kept:0,done:true});assert.equal(f.events().length,1);
 new Store(f.file,{rawEvidence:f.archive}).close();
});

test('what is only in the queue stays: a second response without a copy, a reference to nothing, a damaged original',async t=>{
 const f=setup(t),second=f.legacy(f.read({pages:2})),none=f.legacy(f.read(),{archived:0}),lost=f.legacy(f.read()),damaged=f.legacy(f.read()),good=f.legacy(f.read());
 const other=f.row(lost.id);other.data.response_ref={...other.data.response_ref,observation_id:'0'.repeat(64)};other.data.native_evidence=[];f.store.db.prepare('UPDATE results SET payload=? WHERE request_id=?').run(canonical(other),lost.id);
 const v=f.row(none.id);v.data.native_evidence=[];f.store.db.prepare('UPDATE results SET payload=? WHERE request_id=?').run(canonical(v),none.id);
 const raw=new Database(f.archive.filename);raw.exec('DROP TRIGGER objects_no_update');raw.prepare('UPDATE objects SET content=zeroblob(bytes) WHERE hash=?').run(f.row(damaged.id).data.response_ref.sha256);raw.close();
 f.pass(20*DAY);const kept=[second,none,lost,damaged].map(r=>f.text(r.id));
 const r=await f.retention().run();
 assert.deepEqual([r.rows,r.kept],[1,4]);
 assert.deepEqual([second,none,lost,damaged].map(x=>f.text(x.id)),kept);assert.ok(f.row(good.id).data.pruned);
 assert.equal(f.events()[0].kept_not_archived,4);
});

test('without the archive nothing is touched, and it is tried again later',async t=>{
 const f=setup(t),old=f.legacy(f.read()),text=f.text(old.id);f.pass(20*DAY);
 fs.renameSync(path.join(f.root,'raw'),path.join(f.root,'away'));
 await assert.rejects(f.retention().run(),{code:'RAW_EVIDENCE_UNAVAILABLE'});
 const r=f.retention({firstMs:1,restMs:30}).start();
 for(let i=0;i<100&&!f.errors.length;i++)await new Promise(x=>setTimeout(x,5));
 assert.deepEqual([f.errors[0],f.text(old.id)===text],['RAW_EVIDENCE_UNAVAILABLE',true]);
 fs.renameSync(path.join(f.root,'away'),path.join(f.root,'raw'));
 for(let i=0;i<200&&!f.row(old.id).data.pruned;i++)await new Promise(x=>setTimeout(x,5));
 assert.ok(f.row(old.id).data.pruned);await r.close();
});

test('a request that is not over keeps its results, however old, and small batches reach every row',async t=>{
 const f=setup(t),open=f.legacy(f.read({end:false}));
 f.store.db.prepare('DELETE FROM leases').run();f.store.db.prepare("UPDATE requests SET state='paused' WHERE id=?").run(open.id);f.store.db.prepare('UPDATE devices SET quarantined=0').run();
 const old=Array.from({length:5},()=>f.legacy(f.read()));f.pass(400*DAY);
 const r=f.retention({batch:2}),runs=[];do runs.push(await r.run());while(!runs.at(-1).done);
 assert.deepEqual(runs.map(x=>x.rows),[2,2,1]);assert.equal(f.lines.length,3);
 assert.deepEqual(f.events().map(e=>e.rows),[5],'one event for the whole round');
 assert.ok(old.every(x=>f.row(x.id).data.pruned)&&!f.row(open.id).data.pruned);
});

test('the setting: two weeks unless said otherwise, never with 0, and never with what is no number',async t=>{
 assert.deepEqual([undefined,'','30','0','-1','2.5','abc','14 days'].map(retentionDays),[14,14,30,0,0,0,0,0]);
 const f=setup(t),old=f.legacy(f.read()),text=f.text(old.id);f.pass(20*DAY);
 const off=f.retention({days:0,firstMs:1}).start();await new Promise(r=>setTimeout(r,40));assert.equal(off.timer,null);assert.equal(f.text(old.id),text);
 assert.equal((await f.retention({days:30}).run()).rows,0);
});

test('the survey says before what a run then does, and only reads',async t=>{
 const f=setup(t);f.legacy(f.read());f.legacy(f.read());f.legacy(f.read({pages:2}));f.pass(20*DAY);f.read();
 const db=new Database(f.file,{readonly:true}),seen=survey(db,f.archive,{now:f.store.now()});
 assert.deepEqual([seen.rows_over,seen.pruned_rows,seen.kept_not_archived,db.prepare("SELECT count(*) n FROM results WHERE json_type(payload,'$.data.pruned') IS NOT NULL").get().n],[3,2,1,0]);db.close();
 const r=await f.retention().run();assert.deepEqual([r.rows,r.kept],[2,1]);assert.ok(Math.abs(r.freed/1e6-seen.mb_freed)<=.11);
});
