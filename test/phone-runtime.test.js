'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {PhoneRuntime,processStart}=require('../adapters/xhs-phone/runtime');
function fixture(t,{running=true}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'phone-runtime-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const binary=path.join(dir,'frida');fs.writeFileSync(binary,'fixture');const sha=crypto.createHash('sha256').update('fixture').digest('hex');
 const calls=[],state={running,start:'12345',version:'9.51.0',removeFail:false,appPid:'123',forward:false};
 const stat=()=>`900 (frida server) ${['S',...Array(18).fill('0'),state.start].join(' ')}`;
 const adb={serial:'s',devices:async()=>[{serial:'s',state:'device'}],wait:async()=>{},shell:async(...args)=>{
  calls.push(args);
  if(args[0]==='pidof')return args[1]==='com.xingin.xhs'?state.appPid:state.running?'900':'';
  if(args[0]==='dumpsys'&&args[1]==='package')return 'versionName='+state.version;
  if(args[0]==='dumpsys')return `mResumedActivity: ActivityRecord{abc u0 com.xingin.xhs/.Main}\n * Hist #0: ActivityRecord{abc u0 com.xingin.xhs/.Main}\n app=ProcessRecord{xyz ${state.appPid}:com.xingin.xhs/u0}`;
  if(args[0]==='am'&&args[1]==='force-stop'){state.appPid='456';return '';}
  if(args[0]==='pm')return 'package:/data/app/~~pkg==/base.apk';
  if(args[0]==='cat')return 'com.xingin.xhs\0';
  return '';
 },command:async args=>{
  calls.push(args);
  if(args[0]==='forward'){if(args[1]==='tcp:0'){state.forward=true;return '41000';}if(args[1]==='--list')return state.forward?'s tcp:41000 tcp:27043':'';if(args[1]==='--remove'&&state.removeFail)throw Error('remove');return '';}
  const cmd=args[3]||'';
  if(cmd.includes('sha256sum'))return sha+' file';
  if(cmd.includes(' -l ')){state.running=true;return '';}
  if(cmd.includes('kill ')){
   if(!state.ignoreTerm||cmd.includes('-KILL'))state.running=false;
   return '';
  }
  if(cmd.includes('/stat'))return state.running?stat():'';
  return '';
 }};
 let clock=0;const runtime=new PhoneRuntime(adb,{now:()=>clock+=1000,binary,sha256:sha,contract:{package:'com.xingin.xhs',version:'9.51.0',apk_sha256:sha}});
 return {runtime,adb,state,calls,stat};
}
// A frida-server left running by an earlier service process had no owner: once
// wedged (NotSupportedError on every attach) close() never killed it.
test('an orphaned xhs-lab-frida server is adopted by its /proc identity, then killed and respawned',async t=>{
 const {runtime,state,calls}=fixture(t);
 assert.equal((await runtime.ensure()).endpoint,'127.0.0.1:41000');
 assert.deepEqual(runtime.ownedServer,{pid:'900',start:'12345'});
 assert.ok(!calls.some(a=>(a[3]||'').includes(' -l ')),'the running server is used, not started twice');
 await runtime.close();
 assert.ok(calls.some(a=>a[0]==='forward'&&a[1]==='--remove'&&a[2]==='tcp:41000'));
 assert.deepEqual(calls.map(a=>a[3]).filter(a=>a?.startsWith("'kill ")),["'kill 900'"],'only that pid');
 assert.equal(runtime.ownedServer,null);assert.equal(state.running,false);
 state.start='22222';state.forward=false;await runtime.restartApp();
 assert.equal(calls.filter(a=>(a[3]||'').includes(' -l ')).length,1,'a fresh server is started');
 assert.deepEqual(runtime.ownedServer,{pid:'900',start:'22222'});
 assert.ok(!calls.some(a=>a.includes('kill-server')));
});
test('a remembered server that is gone is replaced by the one actually running',async t=>{
 const {runtime,calls}=fixture(t);runtime.ownedServer={pid:'26330',start:'161107065'};
 await runtime.ensure();assert.deepEqual(runtime.ownedServer,{pid:'900',start:'12345'});
 await runtime.close();assert.deepEqual(calls.map(a=>a[3]).filter(a=>a?.startsWith("'kill ")),["'kill 900'"]);
});
test('two servers under the name, or one without a readable identity, are never adopted',async t=>{
 const two=fixture(t),shell=two.adb.shell;two.adb.shell=async(...a)=>a[0]==='pidof'&&a[1]!=='com.xingin.xhs'?'900 901':shell(...a);
 await assert.rejects(two.runtime.ensure(),{code:'RUNTIME_PROCESS_AMBIGUOUS'});assert.equal(two.runtime.ownedServer,null);
 const odd=fixture(t),command=odd.adb.command;odd.adb.command=async a=>a[3]?.includes('/stat')?'unparseable':command(a);
 await assert.rejects(odd.runtime.ensure(),{code:'RUNTIME_PROCESS_IDENTITY_UNAVAILABLE'});assert.equal(odd.runtime.ownedServer,null);
});
test('owned runtime cleanup is idempotent and checks process creation identity',async t=>{
 const {runtime,calls,stat}=fixture(t,{running:false});assert.equal(processStart(stat()),'12345');await runtime.ensure();await runtime.close();const count=calls.length;await runtime.close();
 assert.equal(calls.length,count);assert.ok(calls.some(a=>(a[3]||'').includes('kill 900')));
});
test('a stuck owned runtime gets one targeted force-stop after the normal grace period',async t=>{
 const {runtime,state,calls}=fixture(t,{running:false});state.ignoreTerm=true;
 await runtime.ensure();await runtime.close();
 assert.equal(runtime.ownedServer,null);
 assert.deepEqual(calls.map(a=>a[3]).filter(a=>a?.startsWith("'kill ")),["'kill 900'","'kill -KILL 900'"]);
});
test('an unidentified runtime is fenced without sending SIGTERM or SIGKILL',async t=>{
 const {runtime,adb,calls}=fixture(t,{running:false});
 await runtime.ensure();const command=adb.command;
 adb.command=async args=>args[3]?.includes('/stat')?'unparseable':command(args);
 await assert.rejects(runtime.close(),e=>e.code==='RUNTIME_CLEANUP_FAILED'&&e.cleanup_codes.includes('RUNTIME_PROCESS_IDENTITY_UNAVAILABLE'));
 assert.equal(calls.some(a=>a[3]?.startsWith("'kill ")),false);
});
test('PID reuse does not authorize killing a replacement runtime',async t=>{
 const {runtime,calls,state}=fixture(t,{running:false});await runtime.ensure();state.start='99999';await runtime.close();assert.ok(!calls.some(a=>(a[3]||'').includes('kill ')));
});
test('one cleanup failure does not skip other owned cleanup',async t=>{
 const {runtime,calls,state}=fixture(t,{running:false});await runtime.ensure();state.removeFail=true;await assert.rejects(runtime.close(),{code:'RUNTIME_CLEANUP_FAILED'});
 assert.ok(calls.some(a=>(a[3]||'').includes('kill 900')));state.removeFail=false;await runtime.close();assert.equal(runtime.forward,null);
});
test('passive mode still enforces App version before runtime setup',async t=>{
 const {runtime,calls,state}=fixture(t);state.version='unknown';await assert.rejects(runtime.ensure(),{code:'APP_VERSION_MISMATCH'});assert.ok(!calls.some(a=>a[0]==='forward'||a[0]==='push'));
});

