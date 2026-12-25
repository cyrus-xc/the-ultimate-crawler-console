'use strict';
const {spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {problem} = require('./contract');
const {describeInput} = require('./input_log');

const PACKAGES = new Set(['com.xingin.xhs', 'com.ss.android.ugc.aweme', 'tv.danmaku.bili', 'com.android.chrome', 'com.android.browser']);
const DUMPS = new Set(['/sdcard/handygadgets-ui.xml', '/sdcard/douyin-poi-ui.xml']);
const PLATFORM_HOSTS = {
  xiaohongshu: new Set(['xiaohongshu.com', 'www.xiaohongshu.com', 'xhslink.com', 'www.xhslink.com', 'xhslink.cn', 'www.xhslink.cn']),
  douyin: new Set(['douyin.com', 'www.douyin.com', 'v.douyin.com']),
  bili: new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com', 'space.bilibili.com', 'b23.tv']),
  youtube: new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be']),
  instagram: new Set(['instagram.com', 'www.instagram.com']),
  tiktok: new Set(['tiktok.com', 'www.tiktok.com', 'vm.tiktok.com']),
  lemon8: new Set(['lemon8-app.com', 'www.lemon8-app.com']),
  dianping: new Set(['dianping.com', 'www.dianping.com', 'm.dianping.com']),
  x: new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com']),
};
const PACKAGE_PLATFORM = {'com.xingin.xhs': 'xiaohongshu', 'com.ss.android.ugc.aweme': 'douyin', 'tv.danmaku.bili': 'bili'};
// Photos for a post (or the editor of a topic read) go only to the camera
// folder under the names social.pushImages gives them, and only from a local
// image file; nothing else may be pushed, touched, scanned or removed.
const CAMERA_FILE = /^\/sdcard\/DCIM\/Camera\/IMG_\d{8}_\d{6}_\d{1,2}\.(?:jpe?g|png|webp)$/;
const LOCAL_IMAGE = /^\/(?!.*\/\.\.?\/)[^\x00-\x1f'"`\\$;|<>]+\.(?:jpe?g|png|webp)$/i;
const keyOf = lease => `${lease.device_id}:${lease.generation}:${lease.token}`;
const integer = (value, max=32767) => /^\d+$/.test(value) && Number(value) <= max;
const unsupported = () => { throw problem('ADB_COMMAND_UNSUPPORTED', 400); };

function shellToken(value) {
  // AndroidAdb.shell historically wraps every argument separately. Do not pass
  // those strings through to a second shell or accept partial/mixed quoting.
  if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
  if (!value || /[\x00-\x20'"`\\$;|<>]/.test(value)) unsupported();
  return value;
}
function navigationUrl(value, pkg, device) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password) return false;
  // A browser opens only the local clipboard helper page.
  if (pkg === 'com.android.chrome' || pkg === 'com.android.browser') {
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && Number(url.port) === device.clipboard_port && /^\/[a-f0-9]{48}$/.test(url.pathname) && !url.search && !url.hash;
  }
  if (pkg === 'com.xingin.xhs' && url.protocol === 'xhsdiscover:') {
    // The search link carries exactly one non-empty keyword, as Douyin's does.
    if (url.hostname === 'search') return url.pathname === '/result' && !url.hash && [...url.searchParams.keys()].length === 1 && !!url.searchParams.get('keyword');
    return ['item','user','profile'].includes(url.hostname) && /^\/(?:profile\/)?[a-f0-9]{24}$/i.test(url.pathname) && !url.search && !url.hash;
  }
  if (pkg === 'com.ss.android.ugc.aweme' && url.protocol === 'snssdk1128:') {
    if (url.port) return false;
    if (url.hostname === 'user') {
      if (url.hash) return false;
      if (!url.search && (/^\/profile\/\d+$/.test(url.pathname) || /^\/profile\/[A-Za-z0-9_-]{8,160}$/.test(url.pathname))) return true;
      if (url.pathname === '/profile') {
        const keys = [...url.searchParams.keys()];
        const secUid = url.searchParams.get('sec_uid') || '';
        return keys.length === 1 && keys[0] === 'sec_uid' && /^[A-Za-z0-9_-]{8,160}$/.test(secUid) && url.search === `?sec_uid=${secUid}`;
      }
      return false;
    }
    return (url.hostname === 'aweme' && /^\/detail\/\d+$/.test(url.pathname) && !url.search) ||
      (url.hostname === 'search' && !url.pathname && [...url.searchParams.keys()].every(k => k === 'keyword') && !!url.searchParams.get('keyword'));
  }
  if (pkg === 'tv.danmaku.bili' && url.protocol === 'bilibili:') {
    if (url.port || url.hash) return false;
    if (url.hostname === 'video') return !url.search && /^\/(?:\d{1,20}|BV[0-9A-Za-z]{10})$/.test(url.pathname);
    if (url.hostname === 'space') return !url.search && /^\/\d{1,20}$/.test(url.pathname);
    if (url.hostname === 'search') {
      const keys = [...url.searchParams.keys()];
      return (!url.pathname || url.pathname === '/') && keys.length === 1 && keys[0] === 'keyword' && !!url.searchParams.get('keyword')?.trim();
    }
    if (url.hostname === 'bangumi') return !url.search && /^\/play\/(?:ep|ss)\d{1,20}$/.test(url.pathname);
    return false;
  }
  const platform = PACKAGE_PLATFORM[pkg];
  const hosts = platform ? PLATFORM_HOSTS[platform] : null;
  return ['http:', 'https:'].includes(url.protocol) && (!url.port || ['80', '443'].includes(url.port)) &&
    !!hosts?.has(url.hostname);
}
function validateCommand(args, device) {
  if (!Array.isArray(args) || !args.length || args.length > 320 || args.some(a => typeof a !== 'string' || a.length > 16384 || /[\x00\r\n]/.test(a))) unsupported();
  if (args.length === 1 && args[0] === 'get-state') return {args: [...args], binary: false};
  if (args.length === 3 && args[0] === 'exec-out' && args[1] === 'screencap' && args[2] === '-p') return {args: [...args], binary: true};
  if (args[0] === 'reverse') {
    const port = `tcp:${device.clipboard_port}`;
    if (args.length !== 3 || args[2] !== port || ![port, '--remove'].includes(args[1])) unsupported();
    return {args: [...args], binary: false};
  }
  if (args[0] === 'push') {
    if (args.length !== 3 || !LOCAL_IMAGE.test(args[1]) || !CAMERA_FILE.test(args[2])) unsupported();
    return {args: [...args], binary: false};
  }
  if (args[0] !== 'shell' || args.length < 2) unsupported();
  const words = args.slice(1).map(shellToken), [command, ...rest] = words;
  let valid = false;
  if (command === 'input') {
    const [action, ...values] = rest;
    valid = (action === 'tap' && values.length === 2 && values.every(v => integer(v))) ||
      (action === 'swipe' && [4,5].includes(values.length) && values.slice(0,4).every(v => integer(v)) && (values.length === 4 || integer(values[4],5000))) ||
      (action === 'keyevent' && values.length > 0 && values.length <= 300 && values.every(v => integer(v,1000)));
  } else if (command === 'uiautomator') valid = rest.length === 2 && rest[0] === 'dump' && DUMPS.has(rest[1]);
  else if (command === 'cat') valid = rest.length === 1 && DUMPS.has(rest[0]);
  else if (command === 'rm') valid = rest.length === 2 && rest[0] === '-f' && (DUMPS.has(rest[1]) || CAMERA_FILE.test(rest[1]));
  else if (command === 'touch') valid = rest.length === 4 && rest[0] === '-m' && rest[1] === '-d' && /^@\d{9,11}$/.test(rest[2]) && CAMERA_FILE.test(rest[3]);
  else if (command === 'content') valid = rest.length === 5 && rest[0] === 'query' && rest[1] === '--uri' && rest[2] === 'content://media/external/images/media' && rest[3] === '--projection' && ['_data:date_modified', '_data:date_modified:date_added'].includes(rest[4]);
  else if (command === 'am' && rest[0] === 'broadcast') valid = rest.length === 5 && rest[1] === '-a' && rest[2] === 'android.intent.action.MEDIA_SCANNER_SCAN_FILE' && rest[3] === '-d' && rest[4].startsWith('file://') && CAMERA_FILE.test(rest[4].slice(7));
  else if (command === 'wm') valid = rest.length === 1 && rest[0] === 'size';
  else if (command === 'dumpsys') valid = (rest.length === 2 && rest[0] === 'activity' && rest[1] === 'activities') || (rest.length === 2 && rest[0] === 'package' && PACKAGES.has(rest[1]));
  else if (command === 'pm') valid = (rest.length === 3 && rest[0] === 'list' && rest[1] === 'packages' && PACKAGES.has(rest[2])) || (rest.length === 2 && rest[0] === 'path' && PACKAGES.has(rest[1]));
  else if (command === 'monkey') valid = rest.length === 5 && rest[0] === '-p' && PACKAGES.has(rest[1]) && rest[2] === '-c' && rest[3] === 'android.intent.category.LAUNCHER' && rest[4] === '1';
  else if (command === 'am') valid = rest.length === 7 && rest[0] === 'start' && rest[1] === '-a' && rest[2] === 'android.intent.action.VIEW' && rest[3] === '-d' && rest[5] === '-p' && PACKAGES.has(rest[6]) && navigationUrl(rest[4],rest[6],device);
  else if (command === 'getprop') valid = rest.length === 1 && ['ro.product.model','ro.product.device','ro.build.version.release','ro.build.version.sdk'].includes(rest[0]);
  if (!valid) unsupported();
  // ADB reparses shell arguments remotely. Generate one fully quoted command;
  // URL query separators remain literal and cannot become shell operators.
  return {args: ['shell', words.map(word => `'${word}'`).join(' ')], binary: false};
}

class DeviceGateway {
  constructor(store, {adbPath='adb', spawnProcess=spawn, beforeCommand=()=>{}, rootInputSerials=[], inputLog=null, pollMs=100, timeoutMs=15000, killGraceMs=1000, maxOutputBytes=16*1024*1024}={}) {
    if (typeof adbPath !== 'string' || !adbPath || typeof beforeCommand !== 'function' || pollMs < 1 || timeoutMs < 1 || killGraceMs < 1) throw problem('INVALID_GATEWAY_CONFIG',500);
    if(!Array.isArray(rootInputSerials)||rootInputSerials.some(s=>typeof s!=='string'||!/^[-\w.:]+$/.test(s)))throw problem('INVALID_GATEWAY_CONFIG',500);
    this.rootInputSerials=new Set(rootInputSerials);
    // Devices whose ordinary shell input was denied once go straight to root.
    this.rootFirst=new Set();this.inputLog=inputLog;
    this.store=store;this.adbPath=adbPath;this.spawnProcess=spawnProcess;this.beforeCommand=beforeCommand;
    this.pollMs=pollMs;this.timeoutMs=timeoutMs;this.killGraceMs=killGraceMs;this.maxOutputBytes=maxOutputBytes;
    this.id=randomUUID();this.tails=new Map();this.operations=new Map();this.active=new Map();this.cancelled=new Set();this.closing=false;
    store.db.exec(`CREATE TABLE IF NOT EXISTS device_commands (
      device_id TEXT PRIMARY KEY REFERENCES devices(id), command_id TEXT UNIQUE NOT NULL,
      token TEXT NOT NULL, generation INTEGER NOT NULL, gateway_id TEXT NOT NULL,
      gateway_pid INTEGER NOT NULL, pid INTEGER, state TEXT NOT NULL, started INTEGER NOT NULL
    )`);
    // Quarantine and commands are the durable recovery owner. A failure to
    // persist either is separately retained until this device is explicitly
    // recovered with stopped-input proof; an empty database cannot erase it.
    this.recoveryFaults=new Set();this.closedRecovery=false;
  }
  requiresRecovery() {
    return this.closedRecovery || this.active.size>0 || this.recoveryFaults.size>0 ||
      !!this.store.db.prepare('SELECT 1 FROM device_commands LIMIT 1').get() ||
      !!this.store.db.prepare("SELECT 1 FROM devices WHERE kind='android' AND quarantined=1 LIMIT 1").get();
  }
  // Local supervisor only, after independently proving input has stopped.
  recoverDevice(id,proof={}) {
    if([...this.active.values()].some(command=>!command.deviceId||command.deviceId===id))throw problem('WORKER_STOP_REQUIRED',409);
    this.store.recoverDevice(id,proof);
    this.recoveryFaults.delete(id);
  }
  assert(lease, {cleanup=false,readOnlyProbe=false}={}) {
    this.beforeCommand();
    const row=this.store.assertLease ? this.store.assertLease(lease) : this.store.fence(lease);
    const device=this.store.db.prepare('SELECT * FROM devices WHERE id=?').get(lease.device_id);
    if (!device || device.kind !== 'android' || !/^[\w.:-]+$/.test(device.serial || '')) throw problem('ANDROID_DEVICE_REQUIRED',409);
    if (device.quarantined && !cleanup && !readOnlyProbe) throw problem('DEVICE_QUARANTINED',409);
    if (readOnlyProbe && !cleanup && row.attempt_id) throw problem('WORKER_STOP_REQUIRED',409);
    if (row.attempt_id && !cleanup) {
      const work=this.store.db.prepare('SELECT u.state,r.state request_state FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.id=?').get(row.attempt_id);
      if (!work || work.state !== 'running' || work.request_state !== 'running') throw problem('WORKER_INPUT_NOT_ALLOWED',409);
    }
    return device;
  }
  status(deviceId) {
    return this.store.db.prepare('SELECT device_id,command_id,gateway_id,gateway_pid,pid,state,started FROM device_commands WHERE device_id=?').get(deviceId) || null;
  }
  // Internal runtime calls never originate from HTTP. Only the service's fixed
  // passive-observer setup/cleanup builds these commands; leases and DB command
  // ownership are identical to the public gateway.
  executeTrusted(lease, {args,serial}={}, {signal,cleanup=false,timeoutMs}={}) {
    if(timeoutMs!==undefined&&(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>180000))return Promise.reject(problem('INVALID_GATEWAY_TIMEOUT',400));
    if (!Array.isArray(args) || args.some(a=>typeof a!=='string'||/[\x00\r\n]/.test(a))) return Promise.reject(problem('ADB_COMMAND_UNSUPPORTED',400));
    // The end of the phone's log after a crash. It only reads, so one that is too slow is ended without a quarantine.
    const logTail=cleanup&&args.length===4&&args[0]==='logcat'&&args[1]==='-d'&&args[2]==='-t'&&/^\d{1,3}$/.test(args[3]);
    if(cleanup){
      const words=args.map(a=>a.startsWith("'")&&a.endsWith("'")?a.slice(1,-1):a);
      const safe=logTail||(args.length===1 && args[0]==='reconnect' && this.store.assertLease(lease).owner==='local:connection-repair')||
        (words[0]==='forward'&&words[1]==='--remove'&&/^tcp:\d+$/.test(words[2]||'')&&words.length===3)||
        (words[0]==='forward'&&words[1]==='--list'&&words.length===2)||
        (words[0]==='reverse'&&words[1]==='--remove'&&/^tcp:\d+$/.test(words[2]||'')&&words.length===3)||
        (words[0]==='shell'&&words[1]==='pidof'&&/^xhs-lab-frida-[\w.-]+$/.test(words[2]||'')&&words.length===3)||
        (words[0]==='shell'&&words[1]==='su'&&words[2]==='-c'&&/^(?:cat \/proc\/(\d+)\/stat 2>\/dev\/null \|\| test ! -d \/proc\/\1|kill (?:-KILL )?\d+)$/.test(words[3]||'')&&words.length===4);
      if(!safe)return Promise.reject(problem('RUNTIME_CLEANUP_UNSUPPORTED',400));
    }
    return this.enqueue(lease,{args,serial},{signal,cleanup,trusted:true,timeoutMs,readOnlyProbe:logTail});
  }
  // Strictly bounded read-only UI inspection for PostControlProbe: only allows
  // uiautomator dump/cat on /sdcard/handygadgets-ui.xml, works on quarantined
  // phones without allowing any mutating/input commands, and kills child cleanly
  // on abort/timeout WITHOUT quarantining the device.
  executeReadOnlyProbe(lease, {args,serial}={}, {signal,timeoutMs=5000}={}) {
    if(timeoutMs!==undefined&&(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>30000))return Promise.reject(problem('INVALID_GATEWAY_TIMEOUT',400));
    if (!Array.isArray(args) || args.some(a=>typeof a!=='string'||/[\x00\r\n]/.test(a))) return Promise.reject(problem('READ_ONLY_PROBE_UNSUPPORTED',400));
    const words=args.map(a=>a.startsWith("'")&&a.endsWith("'")?a.slice(1,-1):a);
    const allowed=(words.length===4&&words[0]==='shell'&&words[1]==='uiautomator'&&words[2]==='dump'&&words[3]==='/sdcard/handygadgets-ui.xml')
      ||(words.length===3&&words[0]==='shell'&&words[1]==='cat'&&words[2]==='/sdcard/handygadgets-ui.xml');
    if (!allowed) return Promise.reject(problem('READ_ONLY_PROBE_UNSUPPORTED',400));
    return this.enqueue(lease,{args,serial},{signal,cleanup:false,trusted:false,readOnlyProbe:true,timeoutMs});
  }
  execute(lease, command={}, options={}) { return this.enqueue(lease,command,options); }
  enqueue(lease, {args,serial}={}, {signal,cleanup=false,trusted=false,readOnlyProbe=false,timeoutMs}={}) {
    if (this.closing) return Promise.reject(problem('GATEWAY_CLOSED',503));
    let device, command;
    try { device=this.assert(lease,{cleanup,readOnlyProbe});if(serial!==undefined && serial!==device.serial)throw problem('DEVICE_IDENTITY_MISMATCH',409);command=trusted?{args:[...args],binary:false,timeoutMs}:{...validateCommand(args,device),...(readOnlyProbe&&timeoutMs?{timeoutMs}:{})};
      if(!trusted&&args[0]==='shell')command.input=describeInput(args.slice(1).map(shellToken));
      if(!trusted&&this.rootInputSerials.has(device.serial)&&args[0]==='shell'){
        const words=args.slice(1).map(shellToken),[input,action,...values]=words;
        if(input==='input'&&['tap','swipe','keyevent'].includes(action)&&values.length&&values.every(v=>/^\d+$/.test(v)))command.rootArgs=['shell','su','-c',`'input ${action} ${values.join(' ')}'`];
      } }
    catch(error) { return Promise.reject(error); }
    const key=keyOf(lease), previous=this.tails.get(device.id) || Promise.resolve();
    const operation=previous.catch(()=>{}).then(async()=>{
      const started=Date.now();
      const logged=result=>{if(command.input)this.inputLog?.(device.id,{...command.input,ms:Date.now()-started});return result;};
      if(command.rootArgs&&this.rootFirst.has(device.id))return logged(await this.run(lease,{args:command.rootArgs,binary:false},signal,{cleanup,readOnlyProbe}));
      try{return logged(await this.run(lease,command,signal,{cleanup,readOnlyProbe}));}
      catch(error){
        // Opt-in rooted devices may deny ordinary shell INJECT_EVENTS. Retry
        // only validated numeric input, under the unchanged lease and command
        // lifetime. No HTTP request can name a root command or enable fallback.
        if(error.code!=='INPUT_PERMISSION_REQUIRED'||!command.rootArgs)throw error;
        const result=await this.run(lease,{args:command.rootArgs,binary:false},signal,{cleanup});
        this.rootFirst.add(device.id);
        return logged(result);
      }
    });
    this.tails.set(device.id,operation);
    if (!this.operations.has(key)) this.operations.set(key,new Set());
    this.operations.get(key).add(operation);
    operation.finally(()=>{
      this.operations.get(key)?.delete(operation);if(!this.operations.get(key)?.size)this.operations.delete(key);
      if(this.tails.get(device.id)===operation)this.tails.delete(device.id);
    }).catch(()=>{});
    return operation;
  }
  async run(lease, command, signal, {cleanup=false,readOnlyProbe=false}={}) {
    const key=keyOf(lease);
    if(this.closing || (!cleanup && this.cancelled.has(key)) || signal?.aborted)throw problem('DEVICE_COMMAND_CANCELLED',409);
    const commandId=randomUUID();
    const device=this.store.tx(()=>{
      const device=this.assert(lease,{cleanup,readOnlyProbe});
      if(this.status(device.id))throw problem('DEVICE_COMMAND_BUSY',409);
      this.store.db.prepare("INSERT INTO device_commands(device_id,command_id,token,generation,gateway_id,gateway_pid,state,started) VALUES (?,?,?,?,?,?,'running',?)").run(device.id,commandId,lease.token,lease.generation,this.id,process.pid,this.store.now());
      return device;
    });
    let child, failure, killTimer, timer, monitor, closePromise, closed=false, stopping=false, outputBytes=0;
    const stdout=[],stderr=[];
    const quarantine=()=>this.store.quarantine(device.id,failure?.code||'DEVICE_COMMAND_CANCELLED');
    const abort=reason=>{
      if(!failure)failure=reason;
      if(child && !stopping && !closed){
        stopping=true;
        if(readOnlyProbe){
          // Read-only UI probe never mutates device state; kill cleanly without quarantining.
          this.store.db.prepare("UPDATE device_commands SET state='stopping' WHERE command_id=?").run(commandId);
          child.kill('SIGTERM');killTimer=setTimeout(()=>child.kill('SIGKILL'),this.killGraceMs);
        }else{
          this.recoveryFaults.add(device.id);
          if(!(device.quarantined && cleanup && command.args.length===1 && command.args[0]==='reconnect'))quarantine();
          this.store.db.prepare("UPDATE device_commands SET state='stopping' WHERE command_id=?").run(commandId);
          this.recoveryFaults.delete(device.id); // Both durable barriers landed.
          child.kill('SIGTERM');killTimer=setTimeout(()=>child.kill('SIGKILL'),this.killGraceMs);
        }
      }
    };
    const onAbort=()=>abort(problem('DEVICE_COMMAND_CANCELLED',409));
    this.active.set(commandId,{key,abort,deviceId:device.id});
    try {
      this.assert(lease,{cleanup,readOnlyProbe});
      // Only the configured executable and the database serial reach spawn.
      child=this.spawnProcess(this.adbPath,['-s',device.serial,...command.args],{stdio:['ignore','pipe','pipe'],windowsHide:true,env:{...process.env,ENABLE_TIKHUB_NETWORK:'0',ENABLE_LLM_NETWORK:'0'}});
      closePromise=new Promise(resolve=>{
        child.once('error',()=>{if(!failure)failure=problem('ADB_UNAVAILABLE',503);});
        child.once('close',code=>{closed=true;resolve(code);});
      });
      if(Number.isInteger(child.pid))this.store.db.prepare('UPDATE device_commands SET pid=? WHERE command_id=?').run(child.pid,commandId);
      const collect=(target,data)=>{outputBytes+=data.length;if(outputBytes>this.maxOutputBytes)abort(problem('ADB_OUTPUT_LIMIT',502));else target.push(Buffer.from(data));};
      child.stdout.on('data',data=>collect(stdout,data));child.stderr.on('data',data=>collect(stderr,data));
      signal?.addEventListener('abort',onAbort,{once:true});if(signal?.aborted)onAbort();
      timer=setTimeout(()=>abort(problem('ADB_COMMAND_TIMEOUT',504)),(command.timeoutMs||this.timeoutMs));
      monitor=setInterval(()=>{try{this.assert(lease,{cleanup,readOnlyProbe});}catch(error){abort(error);}},this.pollMs);
      const code=await closePromise;
      if(failure)throw failure;
      this.assert(lease,{cleanup,readOnlyProbe});
      if(code!==0){
        if(/SecurityException:[^\r\n]*requires INJECT_EVENTS permission/.test(Buffer.concat(stderr).toString('utf8')))throw problem('INPUT_PERMISSION_REQUIRED',409);
        if(command.args[0]==='install-multiple'){const installerCode=Buffer.concat([...stderr,...stdout]).toString('utf8').match(/\bINSTALL_FAILED_[A-Z_]+\b/);if(installerCode)throw problem(installerCode[0],502);}
        throw problem('ADB_COMMAND_FAILED',502);
      }
      const bytes=Buffer.concat(stdout);
      return command.binary ? {stdout:'',stdout_base64:bytes.toString('base64'),stderr:''} : {stdout:bytes.toString('utf8'),stderr:readOnlyProbe?Buffer.concat(stderr).toString('utf8').slice(0,512):''};
    } catch(error) {
      if(child && !closed && closePromise){abort(error);await closePromise;}
      throw error;
    } finally {
      clearTimeout(timer);clearTimeout(killTimer);clearInterval(monitor);signal?.removeEventListener('abort',onAbort);
      this.active.delete(commandId);
      // This point is reached only after child close (or spawn never succeeded).
      this.store.db.prepare('DELETE FROM device_commands WHERE command_id=? AND gateway_id=?').run(commandId,this.id);
    }
  }
  async retire(lease) {this.cancelled.add(keyOf(lease));await this.drain(lease);}
  async cancel(lease) {
    const key=keyOf(lease);this.cancelled.add(key);
    for(const active of this.active.values())if(active.key===key)active.abort(problem('DEVICE_COMMAND_CANCELLED',409));
    await this.drain(lease);
  }
  forgetReleased(lease) {
    if(this.store.db.prepare('SELECT 1 FROM leases WHERE token=? AND generation=?').get(lease.token,lease.generation))throw problem('LEASE_STILL_ACTIVE',409);
    this.cancelled.delete(keyOf(lease));
  }
  async drain(lease) { await Promise.allSettled([...(this.operations.get(keyOf(lease)) || [])]); }
  confirmStopped(deviceId,{commandId,stopped=false}={}) {
    if(!stopped || this.active.has(commandId))throw problem('WORKER_STOP_REQUIRED',409);
    return this.store.tx(()=>{
      const current=this.status(deviceId);
      if(!current || current.command_id!==commandId)throw problem('DEVICE_COMMAND_NOT_FOUND',404);
      // Confirming one orphan command stopped is not device recovery. Retain
      // that uncertainty until the trusted device recovery succeeds too.
      this.recoveryFaults.add(deviceId);
      this.store.db.prepare('DELETE FROM device_commands WHERE device_id=? AND command_id=?').run(deviceId,commandId);
      // Quarantine remains until the supervisor explicitly recovers the device.
    });
  }
  async close() {
    this.closing=true;
    for(const active of this.active.values())active.abort(problem('GATEWAY_CLOSED',503));
    await Promise.allSettled([...this.tails.values()]);
    // The owner closes SQLite after drain; retain an unsafe shutdown verdict.
    this.closedRecovery=this.requiresRecovery();
  }
}
module.exports={DeviceGateway,validateCommand};
