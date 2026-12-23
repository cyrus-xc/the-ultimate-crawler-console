'use strict';
// Moves waiting follows off a phone that is out. The watcher names the phone and who may take over
// (runtime/brain/reroute.json, tools/brain/playbook_fleet.js); this side checks again and proposes
// each follow anew, so approval, follower minimum and daily targets all still apply.
// Messages and posts never move: the creator followed one account and hears from that one.
const fs=require('node:fs'),path=require('node:path');
const DAY=86400000,CHECK_MS=60000,PER_DIRECTIVE=10;
const BAD_TARGET=['TARGET_ACCOUNT_RESTRICTED','XHS_ACCESS_RESTRICTED'];
const checked=new WeakMap();

function readSources(file){
 try{const {sources}=JSON.parse(fs.readFileSync(file,'utf8'));return sources&&typeof sources==='object'?sources:{};}catch{return {};}
}
function stillOut(activity,id,now){
 const d=activity.store.devices().find(x=>x.id===id);
 if(!d)return false;
 return !!d.quarantined||Object.keys(d.faults||{}).length>0||activity.pacer.state(id,now).state==='brake';
}
function moveOne(activity,row,targets,from,now){
 const {store}=activity;
 for(const to of targets){
  try{
   return store.tx(()=>{
    store.db.prepare("UPDATE activities SET state='expired',done_at=?,result=? WHERE id=?").run(now,JSON.stringify({code:'REROUTED',to}),row.id);
    const next=activity.propose('follow',to,row.payload,{note:`rerouted from ${from}`});
    // An older follow of this creator elsewhere is no new one: leave everything as it was.
    // The new one is created a moment after `now`; asked for the very same millisecond, no follow ever moved (12-22, 12-23).
    if(next.device_id!==to||next.created<now)throw Object.assign(Error('REROUTE_NOT_NEW'),{code:'REROUTE_NOT_NEW'});
    return next.id;
   });
  }catch{/* this device may not take it: try the next one */}
 }
 return null;
}
function applyReroutes(activity,now=activity.now()){
 const {store}=activity,file=store.db.name;
 if(!file||file===':memory:'||now-(checked.get(activity)??-Infinity)<CHECK_MS)return [];
 checked.set(activity,now);
 const out=[];
 for(const [from,e] of Object.entries(readSources(path.join(path.dirname(file),'brain','reroute.json')))){
  if(!(e?.expires_at>now)||!Array.isArray(e.to)||!e.to.length||activity.running.has(from)||!stillOut(activity,from,now))continue;
  // Once per directive.
  if(store.db.prepare("SELECT 1 FROM events WHERE type='activity.reroute_applied' AND json_extract(payload,'$.device_id')=? AND json_extract(payload,'$.since')=?").get(from,e.since))continue;
  const targets=e.to.filter(id=>id!==from&&!stillOut(activity,id,now)&&activity.pacer.state(id,now).state!=='standby');
  if(!targets.length)continue;
  const restricted=new Set(store.db.prepare(`SELECT DISTINCT lower(json_extract(payload,'$.user_id')) uid FROM activities WHERE kind IN ('follow','dm') AND state='failed' AND done_at>?
   AND json_extract(result,'$.code') IN (SELECT value FROM json_each(?))`).all(now-7*DAY,JSON.stringify(BAD_TARGET)).map(r=>r.uid));
  const rows=store.db.prepare("SELECT id,payload FROM activities WHERE device_id=? AND kind='follow' AND state IN ('approved','proposed') ORDER BY id LIMIT ?").all(from,PER_DIRECTIVE).map(r=>({id:r.id,payload:JSON.parse(r.payload)}));
  const moved=[];let parked=0;
  for(const row of rows){
   const uid=String(row.payload.user_id||'');
   // An approved message waits for this same account's follow: moving the follow would strand it.
   const waitsForDm=store.db.prepare("SELECT 1 FROM activities WHERE kind='dm' AND device_id=? AND state IN ('approved','proposed') AND json_extract(payload,'$.user_id')=?").get(from,uid);
   const id=restricted.has(uid.toLowerCase())||waitsForDm?null:moveOne(activity,row,targets,from,now);
   if(id)moved.push(id);else parked++;
  }
  store.event(null,'activity.reroute_applied',{device_id:from,since:e.since,moved,parked});
  out.push({from,moved,parked});
 }
 return out;
}
module.exports={applyReroutes};
