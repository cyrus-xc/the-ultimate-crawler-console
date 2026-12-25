'use strict';
// Watcher part: the diagnostic eye. Every phone fault gets one look at the screen by the local
// vision model, and one line in vision-triage.jsonl even when the look was skipped or failed.
// It only looks (adb exec-out screencap): what it sees goes into facts and memory, and it can
// never clear a brake or return a phone. A popup it recognises is closed by one tap on a known
// "later" or "close", after the red-line check of the screen (red_lines.js assertTap).
const path=require('node:path');
const {AndroidAdb}=require('../../android/android_adb');
const {uiSig}=require('../brain/episodes');
const {isTestProcess}=require('../brain/live_guard');
const {assertTap}=require('../brain/red_lines');
const {screenOff}=require('../brain/playbook_phone');
const {triagePhoneError,dismissPhonePopupWithVision,inspectPhoneFaultVision,appendTriageLog,TRIAGE_CODES}=require('./vision_triage');
const {MIN,HOUR}=require('./common');

const VISION_PER_HOUR=8,VISION_PER_CYCLE=3,MISS_LOOKS_PER_HOUR=4,SAME_FAULT_MS=20*MIN,STALE_MS=30*MIN,NEAR_MS=2*MIN,CONTEXT_MS=6*HOUR;
// Not worth a look: a person's stop, a request that was wrong before it reached a screen, and a lock screen.
const NOT_A_FAULT=new Set(['STOP_REQUESTED','INVALID_USER_ID','XHS_NOTICE','PHONE_LOCKED']);

