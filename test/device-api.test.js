'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process');const {Store}=require('../service/store'),{createServer}=require('../service/server'),{DeviceGateway}=require('../service/device_gateway');
const token='device-api-test-token-not-real-credential-1234';
async function setup(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'device-api-'));fs.writeFileSync(path.join(root,'fake-adb.cjs'),"setTimeout(()=>process.stdout.write('ok'),80);");
 const store=new Store();for(const serial of ['s1','s2'])store.register({id:'android:'+serial,serial,kind:'android',capabilities:[]});
 let active=0,maxActive=0;const bySerial=new Map(),maxBySerial=new Map();
 const gateway=new DeviceGateway(store,{spawnProcess:(binary,args,options)=>{
  assert.equal(args[0],'-s');const serial=args[1];active++;maxActive=Math.max(maxActive,active);bySerial.set(serial,(bySerial.get(serial)||0)+1);maxBySerial.set(serial,Math.max(maxBySerial.get(serial)||0,bySerial.get(serial)));
  const child=spawn(process.execPath,[path.join(root,'fake-adb.cjs'),...args],options);child.once('close',()=>{active--;bySerial.set(serial,bySerial.get(serial)-1);});return child;
 }});
 const server=createServer({store,token,gateway});await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;
 t.after(async()=>{await gateway.close();server.closeAllConnections();await new Promise(r=>server.close(r));store.close();fs.rmSync(root,{recursive:true,force:true});});
 const post=async(route,payload,headers={})=>{const response=await fetch(url+route,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',...headers},body:JSON.stringify(payload)});return {status:response.status,body:await response.json()};};
 return {store,gateway,server,url,post,maxBySerial,getMax:()=>maxActive};
}
test('HTTP leases run two phones concurrently while serializing one physical phone',async t=>{
 const {post,getMax,maxBySerial}=await setup(t);
 const a=await post('/v1/device-leases',{serial:'s1',owner:'parse-links:one'}),b=await post('/v1/device-leases',{serial:'s2',owner:'poi:two'});assert.equal(a.status,201);assert.equal(b.status,201);assert.notEqual(a.body.device.clipboard_port,b.body.device.clipboard_port);
 const command=lease=>post('/v1/device-leases/command',{lease,args:['shell',"'input'","'tap'","'10'","'10'"]});
 const results=await Promise.all([command(a.body.lease),command(a.body.lease),command(b.body.lease)]);
 assert.ok(results.every(r=>r.status===200));assert.equal(getMax(),2);assert.equal(maxBySerial.get('s1'),1);assert.equal(maxBySerial.get('s2'),1);
 assert.equal((await post('/v1/device-leases/release',{lease:a.body.lease})).status,200);
 assert.equal((await command(a.body.lease)).body.error.code,'LEASE_LOST');
 const fresh=await post('/v1/device-leases',{serial:'s1',owner:'parse-links:new'});assert.equal(fresh.status,201);assert.ok(fresh.body.lease.generation>a.body.lease.generation);
});
test('lease API rejects wrong physical device, invalid authority and unauthenticated calls',async t=>{
 const {post,url}=await setup(t),acquired=await post('/v1/device-leases',{serial:'s1',owner:'tool'}),lease=acquired.body.lease;
 const bad=await post('/v1/device-leases/command',{lease,serial:'s2',args:['shell',"'input'","'tap'","'1'","'2'"]});assert.equal(bad.body.error.code,'DEVICE_IDENTITY_MISMATCH');
 assert.equal((await post('/v1/device-leases/heartbeat',{lease:{...lease,token:'not-the-token'}})).body.error.code,'LEASE_LOST');
 assert.equal((await fetch(url+'/v1/device-leases',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({serial:'s1',owner:'tool'})})).status,401);
 const listed=await (await fetch(url+'/v1/devices',{headers:{authorization:'Bearer '+token}})).json();assert.ok(!JSON.stringify(listed).includes(lease.token));
 assert.equal((await post('/v1/device-leases/command',{lease,args:['shell',"'su'","'-c'","'arbitrary'"]})).body.error.code,'ADB_COMMAND_UNSUPPORTED');
});
test('heartbeat renews a lease and lease release closes future command admission',async t=>{
 const {store,post}=await setup(t);let clock=100;store.now=()=>clock;
 const acquired=await post('/v1/device-leases',{serial:'s1',owner:'tool'});clock=1100;
 const renewed=await post('/v1/device-leases/heartbeat',{lease:acquired.body.lease});assert.equal(renewed.status,200);assert.ok(renewed.body.lease.expires>acquired.body.lease.expires);
 assert.equal((await post('/v1/device-leases/assert',{lease:renewed.body.lease})).body.valid,true);
 assert.equal((await post('/v1/device-leases/release',{lease:renewed.body.lease})).body.released,true);
});
test('a person can preempt a busy phone: automation stops, the item finishes, the mode comes back',async t=>{
 const {store,post}=await setup(t);
 store.modes=new (require('../service/device_modes').DeviceModes)(store);
 store.modes.set('android:s1',{mode:'crawl',projects:['kol-food']});
 const busy=store.externalLease('android:s1','local:fake-collection');
 setTimeout(()=>store.releaseExternal(busy),700);
 const started=Date.now(),taken=await post('/v1/device-leases',{device_id:'android:s1',owner:'console:abc',preempt:true});
 assert.equal(taken.status,201);
 assert.ok(Date.now()-started>=600,'waited for the running item');
 assert.equal(store.modes.get('android:s1').mode,'off');
 assert.equal((await post('/v1/device-leases',{device_id:'android:s2',owner:'console:abc',preempt:'yes'})).status,400);
 assert.equal((await post('/v1/device-leases/release',{lease:taken.body.lease})).status,200);
 const back=store.modes.get('android:s1');
 assert.equal(back.mode,'crawl');assert.deepEqual(back.projects,['kol-food']);
});

