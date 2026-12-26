'use strict';
const {setTimeout: sleep}=require('node:timers/promises');
const {problem}=require('./contract');
const {ACCOUNT_CODES}=require('./auth_risk');

const MIN=60000, HOUR=60*MIN, DAY=24*HOUR, OFFSET=8*HOUR;
const localDay=now=>Math.floor((now+OFFSET)/DAY)*DAY-OFFSET;
const OWNER='local:phone-warmup';
const {OWNER:ACTIVITY_OWNER}=require('./web_activity');
// An account held for a person to check (restriction screen) is released only
// by an operator resume, never by starting warm-up.
const heldFaults=new Set(['XHS_ACCOUNT_RESTRICTED']);
const readyStates=new Set(['queued','running','paused']);
// A post page it could not place (12-03 Redmi, 12-04 OPPO each lost the day's
// browsing to one) and a screen unreadable while a video plays are screen misses too.
const transientUi=new Set(['WARMUP_HOME_UNCONFIRMED','WARMUP_FEED_CARDS_UNAVAILABLE','WARMUP_VIEWPORT_UNAVAILABLE','APP_NOT_READY',
 'WARMUP_POST_UNCONFIRMED','UI_DUMP_UNAVAILABLE']),UI_RETRIES=3;
const warmupFault=code=>problem(code,409);

