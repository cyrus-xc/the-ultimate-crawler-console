'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),net=require('node:net'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {WebSocket}=require('ws');
const {Store,DEFAULT_EXTERNAL_LEASE_IDLE_MS,parseExternalIdleTimeoutMs}=require('../service/store');
const {createServer}=require('../service/server');
const {DesktopControl,isRfbUserActivity}=require('../service/desktop_control');
const {DeviceModes}=require('../service/device_modes');
const {Watcher}=require('../tools/watcher/watcher');
const {Checkup,gather,stuckExternalLeaseFindings,EXTERNAL_LEASE_STUCK_MS}=require('../tools/watcher/checkup');

const MIN=60000,HOUR=60*MIN;
const TOKEN='fixture-external-lease-token-0123456789abcdef';

test('parseExternalIdleTimeoutMs defaults to 15 minutes and respects valid overrides',()=>{
 assert.equal(DEFAULT_EXTERNAL_LEASE_IDLE_MS,900000);
 assert.equal(parseExternalIdleTimeoutMs(undefined),900000);
 assert.equal(parseExternalIdleTimeoutMs(''),900000);
 assert.equal(parseExternalIdleTimeoutMs('0'),900000);
 assert.equal(parseExternalIdleTimeoutMs('-5'),900000);
 assert.equal(parseExternalIdleTimeoutMs('abc'),900000);
 assert.equal(parseExternalIdleTimeoutMs('120000'),120000);
});

test('isRfbUserActivity ignores passive RFB polling/handshake and detects real user input',()=>{
 // Handshake & passive messages -> false
 assert.equal(isRfbUserActivity(Buffer.from('RFB 003.008\n')),false);
 assert.equal(isRfbUserActivity(Buffer.from([1])),false); // SecurityType / ClientInit
 assert.equal(isRfbUserActivity(Buffer.from([3,1,0,0,0,0,5,0,3,132])),false); // FramebufferUpdateRequest (10B)
 assert.equal(isRfbUserActivity(Buffer.alloc(20,0)),false); // SetPixelFormat (20B)
 assert.equal(isRfbUserActivity(Buffer.from([2,0,0,1,0,0,0,0])),false); // SetEncodings (8B)
 assert.equal(isRfbUserActivity(Buffer.from([150,1,0,0,0,0,5,0,3,132])),false); // EnableContinuousUpdates (10B)
 assert.equal(isRfbUserActivity(Buffer.from([248,0,0,0,0,0,0,0,0])),false); // ClientFence (9B)
 assert.equal(isRfbUserActivity(Buffer.from([3,1,0,0,0,0,5,0,3,132,3,1,0,0,0,0,5,0,3,132])),false); // 2x FramebufferUpdateRequest
 assert.equal(isRfbUserActivity(Buffer.from([255,1,0,0,0,0,0,0,0,0,0,0])),false); // QEMU non-key submessage
 // SetDesktopSize (type 251): byte +6 is number-of-screens; screen-ID starting with 4 or 5 must NOT false-positive
 const sds4=Buffer.alloc(24,0);sds4[0]=251;sds4[6]=1;sds4[8]=4;
 const sds5=Buffer.alloc(24,0);sds5[0]=251;sds5[6]=1;sds5[8]=5;
 assert.equal(isRfbUserActivity(sds4),false);
 assert.equal(isRfbUserActivity(sds5),false);
 // Coalesced SetDesktopSize + PointerEvent -> true
 assert.equal(isRfbUserActivity(Buffer.concat([sds4,Buffer.from([5,1,0,10,0,20])])),true);

 // Real user input -> true
 assert.equal(isRfbUserActivity(Buffer.from([4,1,0,0,0,0,0,65])),true); // KeyEvent (8B)
 assert.equal(isRfbUserActivity(Buffer.from([5,1,0,100,0,200])),true); // PointerEvent (6B)
 assert.equal(isRfbUserActivity(Buffer.from([6,0,0,0,0,0,0,2,0x68,0x69])),true); // ClientCutText
 assert.equal(isRfbUserActivity(Buffer.from([255,0,0,1,0,0,0,65,0,0,0,30])),true); // QEMU ExtendedKeyEvent
 // Coalesced FramebufferUpdateRequest + PointerEvent -> true
 assert.equal(isRfbUserActivity(Buffer.from([3,1,0,0,0,0,5,0,3,132,5,0,0,50,0,60])),true);
});