test('warm App recovery restarts only XHS, reacquires its PID and retains owned forward/runtime',async t=>{
 const {runtime,calls}=fixture(t,{running:false});const first=await runtime.ensure(),server=runtime.ownedServer;
 const recovered=await runtime.restartApp();
 assert.equal(first.pid,123);assert.equal(recovered.pid,456);assert.equal(recovered.endpoint,first.endpoint);assert.equal(runtime.ownedServer,server);
 assert.deepEqual(calls.filter(a=>a[0]==='am'),[['am','force-stop','com.xingin.xhs']]);
 assert.equal(calls.filter(a=>a[0]==='forward'&&a[1]==='tcp:0').length,1);
 assert.ok(!calls.some(a=>a.includes('clear')||a.includes('uninstall')));
 await runtime.close();assert.equal(calls.filter(a=>a[0]==='forward'&&a[1]==='--remove').length,1);
 assert.equal(calls.filter(a=>(a[3]||'').includes('kill 900')).length,1);
});
test('warm App recovery refuses an unknown version before stopping the App',async t=>{
 const {runtime,state,calls}=fixture(t);await runtime.ensure();state.version='changed';
 await assert.rejects(runtime.restartApp(),{code:'APP_VERSION_MISMATCH'});
 assert.ok(!calls.some(a=>a[0]==='am'));await runtime.close();
});
test('a stalled XHS launch gets three attempts then one package restart',async t=>{
 const {runtime,adb,state,calls}=fixture(t);
 state.appPid='';
 await runtime.ensure();
 assert.deepEqual(calls.filter(a=>a[0]==='monkey'||a[0]==='am').map(a=>a[0]),['monkey','monkey','monkey','am','monkey']);
 await runtime.close();
 state.appPid='';
 const shell=adb.shell;
 adb.shell=async(...args)=>{const out=await shell(...args);if(args[0]==='am')state.appPid='';return out;};
 const before=calls.length;
 await assert.rejects(runtime.ensure(),{code:'APP_NOT_READY'});
 assert.deepEqual(calls.slice(before).filter(a=>a[0]==='monkey'||a[0]==='am').map(a=>a[0]),['monkey','monkey','monkey','am','monkey']);
 await runtime.close();
});
test('held discovery foreground checks cannot start or restart the App',async t=>{
 const {runtime,state,calls}=fixture(t);
 assert.equal((await runtime.ensure({foregroundOnly:true})).pid,123);
 state.appPid='';
 await assert.rejects(runtime.ensure({foregroundOnly:true}),{code:'APP_NOT_READY'});
 assert.equal(calls.some(a=>a[0]==='monkey'||a[0]==='am'),false);
 await runtime.close();
});
// 12-05: both phones lost their first search of the day to APP_MAIN_PROCESS_MISMATCH.
test('an App process still starting is waited for; a different process name is a mismatch with its source',async t=>{
 const {runtime,adb}=fixture(t),shell=adb.shell;let names=['<pre-initialized>\0','','com.xingin.xhs\0'];
 adb.shell=async(...args)=>args[0]==='cat'?names.shift():shell(...args);
 assert.equal(await runtime.waitForForeground(),'123');
 names=['com.xingin.xhs:push\0'];
 await assert.rejects(runtime.foregroundPid(),e=>e.code==='APP_MAIN_PROCESS_MISMATCH'&&e.scope==='device'&&e.diagnostics.stage==='foreground');
});