class PhoneWarmup {
 constructor(store,gateway,{browse,putDown=null,browseEnabled=true,random=Math.random,wait=sleep,now=store.now,activeNow=()=>performance.now(),onError=()=>{},pacer=null,likesPerDay=8,sessions=false,activityDue=null}={}){
  Object.assign(this,{store,gateway,browse,putDown,browseEnabled,random,wait,now,activeNow,onError,pacer,likesPerDay,sessions,activityDue});
  this.likes=new Map();this.uiMisses=new Map();this.down=new Set();
  this.active=new Map();this.handoff=new Map();this.closing=false;
  store.db.exec(`CREATE TABLE IF NOT EXISTS phone_warmup (
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    day INTEGER NOT NULL, starts_at INTEGER NOT NULL, stops_at INTEGER NOT NULL,
    target_ms INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL, error TEXT, manual INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(device_id,day)
  )`);
  if(!store.db.pragma('table_info(phone_warmup)').some(column=>column.name==='manual')){
   store.db.exec('ALTER TABLE phone_warmup ADD COLUMN manual INTEGER NOT NULL DEFAULT 0');
  }
  if(!store.db.pragma('table_info(phone_warmup)').some(column=>column.name==='windows')){
   store.db.exec('ALTER TABLE phone_warmup ADD COLUMN windows TEXT');
  }
  store.db.prepare("UPDATE phone_warmup SET state='paused' WHERE state='running'").run();
 }
 eligible(device){return device?.kind==='android'&&device.capabilities.some(c=>c.platform==='xiaohongshu');}
 available(device,row){return device.health==='ready'&&!device.quarantined&&!heldFaults.has(device.faults.xiaohongshu)&&(row?.manual||!device.faults.xiaohongshu);}
 plan(deviceId,day){
  if(this.store.db.prepare("SELECT 1 FROM phone_warmup WHERE device_id=? AND day=?").get(deviceId,day))return;
  // The pacer's usage blocks decide when the phone is used; browsing fills
  // the blocks that have no collection work, all day long.
  if(this.pacer?.usage?.(deviceId,day+12*HOUR)){
   this.store.db.prepare(`INSERT OR IGNORE INTO phone_warmup(device_id,day,starts_at,stops_at,target_ms,state)
     VALUES(?,?,?,?,?,'scheduled')`).run(deviceId,day,day,day+DAY,10*HOUR);
   return;
  }
  if(!this.sessions){
   this.store.db.prepare(`INSERT OR IGNORE INTO phone_warmup(device_id,day,starts_at,stops_at,target_ms,state)
     VALUES(?,?,?,?,?,'scheduled')`).run(deviceId,day,day+13*HOUR+Math.floor(this.random()*7*HOUR),
      day+DAY+Math.floor(this.random()*HOUR),3*HOUR+Math.floor(this.random()*HOUR));
   return;
  }
  // Several 20-40 min sessions between ~10:00 and ~23:00 with 25-90 min gaps,
  // 2.5-3.5 h in total, instead of one multi-hour run into the night.
  const starts=day+10*HOUR+Math.floor(this.random()*HOUR),stops=day+23*HOUR-Math.floor(this.random()*30*MIN);
  const target=Math.floor(2.5*HOUR+this.random()*HOUR),windows=[];
  for(let at=starts,total=0;total<target&&at<stops;){
   const length=Math.floor((20+this.random()*20)*MIN),end=Math.min(stops,at+length);
   windows.push([at,end]);total+=end-at;at=end+Math.floor((25+this.random()*65)*MIN);
  }
  this.store.db.prepare(`INSERT OR IGNORE INTO phone_warmup(device_id,day,starts_at,stops_at,target_ms,state,windows)
    VALUES(?,?,?,?,?,'scheduled',?)`).run(deviceId,day,starts,stops,target,JSON.stringify(windows));
 }
 // Manual runs and rows without windows browse continuously; otherwise only
 // inside a planned session or while the pacer has this phone on a break.
 inSession(id,row,now){
  const modes=this.store.modes;
  // Nearly empty: browsing would use up what is kept for campaign work. The phone is put down.
  if(this.pacer?.batteryState?.(id,now))return false;
  if(modes?.nurturing(id))return !this.pacer?.sleepWindow(id,now);
  if(this.pacer?.usage?.(id,now))return !this.pacer.sleepWindow(id,now)&&this.pacer.inUse(id,now);
  if(this.pacer?.sleepWindow?.(id,now))return false;
  if(row?.manual||!row?.windows)return true;
  if(this.pacer?.inBreak(id,now))return true;
  return JSON.parse(row.windows).some(([from,to])=>now>=from&&now<to);
 }
 likeOk(id,day){
  const key=id+':'+day,used=this.likes.get(key)||0;
  if(used>=this.likesPerDay)return false;
  this.likes.set(key,used+1);return true;
 }
 latest(deviceId){
  const now=this.now();
  return this.store.db.prepare(`SELECT starts_at,stops_at,target_ms,elapsed_ms,state,error,day,manual,windows FROM phone_warmup
    WHERE device_id=? ORDER BY CASE WHEN state IN ('queued','running','paused') AND stops_at>? THEN 0
      WHEN day=? THEN 1 ELSE 2 END, day DESC LIMIT 1`).get(deviceId,now,localDay(now))||null;
 }
 view(device){return this.eligible(device)?{enabled:this.browseEnabled,...this.latest(device.id)}:null;}
 change(id,enable){
  const device=this.store.devices().find(d=>d.id===id);
  if(!this.eligible(device))throw problem('WARMUP_PHONE_REQUIRED',404);
  if(enable&&heldFaults.has(device.faults.xiaohongshu))throw warmupFault('WARMUP_ACCOUNT_HELD');
  if(enable&&this.active.get(id)?.controller.signal.aborted)throw warmupFault('WARMUP_STOPPING');
  const now=this.now(), day=localDay(now);
  this.store.tx(()=>{
   this.plan(id,day);
   const row=this.latest(id);
   if(enable&&readyStates.has(row.state)&&now<row.stops_at){
    this.store.db.prepare('UPDATE phone_warmup SET manual=1 WHERE device_id=? AND day=?').run(id,row.day);
   }else if(enable){
    this.store.db.prepare(`UPDATE phone_warmup SET state='queued',starts_at=?,target_ms=?,elapsed_ms=0,error=NULL,manual=1
      WHERE device_id=? AND day=?`).run(now,3*HOUR+Math.floor(this.random()*HOUR),id,day);
   }
   if(!enable)this.store.db.prepare(`UPDATE phone_warmup SET state='stopped',error=NULL
      WHERE device_id=? AND day=?`).run(id,row.day);
  });
  if(!enable)this.active.get(id)?.controller.abort(warmupFault('WARMUP_STOPPED'));
  return this.view(device);
 }
 waiting(device){
  // Approved phone work (web_activity phoneWants) goes before browsing.
  if(this.activityDue?.(device.id))return true;
  // A pacing break leaves queued work waiting on purpose; browse meanwhile.
  if(this.pacer?.inBreak(device.id)||this.store.modes?.nurturing(device.id))return false;
  return this.store.db.prepare(`SELECT r.payload FROM requests r
    WHERE r.state IN ('queued','running','waiting_resources')
      AND EXISTS (SELECT 1 FROM units u WHERE u.request_id=r.id AND u.state='queued')`).all().some(row=>{
    const payload=JSON.parse(row.payload);
    return this.store.compatible(device,payload)&&this.store.healthy(device,payload);
  });
 }
 async yieldDevice(id){
  if(!this.active.has(id))return;
  this.handoff.set(id,this.now()+1000);
  const task=this.active.get(id);
  task.controller.abort(warmupFault('WARMUP_PREEMPTED'));
  await task.done;
 }
 tick(){
  if(this.closing)return;
  const now=this.now(),day=localDay(now);
  for(const device of this.store.devices().filter(d=>this.eligible(d))){
   const id=device.id;
   if(this.browseEnabled)this.plan(id,day);
   this.store.db.prepare(`UPDATE phone_warmup SET state='expired'
    WHERE device_id=? AND stops_at<=? AND state IN ('scheduled','queued','running','paused')`).run(id,now);
   if(this.browseEnabled){
    this.store.db.prepare(`UPDATE phone_warmup SET state=?
      WHERE device_id=? AND day=? AND state='scheduled' AND starts_at<=?`)
     .run(now<day+(this.sessions?23:20)*HOUR?'queued':'expired',id,day,now);
   }
   const modes=this.store.modes;
   if(this.browseEnabled&&modes?.nurturing(id))this.store.db.prepare(`UPDATE phone_warmup SET state='queued'
     WHERE device_id=? AND day=? AND state='scheduled'`).run(id,day);
   const task=this.active.get(id),row=this.latest(id);
   if(task){
    if(task.putDown)continue;
    const reason=!this.browseEnabled?'WARMUP_STOPPED':
     modes&&!modes.warms(id)?'WARMUP_PREEMPTED':
     !row||task.day!==row.day||!readyStates.has(row.state)?'WARMUP_STOPPED':
     !this.available(device,row)?'WARMUP_PHONE_UNAVAILABLE':
     this.waiting(device)?'WARMUP_PREEMPTED':
     !this.inSession(id,row,now)?'WARMUP_PREEMPTED':null;
    if(reason)task.controller.abort(warmupFault(reason));
    else try{task.guard();}catch(error){task.controller.abort(error);}
    continue;
   }
   if((this.handoff.get(id)||0)<=now)this.handoff.delete(id);
   if(modes&&!modes.warms(id))continue;
   // Outside its usage blocks (and asleep) the phone is put down once: XHS
   // leaves the screen. 12-06: both phones played a video note on a loop all
   // night. The screen stays on: turned off, the OPPO would lock behind its PIN.
   // Kept active even when CRAWLER_PHONE_WARMUP=0 disables idle feed browsing.
   // A follow, DM or post, a discovery session or a person picked it up meanwhile: down again after them.
   if(device.owner===ACTIVITY_OWNER||/^(?:discovery|external):/.test(device.owner||''))this.down.delete(id);
   if(this.putDown&&this.pacer&&(this.pacer.usage?.(id,now)||this.pacer.sleepWindow?.(id,now)||this.pacer.batteryState?.(id,now))&&!this.inSession(id,row,now)){
    if(!this.down.has(id)&&!device.owner&&!this.handoff.has(id)&&this.available(device,row))this.lay(device);
    continue;
   }
   this.down.delete(id);
   if(!this.browseEnabled)continue;
   if(!row||!readyStates.has(row.state)||device.owner||this.handoff.has(id)||!this.available(device,row)||this.waiting(device)||!this.inSession(id,row,now))continue;
   this.run(device,row);
  }
 }
 run(device,row){
  const id=device.id;
  let lease;
  try{lease=this.store.externalLease(id,OWNER);}catch{return;}
  const controller=new AbortController(), {signal}=controller;
  const update=this.store.db.prepare(`UPDATE phone_warmup SET state=?,error=? WHERE device_id=? AND day=? AND state IN ('queued','running','paused')`);
  update.run('running',null,id,row.day);
  let activeAt=this.activeNow(), wallAt=this.now();
  const save=this.store.db.prepare(`UPDATE phone_warmup SET elapsed_ms=min(target_ms,elapsed_ms+?)
    WHERE device_id=? AND day=? AND state IN ('running','stopped','expired')`);
  const sampleTime=()=>({active:this.activeNow(),wall:this.now()});
  const checkpoint=({active,wall}=sampleTime())=>{
   const elapsed=Math.max(0,Math.floor(Math.min(active-activeAt,row.stops_at-wallAt,row.target_ms-row.elapsed_ms)));
   if(!elapsed)return;
   save.run(elapsed,id,row.day);
   row.elapsed_ms+=elapsed;
   activeAt=active;wallAt=wall;
  };
  let abortedAt;
  signal.addEventListener('abort',()=>{abortedAt=sampleTime();},{once:true});
  const guard=()=>{
   if(signal.aborted)throw signal.reason;
   checkpoint();
   if(row.elapsed_ms>=row.target_ms)throw warmupFault('WARMUP_COMPLETED');
   if(this.now()>=row.stops_at)throw warmupFault('WARMUP_EXPIRED');
   this.store.assertLease(lease,{owner:OWNER,externalOnly:true});
  };
  const dwell=async ms=>{
   guard();
   await this.wait(ms,undefined,{signal});
   guard();
  };
  const heartbeat=setInterval(()=>{try{guard();this.store.heartbeat(lease);}catch(e){controller.abort(e);}},Math.max(10,Math.floor(this.store.leaseMs/3)));
  heartbeat.unref();
  const task={day:row.day,controller,guard};
  this.active.set(id,task);
  task.done=(async()=>{
   try{
    await this.browse({device,lease,guard,signal,dwell,random:this.random,likeOk:()=>this.likeOk(id,row.day)});
    throw warmupFault('WARMUP_BROWSE_ENDED');
   }catch(error){
    checkpoint(abortedAt);
    const code=(signal.aborted?signal.reason:error)?.code;
    // A screen the browser could not place (an animation, a sheet) is retried
    // a few minutes later, up to UI_RETRIES a day, instead of ending the day.
    const missKey=id+':'+row.day,misses=this.uiMisses.get(missKey)||0;
    const retry=transientUi.has(code)&&!signal.aborted&&misses<UI_RETRIES;
    if(retry){this.uiMisses.set(missKey,misses+1);this.handoff.set(id,this.now()+Math.round((3+3*this.random())*MIN));}
    const state=code==='WARMUP_COMPLETED'?'completed':code==='WARMUP_EXPIRED'?'expired':
     retry||['WARMUP_PREEMPTED','WARMUP_PHONE_UNAVAILABLE'].includes(code)?'paused':
     code==='WARMUP_STOPPED'?'stopped':'failed';
    update.run(state,state==='failed'&&/^[A-Z_0-9]+$/.test(code||'')?code:state==='failed'?'WARMUP_FAILED':null,id,row.day);
    if(ACCOUNT_CODES.has(code)){
     try{
      this.store.assertLease(lease,{owner:OWNER,externalOnly:true});
      const faults=this.store.devices().find(d=>d.id===id).faults;
      this.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({...faults,xiaohongshu:code}),id);
      this.store.event(null,'device.login_required',{device_id:id,platform:'xiaohongshu',code});
     }catch(error){this.onError(error);}
    }
   }finally{
    clearInterval(heartbeat);
    try{
     await this.gateway.retire(lease);
     this.store.releaseExternal(lease);
     this.gateway.forgetReleased(lease);
    }catch{this.store.quarantine(id,'WARMUP_CLEANUP_FAILED');}
    finally{this.active.delete(id);}
   }
  })().catch(error=>this.onError(error));
 }
 lay(device){
  const id=device.id;
  let lease;
  try{lease=this.store.externalLease(id,OWNER);}catch{return;}
  this.down.add(id);
  const controller=new AbortController(),{signal}=controller;
  const guard=()=>{if(signal.aborted)throw signal.reason;this.store.assertLease(lease,{owner:OWNER,externalOnly:true});};
  const task={putDown:true,controller,guard};
  this.active.set(id,task);
  task.done=(async()=>{
   try{
    await this.putDown({device,lease,guard,signal});
    this.store.event(null,'device.put_down',{device_id:id});
   }catch(error){
    // Still in the hand: tried again, in five minutes when the key itself failed.
    this.down.delete(id);
    if(!signal.aborted){this.handoff.set(id,this.now()+5*MIN);this.onError(error);}
   }
   finally{
    try{
     await this.gateway.retire(lease);
     this.store.releaseExternal(lease);
     this.gateway.forgetReleased(lease);
    }catch{this.store.quarantine(id,'WARMUP_CLEANUP_FAILED');}
    finally{this.active.delete(id);}
   }
  })().catch(error=>this.onError(error));
 }
 start(){
  if(this.timer)return this;
  const poll=()=>{try{this.tick();}catch(error){this.onError(error);}};
  // Without browsing the only thing left to do is to put a phone down.
  this.timer=setInterval(poll,this.browseEnabled?500:2000);
  this.timer.unref();
  poll();
  return this;
 }
 async close(){
  this.closing=true;
  clearInterval(this.timer);
  await Promise.allSettled([...this.active.keys()].map(id=>this.yieldDevice(id)));
 }
}
module.exports={PhoneWarmup,OWNER,localDay};
