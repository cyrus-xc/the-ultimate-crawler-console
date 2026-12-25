'use strict';
// What happens in the service wakes the scheduler and goes out on the event streams at once; the clock finds the rest.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{execFileSync}=require('node:child_process');
const {Store}=require('../service/store'),{Scheduler}=require('../service/scheduler'),{createServer}=require('../service/server');
const {Pacer,loadProfile}=require('../service/pacer');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const TOKEN='fixture-event-bus-credential-00000000',NEVER=600000;
const request=key=>({schema_version:'crawler.request.v1',idempotency_key:key,platform:'xiaohongshu',operation:'post.detail',effort:'full',targets:[{post_id:key}]});
async function until(fn,ms=3000){const from=performance.now();while(!fn()){assert.ok(performance.now()-from<ms,'not in '+ms+' ms: '+fn);await sleep(2);}return performance.now()-from;}
// A phone whose reads end at once, a scheduler on it, and how often that looked.
function fleet(t,{pollMs=NEVER,file=':memory:',...options}={}){
 const store=new Store(file,options);store.register({id:'phone',kind:'android',serial:'phone',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 const ran=[],scheduler=new Scheduler(store,new Map([['phone',{version:'1',execute:async({claim,commit})=>{ran.push(claim.target.post_id);commit({items:[{key:'n',value:{body:'x'}}]});}}]]),{pollMs});
 let looks=0;const tick=scheduler.tick.bind(scheduler);scheduler.tick=()=>{looks++;return tick();};
 t.after(async()=>{await scheduler.close();store.close();});
 return {store,scheduler,ran,looks:()=>looks};
}
const onDisk=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'event-bus-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return path.join(dir,'queue.db');};

test('a job that is submitted while the scheduler sleeps starts at once, and so does the one after it',async t=>{
 const f=fleet(t);f.scheduler.pollMs=NEVER;f.scheduler.start();
 await sleep(150);assert.equal(f.looks(),1,'it sleeps');
 f.store.submit(request('one'));
 assert.ok(await until(()=>f.ran.length===1)<1000,'at once: the clock would take ten minutes');
 // One phone, two jobs: the end of the first is what starts the second.
 f.store.submit(request('two'));f.store.submit(request('three'));
 await until(()=>f.ran.length===3,1500);
 assert.deepEqual(f.ran,['one','two','three']);
 // A lease that is given back, or a phone that is back, wakes it as well.
 const lease=f.store.externalLease('phone','gadget');f.store.submit(request('four'));await sleep(250);assert.equal(f.ran.length,3);
 f.store.releaseExternal(lease);await until(()=>f.ran.length===4,1000);
});

test('a job from another process, and one whose event was lost, are found by the clock',async t=>{
 const file=onDisk(t),f=fleet(t,{file,pollMs:200});f.scheduler.start();
 // The other process has a store of its own; nothing is heard of it here.
 const other=`const {Store}=require(${JSON.stringify(path.join(__dirname,'..','service','store'))});const s=new Store(process.argv[1]);s.submit(JSON.parse(process.argv[2]));s.close();`;
 execFileSync(process.execPath,['-e',other,file,JSON.stringify(request('elsewhere'))],{env:{...process.env,XHS_RAW_EVIDENCE_ROOT:path.dirname(file)}});
 await until(()=>f.ran.includes('elsewhere'),1500);
 f.store.changed=()=>{};   // whatever may go wrong on the way
 f.store.submit(request('lost'));
 await until(()=>f.ran.includes('lost'),1500);
});

test('a phone whose brake is lifted gets the job that waited for it at once, over the route as well',async t=>{
 const id='android:7e9c701e',noon=Date.UTC(2026,11,25,4)-performance.now(),now=()=>Math.round(noon+performance.now());   // 12:00 in China: it is awake
 const store=new Store(':memory:',{now}),pacer=new Pacer(store,loadProfile('human_v1'),{now,rhythmPlanFile:null,standbyFile:null}),ran=[];
 store.register({id,kind:'android',serial:'7e9c701e',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 const scheduler=new Scheduler(store,new Map([[id,{version:'1',execute:async({claim,commit})=>{ran.push(claim.target.post_id);commit({items:[{key:'n',value:{body:'x'}}]});}}]]),{pacer});
 const server=createServer({store,token:TOKEN,scheduler,pacer,idleSweepMs:0});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{await scheduler.close();server.closeAllConnections();await new Promise(r=>server.close(r));store.close();});
 scheduler.pollMs=NEVER;scheduler.start();
 const braked=()=>pacer.brake(id,'VERIFICATION_REQUIRED',pacer.row(id,now()),now());
 const lift=[()=>pacer.clearBrake(id),()=>fetch(`http://127.0.0.1:${server.address().port}/v1/devices/${encodeURIComponent(id)}/unbrake`,{method:'POST',headers:{authorization:'Bearer '+TOKEN,'content-type':'application/json'},body:'{"confirmed":true}'})];
 for(const [i,free] of lift.entries()){
  braked();store.submit(request('waits'+i));await sleep(250);assert.equal(ran.length,i,'it is in its brake');
  store.db.prepare('UPDATE device_pacing SET next_at=0 WHERE device_id=?').run(id);   // the pause after the job before is not the point
  await free();await until(()=>ran.length===i+1,1000);
 }
});

test('by default it looks once a second when nothing happens, and ten times a second at most when much does',async t=>{
 const f=fleet(t,{pollMs:undefined});
 assert.equal(new Scheduler(f.store,new Map()).pollMs,1000);
 f.scheduler.pollMs=NEVER;f.scheduler.start();
 for(const end=performance.now()+650;performance.now()<end;await sleep(5))f.store.event(null,'device.noise',{});
 assert.ok(f.looks()>=2&&f.looks()<=9,`${f.looks()} looks in 650 ms of events`);
 // A look that writes events itself must not run after them for ever.
 await sleep(250);const before=f.looks();await sleep(400);assert.equal(f.looks(),before,'quiet again');
 // Between two looks by the clock there is never the third of a lease that counts as a stall of the whole process.
 const brief=new Store(':memory:',{leaseMs:600});t.after(()=>brief.close());
 assert.equal(new Scheduler(brief,new Map()).pollMs,100);
});

test('listeners hear of a transaction once, after it is committed, and a broken one stops nobody',async t=>{
 const file=onDisk(t),{store}=fleet(t,{file}),reader=new (require('better-sqlite3'))(file,{readonly:true});t.after(()=>reader.close());
 const seen=[];store.onChange(()=>{throw new Error('broken listener');});
 const off=store.onChange(()=>seen.push(reader.prepare("SELECT count(*) n FROM events WHERE type='x'").get().n));
 const write=process.stderr.write;process.stderr.write=()=>true;t.after(()=>{process.stderr.write=write;});
 store.tx(()=>{store.event(null,'x');store.tx(()=>store.event(null,'x'));store.event(null,'x');assert.deepEqual(seen,[]);});
 assert.deepEqual(seen,[],'not inside the caller');
 await sleep(20);assert.deepEqual(seen,[3]);
 assert.throws(()=>store.tx(()=>{store.event(null,'x');throw new Error('rolled back');}));
 await sleep(20);assert.deepEqual(seen,[3,3],'a needless call finds nothing new');
 off();store.event(null,'x');await sleep(20);assert.equal(seen.length,2);
});

async function streaming(t,{file}={}){
 const store=new Store(file||':memory:'),server=createServer({store,token:TOKEN,idleSweepMs:0});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));store.close();});
 const open=async query=>{
  const res=await fetch(`http://127.0.0.1:${server.address().port}${query}`,{headers:{authorization:'Bearer '+TOKEN,accept:'text/event-stream'}});assert.equal(res.status,200);
  const got=[],reader=res.body.getReader();let text='';
  (async()=>{for(;;){const {value,done}=await reader.read();if(done)return;text+=Buffer.from(value).toString();for(let i;(i=text.indexOf('\n\n'))>=0;text=text.slice(i+2)){const m=/^id: (\d+)\nevent: (.+)\ndata: /.exec(text);if(m)got.push(Number(m[1]));}}})().catch(()=>{});
  return {got,close:()=>reader.cancel()};
 };
 return {store,open};
}
test('an event is on the stream at once, a burst comes in full and in order, and a reader that left is forgotten',async t=>{
 const f=await streaming(t),all=await f.open('/v1/events?limit=100'),rare=await f.open('/v1/events?types=device.quarantined');
 await until(()=>f.store.listeners.size===2);await sleep(60);
 f.store.event(null,'device.one',{});assert.ok(await until(()=>all.got.length===1)<1000,'the clock looks every two seconds');
 f.store.tx(()=>{for(let i=0;i<350;i++)f.store.event(null,'device.many',{i});});
 assert.ok(await until(()=>all.got.length===351)<1500,'four pages, one after the other');
 assert.deepEqual(all.got,Array.from({length:351},(_,i)=>i+1));
 assert.deepEqual(rare.got,[]);
 await all.close();await rare.close();await until(()=>f.store.listeners.size===0);
});
test('a stream gets what another process wrote as well, and one for a request only its own',async t=>{
 const file=onDisk(t),f=await streaming(t,{file}),mine=f.store.submit(request('mine'),'pipeline'),stream=await f.open('/v1/requests/'+mine.id+'/events'),all=await f.open('/v1/events');
 await until(()=>stream.got.length===1);f.store.submit(request('other'),'pipeline');f.store.transition(mine.id,'cancel');
 await until(()=>stream.got.length>=2);
 const db=new (require('better-sqlite3'))(file);const seq=Number(db.prepare("INSERT INTO events(request_id,type,payload,created) VALUES (NULL,'device.elsewhere','{}',1)").run().lastInsertRowid);db.close();
 await until(()=>all.got.includes(seq),4000);assert.ok(!stream.got.includes(seq));
 await stream.close();await all.close();
});