test('Store: external lease expires cleanly on passive heartbeat after 15m without quarantining device',t=>{
 let now=1_000_000;
 const store=new Store(':memory:',{now:()=>now,leaseMs:30000,externalIdleTimeoutMs:900000});
 t.after(()=>store.close());
 store.register({id:'android:c7dee0b3',kind:'android',serial:'c7dee0b3',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 const lease=store.externalLease('android:c7dee0b3','external:pipeline:console:test-1');

 // Passive heartbeats every 10s for 14m50s keep lease alive while under 15m
 for(let i=0;i<89;i++){
  now+=10000;
  const renewed=store.heartbeat(lease);
  assert.equal(renewed.expires,now+30000);
 }
 assert.equal(store.devices()[0].owner,'external:pipeline:console:test-1');

 // Reaching 15m (900s) with no real activity cleanly releases lease and throws IDLE_TIMEOUT
 now+=10000;
 assert.throws(()=>store.heartbeat(lease),{code:'IDLE_TIMEOUT',status:409});
 const dev=store.devices()[0];
 assert.equal(dev.owner,null,'lease must be released');
 assert.equal(dev.quarantined,0,'idle release must NOT quarantine device');
 const rel=store.db.prepare("SELECT payload FROM events WHERE type='lease.released' ORDER BY seq DESC LIMIT 1").get();
 assert.ok(rel);
 const payload=JSON.parse(rel.payload);
 assert.equal(payload.reason,'IDLE_TIMEOUT');
 assert.equal(payload.idle_ms,900000);
 // New work can immediately claim the device
 store.submit({schema_version:'crawler.request.v1',idempotency_key:'after-idle',platform:'xiaohongshu',operation:'post.detail',targets:[{post_id:'p1'}]});
 assert.equal(store.claim()?.device_id,'android:c7dee0b3');
});

test('Store: real activity resets idle clock and internal local/discovery leases are exempt',t=>{
 let now=1_000_000;
 const store=new Store(':memory:',{now:()=>now,leaseMs:30000,externalIdleTimeoutMs:10000});
 t.after(()=>store.close());
 store.register({id:'android:c7dee0b3',kind:'android',serial:'c7dee0b3',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 store.register({id:'android:7e9c701e',kind:'android',serial:'7e9c701e',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 const ext=store.externalLease('android:c7dee0b3','external:pipeline:console:active');
 const local=store.externalLease('android:7e9c701e','local:phone-warmup');

 // Active human session: activity every 6s stays alive well past 10s idle threshold
 for(let i=0;i<5;i++){
  now+=6000;
  store.recordExternalActivity(ext);
  store.heartbeat(ext);
  store.heartbeat(local);
 }
 assert.equal(store.devices().find(d=>d.id==='android:c7dee0b3').owner,'external:pipeline:console:active');
 assert.equal(store.devices().find(d=>d.id==='android:7e9c701e').owner,'local:phone-warmup');

 // Explicit heartbeat({activity:true}) also resets idle clock
 now+=8000;
 store.heartbeat(ext,{activity:true});
 now+=8000;
 store.heartbeat(ext);
 assert.equal(store.devices().find(d=>d.id==='android:c7dee0b3').owner,'external:pipeline:console:active');

 // Local lease is never expired by external idle guard even with zero activity for 30s
 now+=11000;
 assert.doesNotThrow(()=>store.heartbeat(local));
 assert.throws(()=>store.heartbeat(ext),{code:'IDLE_TIMEOUT'});
});

test('HTTP server: idle phone console lease auto-releases with IDLE_TIMEOUT, zero quarantine, and restores preempted mode',async t=>{
 let now=1_000_000;
 const store=new Store(':memory:',{now:()=>now,leaseMs:30000,externalIdleTimeoutMs:60000});
 store.modes=new DeviceModes(store);
 t.after(()=>store.close());
 store.register({id:'android:c7dee0b3',kind:'android',serial:'c7dee0b3',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 store.modes.set('android:c7dee0b3',{mode:'mixed'});
 const touched=[];
 const displays={touch:(id,events)=>{touched.push([id,events.length]);return {accepted:events.length};}};
 const server=createServer({store,token:TOKEN,displays,idleSweepMs:0});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{await server.drainDesktop();server.closeAllConnections();await new Promise(r=>server.close(r));});
 const base='http://127.0.0.1:'+server.address().port;
 const post=(route,body)=>fetch(base+route,{method:'POST',headers:{Authorization:'Bearer '+TOKEN,'Content-Type':'application/json'},body:JSON.stringify(body)});

 // Acquire with preempt:true (sets mode='off')
 const acq=await post('/v1/device-leases',{device_id:'android:c7dee0b3',owner:'console:u1',preempt:true});
 assert.equal(acq.status,201);
 const {lease}=await acq.json();
 assert.equal(store.modes.get('android:c7dee0b3').mode,'off');

 // Heartbeat at +20s + real touch at +40s resets idle timer so passive heartbeats at +60s & +80s (20s & 40s after touch) still succeed
 now+=20000;
 assert.equal((await post('/v1/device-leases/heartbeat',{lease})).status,200);
 now+=20000;
 assert.equal((await post('/v1/device-leases/touch',{lease,events:[{a:'down',x:0.5,y:0.5,t:0},{a:'up',x:0.5,y:0.5,t:10}]})).status,200);
 assert.equal(touched.length,1);
 assert.equal((await post('/v1/device-leases/heartbeat',{lease})).status,200);
 now+=20000;
 assert.equal((await post('/v1/device-leases/heartbeat',{lease})).status,200);
 now+=20000;
 assert.equal((await post('/v1/device-leases/heartbeat',{lease})).status,200);

 // Now go idle for 60s since touch at +40s: heartbeat at +100s hits 60s idle -> 409 IDLE_TIMEOUT
 now+=20000;
 const hb=await post('/v1/device-leases/heartbeat',{lease});
 assert.equal(hb.status,409);
 const errBody=await hb.json();
 assert.equal(errBody.error.code,'IDLE_TIMEOUT');
 const dev=store.devices()[0];
 assert.equal(dev.owner,null);
 assert.equal(dev.quarantined,0);
 assert.equal(store.modes.get('android:c7dee0b3').mode,'mixed','preempted mode must be restored');
});

test('HTTP server: background idle reaper releases forgotten external lease without quarantine',async t=>{
 let now=1_000_000;
 const store=new Store(':memory:',{now:()=>now,leaseMs:300000,externalIdleTimeoutMs:60000});
 t.after(()=>store.close());
 store.register({id:'android:c7dee0b3',kind:'android',serial:'c7dee0b3',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 const server=createServer({store,token:TOKEN,idleSweepMs:0});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{await server.drainDesktop();server.closeAllConnections();await new Promise(r=>server.close(r));});
 store.externalLease('android:c7dee0b3','external:pipeline:console:forgotten');
 now+=60001;
 server.sweepIdleExternalLeases();
 await new Promise(r=>setTimeout(r,30));
 const dev=store.devices()[0];
 assert.equal(dev.owner,null);
 assert.equal(dev.quarantined,0);
});

test('DesktopControl: passive RFB FramebufferUpdateRequest does not keep web leases alive; idle closes with 4008 IDLE_TIMEOUT without quarantine',async t=>{
 let now=1_000_000;
 const store=new Store(':memory:',{now:()=>now,leaseMs:300000,externalIdleTimeoutMs:60000});
 t.after(()=>store.close());
 for(const id of ['web:xhs:default','web:douyin:default'])store.register({id,kind:'web'});
 const leases=store.devices().map(d=>store.externalLease(d.id,'external:pipeline:console-desktop:1'));
 const tcp=net.createServer(s=>s.on('error',()=>{}));
 await new Promise(r=>tcp.listen(0,'127.0.0.1',r));
 t.after(()=>tcp.close());
 const server=createServer({store,token:TOKEN,idleSweepMs:0});
 const control=new DesktopControl(store,{token:TOKEN,port:tcp.address().port,idleTimeoutMs:60000});
 control.attach(server);
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{await control.close();await server.drainDesktop();server.closeAllConnections();await new Promise(r=>server.close(r));});

 const ws=new WebSocket('ws://127.0.0.1:'+server.address().port+'/v1/desktop/socket',['binary'],{
  headers:{Authorization:'Bearer '+TOKEN,'X-Crawler-Leases':JSON.stringify(leases)},
 });
 await new Promise((r,j)=>{ws.once('open',r);ws.once('error',j);});
 t.after(()=>ws.terminate());

 // Advance 30s and send real PointerEvent -> resets idle clock
 now+=30000;
 ws.send(Buffer.from([5,1,0,100,0,200]));
 await new Promise(r=>setTimeout(r,50));
 assert.equal(ws.readyState,WebSocket.OPEN);

 // Advance 40s (total 70s since start, 40s since PointerEvent) and send ONLY passive FramebufferUpdateRequest
 now+=40000;
 ws.send(Buffer.from([3,1,0,0,0,0,5,0,3,132]));
 await new Promise(r=>setTimeout(r,150));
 assert.equal(ws.readyState,WebSocket.OPEN,'still within 60s of PointerEvent');

 // Advance another 25s (65s since PointerEvent) -> must auto-close with 4008 IDLE_TIMEOUT & release all leases without quarantine
 const closed=new Promise(resolve=>ws.once('close',(code,reason)=>resolve({code,reason:reason.toString()})));
 now+=25000;
 const ev=await closed;
 assert.equal(ev.code,4008);
 assert.equal(ev.reason,'IDLE_TIMEOUT');
 // Wait briefly for releaseIdleLeases promise to settle
 for(let i=0;i<30&&store.devices().some(d=>d.owner);i++)await new Promise(r=>setTimeout(r,20));
 assert.ok(store.devices().every(d=>!d.owner),'all web leases released');
 assert.ok(store.devices().every(d=>!d.quarantined),'no web device quarantined on idle timeout');
});

test('checkup.js: stuckExternalLeaseFindings alerts in English when external:* lease > 30m blocks waiting_resources (DEVICES_BUSY)',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'checkup-lease-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const runtime=path.join(dir,'runtime');
 fs.mkdirSync(runtime,{recursive:true});
 let now=Date.UTC(2026,11,19,2,0);
 const store=new Store(path.join(runtime,'queue.db'),{now:()=>now,leaseMs:300000,externalIdleTimeoutMs:900000});
 t.after(()=>store.close());
 store.register({id:'android:c7dee0b3',kind:'android',serial:'c7dee0b3',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 store.register({id:'web:bili:default',kind:'web',capabilities:[{platform:'bili',operation:'post.metrics'}]});

 assert.equal(EXTERNAL_LEASE_STUCK_MS,30*MIN);
 // Acquire external lease on OPPO
 const lease=store.externalLease('android:c7dee0b3','external:pipeline:console:stuck-demo');

 // Submit an XHS request -> enters waiting_resources / DEVICES_BUSY because OPPO is held
 store.submit({schema_version:'crawler.request.v1',idempotency_key:'xhs-wait-1',platform:'xiaohongshu',operation:'post.detail',targets:[{post_id:'p1'}]});
 assert.equal(store.claim(),null);

 // At +20 min: under 30 min threshold -> no alert
 now+=20*MIN;
 store.db.prepare('UPDATE leases SET expires=? WHERE token=?').run(now+300000,lease.token);
 assert.deepEqual(stuckExternalLeaseFindings(store.db,now),[]);

 // At +35 min: exceeds 30 min threshold while XHS request is waiting_resources / DEVICES_BUSY -> English must alert!
 now+=15*MIN;
 store.db.prepare('UPDATE leases SET expires=? WHERE token=?').run(now+300000,lease.token);
 const findings=stuckExternalLeaseFindings(store.db,now);
 assert.equal(findings.length,1);
 assert.equal(findings[0].key,'external_lease:android:c7dee0b3');
 assert.equal(findings[0].must,true);
 assert.equal(findings[0].lasting,true);
 assert.equal(findings[0].kind,'external_lease_stuck');
 assert.match(findings[0].what,/OPPO has been held continuously by external lease external:pipeline:console:stuck-demo for 35 min \(idle 35 min\) while 1 request\(s\) are waiting_resources \(DEVICES_BUSY\)/);
 assert.ok(!findings[0].what.includes(lease.token),'must never leak lease token');

 // Fallback path: even without lease_activity row (legacy DB), falls back to events lease.acquired!
 store.db.prepare('DELETE FROM lease_activity WHERE token=?').run(lease.token);
 const legacyFindings=stuckExternalLeaseFindings(store.db,now);
 assert.equal(legacyFindings.length,1);
 assert.match(legacyFindings[0].what,/held continuously by external lease external:pipeline:console:stuck-demo for 35 min while 1 request\(s\) are waiting_resources \(DEVICES_BUSY\)/);

 // Unrelated platform waiting does NOT trigger alert for OPPO; local:* leases never trigger alert
 store.db.prepare("UPDATE requests SET state='succeeded',reason=NULL").run();
 assert.deepEqual(stuckExternalLeaseFindings(store.db,now),[]);
 store.submit({schema_version:'crawler.request.v1',idempotency_key:'bili-wait-1',platform:'bili',operation:'post.metrics',targets:[{post_id:'BV1'}]});
 store.db.prepare("UPDATE requests SET state='waiting_resources',reason='DEVICES_BUSY' WHERE key='bili-wait-1'").run();
 assert.deepEqual(stuckExternalLeaseFindings(store.db,now),[],'bili waiting must not blame XHS-only OPPO');

 // End-to-end through Checkup.cycle() -> alerts once, then emits Resolved when released
 store.db.prepare("UPDATE requests SET state='waiting_resources',reason='DEVICES_BUSY' WHERE key='xhs-wait-1'").run();
 const sent=[];
 const w=new Watcher({runtime,env:{FEISHU_APP_ID:'a',PIPELINE_AGENT_APP_SECRET:'s',FEISHU_CHAT_ID:'c',FEISHU_INFRA_CHAT_ID:'infra'},until:now+1,now:()=>now,fetchImpl:async(url,opts)=>{
  const b=JSON.parse(opts.body||'{}');
  if(url.includes('tenant_access_token'))return {ok:true,json:async()=>({tenant_access_token:'t'})};
  if(url.includes('/im/v1/messages')){sent.push({chat:b.receive_id,text:JSON.parse(b.content).text});return {ok:true,json:async()=>({code:0})};}
  if(url.includes('chat/completions'))return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify({findings:[{id:1,tell:false,why:'test'}]})}}]})};
  return {ok:true,json:async()=>({code:0})};
 }});
 w.state.model={up:true,served:'qwen3.8-flash'};
 w.checkup=new Checkup(w,{units:async()=>[{id:'ultimate-crawler.service',enabled:true,active:'active',result:'success',ended:null}]});
 await w.checkup.cycle(now);
 assert.equal(sent.length,1);
 assert.equal(sent[0].chat,'c');
 assert.match(sent[0].text,/OPPO has been held continuously by external lease/);
 // Release lease -> Resolved notice routed to infra channel on next 3h cycle
 store.releaseExternal(lease);
 now+=3*HOUR;
 await w.checkup.cycle(now);
 assert.equal(sent.length,2);
 assert.equal(sent[1].chat,'infra');
 assert.match(sent[1].text,/Resolved \(now ready,.*previous alert cleared — OPPO has been held continuously/);
});
