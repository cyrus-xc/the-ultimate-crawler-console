'use strict';
// Read-only daily-summary facts about work that is waiting: devices inside an
// active platform brake, and approved activities (follow/DM/post) that cannot
// run or have waited over a day. Counts only; no payloads or account names.
// Also which XHS phones can work at all: with every one of them in a brake, each part looked fine on its own.
const {heldUntil}=require('../../service/charge_hold');
const {devicePlatforms,settledAway}=require('../../service/fleet_roles');
const {outReason,XHS}=require('../brain/playbook_fleet');
const {stamp}=require('./common');
const HOUR=3600000,STALE_AFTER=24*HOUR,XHS_FLEET='fleet:'+XHS;
const has=(db,table)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);

function brakedDevices(db,now,nameOf=id=>id){
 if(!has(db,'device_pacing'))return [];
 const last=has(db,'events')?db.prepare("SELECT payload FROM events WHERE type='device.pacing_brake' AND json_extract(payload,'$.device_id')=? ORDER BY seq DESC LIMIT 1"):null;
 return db.prepare('SELECT device_id,brake_until,reason FROM device_pacing WHERE brake_until>? ORDER BY brake_until').all(now).map(r=>{
  let event=null;try{event=JSON.parse(last?.get(r.device_id)?.payload||'null');}catch{}
  return {device_id:r.device_id,name:nameOf(r.device_id),reason:r.reason||null,brake_until:new Date(r.brake_until).toISOString(),
   // Only the event of this very brake says whether it was a repeat.
   repeat:event&&event.until===r.brake_until?!!event.repeat:null,hours_remaining:Math.round((r.brake_until-now)/HOUR*10)/10};
 });
}

// The phones that read XHS, each with why it cannot work now, or null. One whose plug only blinks is still there.
function xhsPhones(db,now){
 const ctx={db,now:()=>now},gone=d=>d.health==='ready'?null:d.health!=='disconnected'?'UNAVAILABLE':settledAway(db,d,now)?'DISCONNECTED':null;
 return db.prepare("SELECT * FROM devices WHERE kind='android' ORDER BY id").all().filter(d=>devicePlatforms(d).includes(XHS)).map(d=>({id:d.id,out:outReason(ctx,d)||gone(d)}));
}
// One line for each phone that is out, for people.
function outLines(db,now,nameOf=id=>id){
 const braked=new Map(brakedDevices(db,now).map(b=>[b.device_id,b]));
 return xhsPhones(db,now).filter(p=>p.out).map(({id,out})=>{
  const b=braked.get(id);
  return `- ${nameOf(id)}: ${b?`rests until ${stamp(Date.parse(b.brake_until))} (UTC+8) after ${b.reason||'a platform signal'}${b.repeat?', the second one in a row':''} [PACING_BRAKED]`:`${out.toLowerCase().replaceAll('_',' ')} [${out}]`}`;
 });
}

// blockedBy: Map of device id -> why the device cannot run activities now.
function stalledActivities(db,now,blockedBy=new Map()){
 const out={total:0,by_device:{}};
 if(!has(db,'activities'))return out;
 for(const a of db.prepare("SELECT device_id,kind,coalesce(decided,created) since FROM activities WHERE state='approved' ORDER BY id").all()){
  const blocked=blockedBy.get(a.device_id)||null;
  if(!blocked&&now-a.since<=STALE_AFTER)continue;
  const d=out.by_device[a.device_id]??={total:0,blocked_by:blocked,by_kind:{},oldest_wait_hours:0};
  out.total++;d.total++;d.by_kind[a.kind]=(d.by_kind[a.kind]||0)+1;
  d.oldest_wait_hours=Math.max(d.oldest_wait_hours,Math.round((now-a.since)/HOUR));
 }
 return out;
}

function brakeReport(db,now,{devices=[],faulted=new Set(),nameOf}={}){
 const braked=brakedDevices(db,now,nameOf),blocked=new Map();
 for(const d of devices)if(d.quarantined)blocked.set(d.id,'quarantined');else if(faulted.has(d.id))blocked.set(d.id,'fault');else if(d.health!=='ready')blocked.set(d.id,heldUntil(db,d.id,now)?'charge_hold':'unavailable');
 // A brake ends by itself. What needs a person is named first.
 for(const b of braked)if(!blocked.has(b.device_id))blocked.set(b.device_id,'brake');
 return {braked_devices:braked,stalled_approved_activities:stalledActivities(db,now,blocked)};
}
module.exports={brakedDevices,stalledActivities,brakeReport,xhsPhones,outLines,XHS_FLEET};