// Redmi 12-16 14:06 and 12-23 11:49 KST: the attach hung right after a launch. OPPO 12-13 12:24: the pid was gone.
test('an App we launch is left to settle and its pid is read again; an open App is taken at once',async t=>{
 const {runtime,adb,state}=fixture(t),waits=[];adb.wait=async ms=>{waits.push(ms);if(ms>=2000)state.appPid='789';};
 assert.equal((await runtime.ensure()).pid,123);assert.deepEqual(waits,[],'already in front: nothing was launched');
 state.appPid='';const shell=adb.shell;
 adb.shell=async(...args)=>{const out=await shell(...args);if(args[0]==='monkey')state.appPid='456';return out;};
 assert.equal((await runtime.ensure()).pid,789,'the process that stayed');
 assert.deepEqual(waits.filter(ms=>ms>=2000),[2000]);
});
// ---- a dark or locked phone (OPPO 12-23) ----
function screen(t,{asleep,locked}){
 const f=fixture(t),shell=f.adb.shell;let front=false;
 f.adb.shell=async(...args)=>{
  if(args[0]==='input'&&args[2]==='224')asleep=false;
  if(args[0]==='monkey'&&!asleep&&!locked)front=true;
  const answer=await shell(...args);
  if(args[0]!=='dumpsys'||args[1]!=='activity')return answer;
  return `  isSleeping=${asleep}\n${front?answer:'    mResumedActivity: null'}\n  KeyguardController:\n    mKeyguardShowing=${locked}\n    mKeyguardGoingAway=false\n`;
 };
 return {...f,did:name=>f.calls.filter(a=>a[0]===name).map(a=>a.join(' '))};
}
test('a dark phone without a lock is woken once, then the App is started',async t=>{
 const f=screen(t,{asleep:true,locked:false});
 assert.equal((await f.runtime.ensure()).pid,123);
 assert.deepEqual(f.did('input'),['input keyevent 224']);assert.equal(f.did('monkey').length,1);
});
test('a locked phone is PHONE_LOCKED: the App is neither started nor stopped, and a lit lock screen gets no key',async t=>{
 for(const asleep of [true,false])await t.test(asleep?'dark':'lit',async t=>{
  const f=screen(t,{asleep,locked:true});
  await assert.rejects(f.runtime.ensure(),{code:'PHONE_LOCKED',scope:'device'});
  assert.deepEqual([f.did('input').length,f.did('monkey'),f.did('am')],[asleep?1:0,[],[]]);
 });
});
