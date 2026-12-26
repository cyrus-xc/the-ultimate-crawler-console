'use strict';
// Watcher part: the pacing rules and recent load of one device, for the facts of an incident.
const fs=require('node:fs'),path=require('node:path');
const {loadProfile}=require('../../service/pacer');
const {detectProxyCollisions,loadPhoneProxies}=require('./phone_proxy');
const {MIN,HOUR,DETECTION}=require('./common');

// One refusal writes several events (the dialog, the failed read, the failed session) within moments: one signal.
const signals=times=>times.filter((t,i)=>!i||t-times[i-1]>2*MIN).length;
// Phones that leave through the same exit as this one, by the proxy settings.
function sharedExit(device){
 const audit=detectProxyCollisions(loadPhoneProxies()),mine=list=>list.filter(c=>c.devices.includes(device));
 const ip=mine(audit.hard_collisions),asn=mine(audit.asn_collisions);
 return {ip_collision:ip.length>0,asn_collision:asn.length>0,peers:[...new Set([...ip,...asn].flatMap(c=>c.devices))].filter(id=>id!==device)};
}

const methods={
 // Spacing rule and day cap of the device, for the facts.
 pacingContext(device,seq,at=this.now()){
  let profile=null;try{profile=loadProfile(process.env.CRAWLER_PACING_PROFILE||'human_v1');}catch{}
  const kind=device.startsWith('web:')?'web':'android',p=profile?.[kind]||{};
  const prob=p.probation?.[device]&&at<Date.parse(p.probation[device].until)?p.probation[device]:null;
  const searchGapMin=prob?.op_caps?.['search.posts']?.gap_min?.[0]??p.devices?.[device]?.op_caps?.['search.posts']?.gap_min?.[0]??p.op_caps?.['search.posts']?.gap_min?.[0]??null;
  const baseCap=prob?.daily_cap??p.devices?.[device]?.daily_cap??p.daily_cap??null;
  const hours=Number(profile?.post_brake_cap?.hours)||24,factor=Number(profile?.post_brake_cap?.factor)||0.65;
  let inRec=false;
  if(this.has('device_pacing')){
   const pr=this.db.prepare('SELECT * FROM device_pacing WHERE device_id=?').get(device);
   const hard=Math.max(pr?.last_hard_brake_at||0,pr?.last_brake_at||0);
   const ref=pr?.brake_class==='B'?hard:Math.max(hard,pr?.brake_until||0);
   if(hard>0&&at-ref<hours*HOUR)inRec=true;
  }
  const dailyCap=(inRec&&baseCap?Math.max(1,Math.round(baseCap*factor)):null)??baseCap;
  const ctx={searchGapMin,dailyCap,countToday:seq.pacing?.count_today??null};
  try{
   const since48=at-48*3600000,since7d=at-7*86400000,since3d=at-3*86400000;
   const discTrust=[],trust48=[];let bypass48=0;
   if(this.has('events')){
    const evs=this.db.prepare("SELECT type,created,payload FROM events WHERE created BETWEEN ? AND ? AND type IN ('discovery.failed','device.incident','lease.acquired') ORDER BY created").all(since48,at+60000);
    for(const r of evs){
     let pl={};try{pl=JSON.parse(r.payload||'{}');}catch{}
     if(pl.device_id!==device)continue;
     if(r.type==='discovery.failed'&&DETECTION.has(pl.code)){discTrust.push(r.created);trust48.push(r.created);}
     else if(r.type==='device.incident'&&pl.kind==='platform_signal'&&DETECTION.has(pl.code))trust48.push(r.created);
     else if(r.type==='lease.acquired'&&String(pl.owner||'').startsWith('discovery:')&&this.guard?.asleep(device,r.created))bypass48++;
    }
   }
   ctx.discoveryTrustSignals48h=signals(discTrust);ctx.trustSignals48h=signals(trust48);ctx.discoveryBypass48h=bypass48;
   ctx.proxyCollision=sharedExit(device);
   if(this.has('activities')){
    const aRow=this.db.prepare("SELECT count(*) n FROM activities WHERE device_id=? AND state='done' AND kind IN ('follow','dm','post') AND done_at>=?").get(device,since7d);
    ctx.socialActivities7d=Number(aRow?.n??0);
   }
   const rRows=this.db.prepare("SELECT json_extract(r.payload,'$.operation') op, count(*) n FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.device_id=? AND a.state='succeeded' AND a.started>=? GROUP BY 1").all(device,since3d);
   const tot=rRows.reduce((acc,x)=>acc+Number(x.n||0),0);
   const prof=rRows.filter(x=>x.op==='profile.posts').reduce((acc,x)=>acc+Number(x.n||0),0);
   ctx.profilePostsShare3d=tot>=5?Math.round((prof/tot)*100)/100:null;
   const since6h=at-6*3600000,since2h=at-2*3600000,since12h=at-12*3600000;
   ctx.profilePosts6h=Number(this.db.prepare("SELECT count(*) n FROM attempts a JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id WHERE a.device_id=? AND a.started BETWEEN ? AND ? AND json_extract(r.payload,'$.operation')='profile.posts'").get(device,since6h,at)?.n??0);
   try{ctx.openLinks6h=this.inputs(device,since6h,at).filter(e=>e.kind==='open_link').length;}catch{ctx.openLinks6h=0;}
   if(this.has('activities')){
    ctx.dmSent2h=Number(this.db.prepare("SELECT count(*) n FROM activities WHERE device_id=? AND kind='dm' AND state='done' AND done_at BETWEEN ? AND ?").get(device,since2h,at)?.n??0);
   }
   let fi=0;
   try{
    for(const line of fs.readFileSync(path.join(this.dir,'guard.jsonl'),'utf8').split('\n').filter(Boolean).slice(-120)){
     const g=JSON.parse(line);
     if(g.device===device&&g.at>=since12h&&g.at<=at&&Array.isArray(g.hits)&&g.hits.some(h=>h.code==='FAST_INPUT'))fi++;
    }
   }catch{}
   ctx.fastInput12h=fi;
  }catch{}
  return ctx;
 },
};
module.exports={methods};
