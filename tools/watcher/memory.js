'use strict';
// Watcher part: writes each recovery action to the episodic memory (tools/brain/episodes.js),
// checks 2 and 15 minutes later whether it held, and takes a tool that failed twice in 24 h off
// the list. If the memory cannot be opened the watcher keeps its older limits (FIX_PER_DAY).
const {uiCode}=require('../../service/store');
const {openEpisodes}=require('../brain/episodes');
const {devicePlatform}=require('./behavior_planner');
const {MIN,HOUR,DAY,DETECTION,nameOf}=require('./common');

const FIRST_CHECK=2*MIN,LAST_CHECK=15*MIN;
const surfaceOf=id=>String(id).split(':')[0];
const complain=error=>process.stderr.write(`[watcher-memory] ${error?.code||error?.message||error}\n`);

// What became of one action. `reads` are the finished reads of the device since then, oldest
// first, without item failures: {ok, code}. Another stop after good reads is not this fix failing.
function assess({episode,device,reads,anchor,now}){
 const good=reads.filter(r=>r.ok).length,failAt=reads.findIndex(r=>!r.ok&&r.code===episode.error_code);
 if(failAt>=0){
  const before=reads.slice(0,failAt).filter(r=>r.ok).length;
  return {status:before||JSON.parse(episode.verify_detail_json).first_check==='ok'?'regressed':'still_failing',detail:{good_reads:before,reason:'same_failure_again'}};
 }
 // An overlay is in DETECTION for its screen text only: it is ours to fix, not a platform signal.
 const signal=reads.find(r=>!r.ok&&DETECTION.has(r.code)&&r.code!=='UI_BLOCKED_BY_OVERLAY');
 if(signal)return {status:'escalated',detail:{good_reads:good,reason:'platform_signal',code:signal.code}};
 if(!device||device.health==='disconnected')return {status:'escalated',detail:{good_reads:good,reason:'disconnected'}};
 if(device.quarantined||device.health!=='ready'){
  if(good)return {status:'healed',detail:{good_reads:good,later_failure:reads.findLast(r=>!r.ok)?.code||null}};
  return {status:'still_failing',detail:{good_reads:0,reason:device.quarantined?'quarantined':device.health}};
 }
 if(now<anchor+LAST_CHECK)return {defer:anchor+LAST_CHECK,detail:{first_check:'ok'}};
 return {status:'healed',detail:{good_reads:good}};
}

const methods={
 brain(){
  if(this._brain===undefined)try{this._brain=openEpisodes({runtime:this.runtime,now:this.now});}catch(error){complain(error);this._brain=null;}
  return this._brain;
 },
 // Once an hour, what the memory holds goes into its own file.
 checkpointMemory(now){if(now-(this._checkpointAt??-Infinity)>=HOUR){this._checkpointAt=now;this.withBrain(b=>b.checkpoint());}},
 withBrain(fn,fallback=null){const brain=this.brain();if(!brain)return fallback;try{return fn(brain);}catch(error){complain(error);return fallback;}},
 // Red line in code: a tool with an open breaker is never offered and never carried out.
 allowedTools(device,code,tools,now=this.now()){return this.withBrain(b=>tools.filter(t=>!b.isOpen(device,code,t,now)),tools);},
 recall(device,code,now,{ui_sig='',vision=null}=this.faultContextOf(device,code,now)||{}){
  return this.withBrain(b=>b.retrieveRelevantEpisodes({device_id:device,error_code:code,ui_sig,vision_class:vision?.screen_class||null,limit:5,now}).text,'')||null;
 },
 episodeBase(device,code,now){
  const c=this.faultContextOf(device,code,now);
  return {ts_ms:now,surface:surfaceOf(device),device_id:device,platform:devicePlatform(device),error_code:code,op_kind:c?.op||null,
   ui_sig:c?.ui_sig||'',vision_class:c?.vision?.screen_class||null,vision_subject:c?.vision?.subject||null};
 },
 // ok=false means the tool itself reported failure: a strike now, with nothing left to verify.
 rememberAction({device,code,tool,seq=null,op=null,args={},why=null,by='rule',ok=true,result=null,restMin=0},now){
  this.withBrain(b=>{
   const base=this.episodeBase(device,code,now),anchor=now+restMin*MIN;
   const id=b.recordEpisode({...base,op_kind:op||base.op_kind,evidence:{seq,anchor},hypothesis:why,tool_name:tool,tool_args:args,decided_by:by,verify_due_ms:anchor+FIRST_CHECK});
   if(!ok)this.noteTrip(b.finalizeVerification(id,'still_failing',{good_reads:0,reason:'tool_failed',result},{now}));
  });
 },
 rememberEscalation({device,code,op=null,why=null,by='rule'},now){
  this.withBrain(b=>{const base=this.episodeBase(device,code,now);b.recordEpisode({...base,op_kind:op||base.op_kind,hypothesis:why,tool_name:'person',decided_by:by,verify_status:'escalated'});});
 },
 noteTrip(r){
  if(!r?.tripped)return;
  const [tool,code,...device]=r.breaker_key.split(':').reverse(),id=device.reverse().join(':');
  this.journal(`Circuit breaker opened · ${id}`,`- ${tool} failed ${r.fail_count} times in 24 h after ${code} on ${nameOf(id)}\n- ${tool} is blocked for this failure for 24 h`);
 },
 verifyEpisodes(now){
  this.withBrain(b=>{
   for(const episode of b.listDueVerifications(now)){
    const evidence=JSON.parse(episode.evidence_json);
    if(evidence.playbook)continue;   // judged by its own check (tools/brain/playbooks.js)
    const device=this.db.prepare('SELECT health,quarantined FROM devices WHERE id=?').get(episode.device_id);
    const reads=this.db.prepare("SELECT state,error FROM attempts WHERE device_id=? AND finished>? AND rowid>? AND NOT (state='failed' AND coalesce(json_extract(error,'$.scope'),'')='item') ORDER BY rowid")
     .all(episode.device_id,episode.ts_ms,evidence.seq||0).map(r=>{let e=null;try{e=JSON.parse(r.error);}catch{}return {ok:r.state==='succeeded',code:e?uiCode(e):null};});
    const verdict=assess({episode,device,reads,anchor:evidence.anchor||episode.ts_ms,now});
    if(verdict.defer)b.deferVerification(episode.id,verdict.defer,verdict.detail);
    else this.noteTrip(b.finalizeVerification(episode.id,verdict.status,verdict.detail,{now}));
   }
  });
 },
 healScorecard(now){return {window_hours:24,...(this.withBrain(b=>b.scorecard(now-DAY,now))||{unavailable:true,healed_count:0,breaker_trips:0,escalations:0})};},
};
module.exports={methods,assess};
