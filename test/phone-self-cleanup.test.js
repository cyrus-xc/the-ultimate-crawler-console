'use strict';
// USB goes away in the middle of a read: the phone is isolated with our own observer still running on it, and the
// idle proof refuses it for that. The repair -> consumer -> runtime -> gateway chain is real; only adb is simulated.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process');
const {Store}=require('../service/store');
const {DeviceGateway}=require('../service/device_gateway');
const {ConnectionRecovery}=require('../service/connection_recovery');
const {verifyPhoneIdle}=require('../service/phone_idle');
const {PhoneConsumer}=require('../adapters/xhs-phone/consumer');

const SERVER='xhs-lab-frida-16.7.19       xhs-lab-frida-16.7.19 -l 127.0.0.1:27043 -P';
async function world(t,{start='777'}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'self-cleanup-')),stateFile=path.join(dir,'phone-runtime-S.json'),clock={at:1000};
 const phone={online:true,alive:true,start,forwards:['41000']},commands=[];
 const store=new Store(':memory:',{now:()=>clock.at});store.register({id:'phone',kind:'android',serial:'S'});
 // What adb prints for one command, or null when it fails.
 const answer=args=>{
  if(args[0]==='forward'&&args[1]==='--list')return phone.forwards.map(p=>`S tcp:${p} tcp:27043\n`).join('');
  if(!phone.online)return null;
  if(args[0]==='get-state')return 'device';
  if(args[0]==='forward'){const p=args[2].slice(4),had=phone.forwards.includes(p);phone.forwards=phone.forwards.filter(x=>x!==p);return had?'':null;}
  const root=args[1]==='su'?args[3].slice(1,-1):'';
  if(root.startsWith('ps '))return 'NAME                        ARGS\ninit                        init second_stage\n'+(phone.alive?SERVER+'\n':'');
  if(root.startsWith('cat /proc/4321/'))return phone.alive?`4321 (xhs-lab-frida) ${['S',...Array(18).fill('0'),phone.start].join(' ')}`:'';
  if(root==='kill 4321'){phone.alive=false;return '';}
  return null;
 };
 const gateway=new DeviceGateway(store,{spawnProcess:(_exe,args,options)=>{
  commands.push(args.slice(2).join(' '));const out=answer(args.slice(2));
  return spawn('/bin/sh',['-c','printf "%s" "$1"; exit "$2"','adb',out??'',out===null?'1':'0'],options);
 }});
 fs.writeFileSync(stateFile,JSON.stringify({forward:41000,ownedServer:{pid:'4321',start:'777'}}));
 const consumer=new PhoneConsumer({store,gateway,deviceId:'phone',contractPath:path.resolve(__dirname,'../contracts/xhs-app-9.51.0.json'),binary:__filename,sha256:'0'.repeat(64),capture:async()=>({}),stateFile});
 const inventory={snapshot:new Map(),async refresh(){return [...this.snapshot.values()];}};
 const recovery=new ConnectionRecovery(store,gateway,inventory,{sleep:async()=>{},finishCleanup:(_id,lease)=>consumer.finishCleanup(lease),
  verifyIdle:serial=>verifyPhoneIdle(serial,{run:async(_exe,args)=>{const out=answer(args.slice(2));if(out===null)throw Error('adb failed');return {stdout:out};}})});
 t.after(async()=>{await recovery.close();await gateway.close();store.close();fs.rmSync(dir,{recursive:true,force:true});});
 const w={clock,phone,commands,store,consumer,recovery,state:()=>JSON.parse(fs.readFileSync(stateFile,'utf8')),
  device:()=>store.devices()[0],view:()=>recovery.describe(store.devices()[0]),
  plug(on){phone.online=on;if(on)inventory.snapshot.set('S',{serial:'S',state:'device'});else{inventory.snapshot.clear();phone.forwards=[];}},   // adb drops the forwards itself
  async tick(at){clock.at=at;recovery.tick();await Promise.allSettled(recovery.pending.values());}};
 // The end of the read: USB is gone, the forward with it, and the server on the phone cannot be reached.
 w.plug(true);await w.tick(1000);w.plug(false);
 const lease=store.externalLease('phone','read');
 await assert.rejects(consumer.finishCleanup(lease),e=>e.code==='RUNTIME_CLEANUP_FAILED'&&e.cleanup_codes.join()==='ADB_COMMAND_FAILED');
 store.releaseExternal(lease);store.quarantine('phone','RUNTIME_CLEANUP_FAILED');
 assert.deepEqual(w.state(),{forward:null,ownedServer:{pid:'4321',start:'777'}},'a forward that adb has dropped is not an error, the server is still ours');
 return w;
}
test('a phone that lost USB in the middle of a read stops its own observer and is back in service without a person',async t=>{
 const w=await world(t);
 for(let n=0;n<8;n++)await w.tick(w.view().next_retry_at);
 assert.equal(w.view().history[0].code,'PHONE_NOT_DETECTED');
 const back=w.clock.at+20000;assert.ok(w.view().next_retry_at>back+10*60000,'the wait has doubled to '+(w.view().next_retry_at-w.clock.at)+' ms');
 w.plug(true);await w.tick(back);assert.equal(w.view().next_retry_at,back+5000,'tried again as soon as it is back');
 await w.tick(back+5000);
 assert.equal(w.device().quarantined,0);assert.equal(w.device().health,'ready');assert.equal(w.device().owner,null);
 assert.deepEqual(w.commands.filter(c=>c.includes('kill')),["shell su -c 'kill 4321'"]);
 assert.deepEqual(w.state(),{forward:null,ownedServer:null});
});
test('the service does it for a phone whose XHS and UI adapters share one entry, also after a restart in between',async t=>{
 const {start}=require('../service/main'),root=fs.mkdtempSync(path.join(os.tmpdir(),'self-cleanup-service-')),p=name=>path.join(root,name);
 fs.writeFileSync(p('token'),'synthetic-fleet-credential-not-real-1234567890');fs.writeFileSync(p('frida'),'x');fs.writeFileSync(p('alive'),'');
 fs.writeFileSync(p('phone-runtime-S.json'),JSON.stringify({forward:null,ownedServer:{pid:'4321',start:'777'}}));
 fs.writeFileSync(p('adb'),`#!${process.execPath}
const fs=require('fs'),alive=${JSON.stringify(p('alive'))},a=process.argv.slice(2),up=fs.existsSync(alive),cmd=a.slice(2).join(' '),say=s=>process.stdout.write(s);
if(a[0]==='devices')say('List of devices attached\\nS device model:test\\n');
else if(cmd==='get-state')say('device');
else if(cmd==='forward --list');
else if(cmd.includes('ps -A'))say('NAME ARGS\\ninit init second_stage\\n'+(up?${JSON.stringify(SERVER)}+'\\n':''));
else if(cmd.includes('cat /proc/4321/'))say(up?'4321 (server) S '+Array(18).fill('0').join(' ')+' 777':'');
else if(cmd.includes("kill 4321"))fs.rmSync(alive);
else process.exit(2);
`,{mode:0o700});
 fs.writeFileSync(p('phones.json'),JSON.stringify({python:'python3',binary:p('frida'),sha256:'a'.repeat(64),devices:[{serial:'S',operations:['profile.get'],ui_capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]}]}));
 const saved=new Store(p('queue.db'),{now:()=>Date.now()-5001});saved.register({id:'android:S',kind:'android',serial:'S'});saved.quarantine('android:S','RUNTIME_CLEANUP_FAILED');saved.close();
 const service=await start({listen:false,env:{PATH:process.env.PATH,CRAWLER_RUNTIME_DIR:root,CRAWLER_SERVICE_TOKEN_FILE:p('token'),ADB_PATH:p('adb'),CRAWLER_DEVICE_GATEWAY_ENABLED:'true',CRAWLER_LEGACY_ANDROID_LOCK_DIR:p('locks'),
  CRAWLER_PHONE_ENABLED:'1',CRAWLER_PHONE_CONFIG_FILE:p('phones.json'),CRAWLER_PHONE_WARMUP:'0',CRAWLER_WEB_ACTIVITY:'0',XHS_RAW_EVIDENCE_ROOT:p('evidence'),XHS_RAW_EVIDENCE_MOUNT:'',ENABLE_LLM_NETWORK:'0',ENABLE_TIKHUB_NETWORK:'0'}});
 t.after(async()=>{await service.close().catch(()=>{});fs.rmSync(root,{recursive:true,force:true});});
 assert.equal(service.scheduler.worker.adapters.get('android:S').phoneMultiplex,true);
 for(const deadline=Date.now()+5000;service.store.devices()[0].quarantined&&Date.now()<deadline;)await new Promise(r=>setTimeout(r,20));
 assert.equal(service.store.devices()[0].quarantined,0);assert.equal(fs.existsSync(p('alive')),false,'its observer was stopped');
 assert.deepEqual(JSON.parse(fs.readFileSync(p('phone-runtime-S.json'),'utf8')),{forward:null,ownedServer:null});
});
test('an observer that is not ours is never stopped, and its phone stays isolated with the reason',async t=>{
 const w=await world(t,{start:'888'});   // the pid of our server now belongs to another process
 w.plug(true);await w.tick(20000);await w.tick(25000);
 assert.equal(w.device().quarantined,1);assert.equal(w.view().history[0].code,'PHONE_OBSERVER_ACTIVE');
 assert.deepEqual(w.commands.filter(c=>c.includes('kill')),[]);
});