test('a taken phone gets its own mode back however the taking ends: two people, a closed browser, a lease that ran out',async t=>{
 const {store,post,url,server}=await setup(t);
 store.modes=new (require('../service/device_modes').DeviceModes)(store);
 const mine={mode:'crawl',projects:['kol-food']},mode=()=>{const {mode,projects}=store.modes.get('android:s1');return {mode,projects};};
 store.modes.set('android:s1',mine);
 const take=(owner,signal)=>fetch(url+'/v1/device-leases',{method:'POST',signal,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({device_id:'android:s1',owner,preempt:true})});
 const until=async check=>{for(const end=Date.now()+5000;Date.now()<end&&!check();)await new Promise(r=>setTimeout(r,20));};

 const first=(await (await take('console:one')).json()).lease,second=take('console:two');
 await new Promise(r=>setTimeout(r,100));
 assert.equal((await post('/v1/device-leases/release',{lease:first})).status,200);
 const lease=(await (await second).json()).lease;
 assert.equal(mode().mode,'off','the second one has it now');
 assert.equal((await post('/v1/device-leases/release',{lease})).status,200);
 assert.deepEqual(mode(),mine);

 const busy=store.externalLease('android:s1','local:fake-collection'),browser=new AbortController(),gone=take('console:three',browser.signal);
 await until(()=>mode().mode==='off');
 browser.abort();await assert.rejects(gone);
 await until(()=>mode().mode==='crawl');
 assert.deepEqual(mode(),mine);
 store.releaseExternal(busy);
 await new Promise(r=>setTimeout(r,600));
 assert.equal(store.devices().find(d=>d.id==='android:s1').owner,null,'no lease for someone who left');

 const held=(await (await take('console:four')).json()).lease;assert.equal(mode().mode,'off');
 const real=store.now;store.now=()=>held.expires+1;
 store.expire();server.sweepIdleExternalLeases();
 assert.deepEqual(mode(),mine);
 store.now=real;
});

test('the plan of a phone counts the evening it has just worked, also after midnight',async t=>{
 const store=new Store(),now=Date.parse('2026-12-23T02:00:00+08:00');store.now=()=>now;
 store.register({id:'android:s1',serial:'s1',kind:'android',capabilities:[]});
 const {WebActivity}=require('../service/web_activity'),{Pacer,loadProfile}=require('../service/pacer');
 const pacer=new Pacer(store,loadProfile('human_v1'),{now:()=>now}),webActivity=new WebActivity(store,new Map(),{pacer,plan:{devices:{}}});
 const server=createServer({store,token,pacer,webActivity});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{await webActivity.close();server.closeAllConnections();await new Promise(r=>server.close(r));store.close();});
 for(const [at,state] of [['2026-12-22T23:00:00+08:00','done'],['2026-12-22T03:00:00+08:00','done']])
  store.db.prepare("INSERT INTO activities(kind,device_id,payload,state,created,done_at) VALUES('follow','android:s1','{}',?,?,?)").run(state,Date.parse(at),Date.parse(at));
 const plan=await (await fetch(`http://127.0.0.1:${server.address().port}/v1/devices/android%3As1/plan`,{headers:{authorization:'Bearer '+token}})).json();
 assert.equal(plan.counts.follow.done,1,'the day of the activities ends at 04:00');
});