const methods={
 visionLog(){return path.join(this.dir,'vision-triage.jsonl');},
 // Kept in state.json, so a restart between the failure and the look loses nothing.
 queueVisionFault({at,device,code,op=null,labels=null,source}){
  if(!code||!String(device).startsWith('android:')||NOT_A_FAULT.has(code))return;
  const queue=(this.state.visionQueue??=[]),same=queue.find(q=>q.device===device&&q.code===code&&Math.abs(q.at-at)<NEAR_MS);
  if(same){same.op||=op;same.labels||=labels;return;}
  queue.push({at,device,code,op,labels,source});
 },
 async inspectFaults(now){
  const queue=this.state.visionQueue||[];this.state.visionQueue=[];
  const inspect=this.visionInspect||(isTestProcess()?null:inspectPhoneFaultVision);
  const s=(this.state.vision??={calls:[],last:{}});
  s.calls=s.calls.filter(t=>t>now-HOUR);
  for(const [k,t] of Object.entries(s.last))if(t<=now-SAME_FAULT_MS)delete s.last[k];
  let looks=0;
  for(const f of queue){
   const serial=this.db.prepare('SELECT serial FROM devices WHERE id=?').get(f.device)?.serial||null,key=f.device+'|'+f.code;
   const meta={device_id:f.device,serial,code:f.code,op:f.op,source:f.source,lag_s:Math.max(0,Math.round((now-f.at)/1000))};
   // Dark since the failure, by a telemetry newer than it: the picture would be black.
   const t=this.phoneTelemetry(serial),dark=!!t&&Date.parse(t.collected_at)>=f.at&&screenOff({telemetry:()=>t},serial);
   const skip=now-f.at>STALE_MS?'stale':s.last[key]?'repeat_capped':dark?'asleep':looks>=VISION_PER_CYCLE||s.calls.length>=VISION_PER_HOUR?'rate_capped':null;
   let seen=null;
   if(inspect){
    if(skip)appendTriageLog(this.visionLog(),{at:now,surface:'android',mode:'diagnose_only',...meta,status:'skipped_'+skip});
    else{
     looks++;s.calls.push(now);s.last[key]=now;
     seen=await inspect({...meta,llm:this.llmSource(),logFile:this.visionLog(),now}).catch(error=>{
      appendTriageLog(this.visionLog(),{at:now,surface:'android',mode:'diagnose_only',...meta,status:'error',error:String(error?.message||error).slice(0,160)});return null;});
    }
   }
   const vision=seen?.status==='ok'?{screen_class:seen.screen_class,subject:seen.subject,visible_error:seen.visible_error,confidence:seen.confidence,lag_s:meta.lag_s}:null;
   // A repeat within minutes is not looked at again: the earlier look still describes it.
   const contexts=(this.state.faultContext??={}),before=contexts[f.device];
   contexts[f.device]={at:f.at,code:f.code,op:f.op,ui_sig:uiSig(f.labels),vision:vision||(skip==='repeat_capped'&&before?.code===f.code?before.vision:null)};
  }
 },
 // What is known about the last fault of this device, when it is still about the same code.
 faultContextOf(device,code,now){
  const c=this.state.faultContext?.[device];
  return c&&c.code===code&&now-c.at<=CONTEXT_MS?c:null;
 },
 async triageIncidentVision(device,code,now){
  if(!TRIAGE_CODES.has(code)||!device?.serial)return null;
  if(this.visionTriage)return this.visionTriage(device,code,now);
  if(isTestProcess())return null;
  const src=this.llmSource();if(!src)return null;
  return triagePhoneError({serial:device.serial,code,source:src,logFile:this.visionLog(),now}).catch(()=>null);
 },
 async dismissVisionPopup(device,code,triage,now){
  if(!device?.serial||!triage||triage.class!=='harmless_popup')return null;
  if(this.visionDismiss)return this.visionDismiss(device,code,triage,now);
  if(this.healer){
   // The playbook also refuses when the screen cannot be read, and keeps its own episode.
   const r=await this.playbook('device.dismiss_harmless_popup',{device_id:device.id,label_or_box:triage.dismiss_label||triage.dismiss_box},{code,by:'vision',why:triage.reason});
   return {action:'playbook',dismissed:r.ok,...(r.code==='RED_LINE_AUTH_SCREEN'?{guard_blocked:'auth_or_risk_node'}:{})};
  }
  if(isTestProcess())return null;
  try{
   const adb=new AndroidAdb(device.serial);
   assertTap(await adb.ui(),triage.dismiss_label||triage.dismiss_box);
   const res=await dismissPhonePopupWithVision({adb,serial:device.serial,code,triage,logFile:this.visionLog(),now});
   if(res?.dismissed)this.journal(`Vision dismissed a popup · ${device.id}`,`- After ${code}\n- Qwen Vision: harmless_popup (${triage.reason||'-'})\n- Action: ${res.action} (${res.tapped_label||JSON.stringify(res.tapped_point)}) -> the screen changed`);
   return res;
  }catch{return null;}
 },
 // A control that was not found, on a phone that stays in service: a popup ("Free upgrade / Later") may be in
 // front of it, and every item after this one meets it again. One look, and the tap if it is one; the phone
 // does not have to fail for it. A phone at work is left alone: the playbook cannot get hold of it then.
 async triageControlMiss(device,code,now){
  if(!device?.serial||device.quarantined||device.health==='disconnected')return null;
  let faults={};try{faults=typeof device.faults==='string'?JSON.parse(device.faults||'{}'):device.faults||{};}catch{}
  if(Object.keys(faults).length)return null;   // a login or restriction waits for a person
  const seen=TRIAGE_CODES.has(code)?code:'CONTROL_MISS',s=(this.state.controlMiss??={calls:[],last:{}});
  // Its own small share of the model, so that these looks take none from the faults.
  s.calls=s.calls.filter(t=>t>now-HOUR);
  if(now-(s.last[device.id]??-Infinity)<SAME_FAULT_MS||s.calls.length>=MISS_LOOKS_PER_HOUR)return null;
  s.last[device.id]=now;s.calls.push(now);
  const triage=await this.triageIncidentVision(device,seen,now);
  if(!triage)return null;
  return {triage,dismissal:await this.dismissVisionPopup(device,seen,triage,now)};
 },
 // `misses`: the control each phone last missed since the previous round, {device id: code}.
 async lookAtMisses(misses,now){
  for(const [id,code] of Object.entries(misses)){
   const device=this.db.prepare('SELECT * FROM devices WHERE id=?').get(id);
   if(device?.health==='ready')await this.triageControlMiss(device,code,now);
  }
 },
};
module.exports={methods,VISION_PER_HOUR,VISION_PER_CYCLE};
