'use strict';
// The local model (Qwen since 12-04) runs the phones' recovery: when a phone
// stopped for a reason on our side, it decides what happens next and says why.
// This file is its hands and its limits. Code computes the facts, offers only
// the actions allowed at that moment, carries out the one it picked, and falls
// back to the old fixed rule (reconnect) when the model is down or answers out
// of bounds. It can return a phone or rest it first, and ask for a code change;
// it never sees a platform signal and cannot touch pacing, caps or brakes.
const {uiCode,APP_ENDED_CODES}=require('../../service/store');
const {APP_ENDS_PER_DAY,phoneDay}=require('../../service/connection_recovery');
const {GLOSSARY,PLATFORM_SIGNALS}=require('./facts');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR;
const REST_MIN=[30,60];
// Stops further apart than this are separate stops, even with no read between:
// a phone that sat idle for days did not "fail twice in a row" (replay 12-08).
const ROW_GAP=6*HOUR;
const ACTIONS={
 reconnect:'return the phone to work now',
 rest:`keep the phone off for ${REST_MIN[0]}-${REST_MIN[1]} minutes, then return it`,
 'phone.frida_recycle':'stop and clear this phone\'s own observer process first, then return the phone',
 person:'a fixed limit was reached, so a person is being asked; you only explain',
};
const parse=text=>{try{return JSON.parse(text);}catch{return null;}};
// "qwen3.8-flash-next-..." -> "Qwen 3.8": messages follow whatever hpc serves.
const modelName=served=>{const m=String(served||'').match(/^([a-z]+)[-_ ]?v?(\d+(?:\.\d+)?)?/i);return m?m[1][0].toUpperCase()+m[1].slice(1)+(m[2]?' '+m[2]:''):'the local model';};

// What is known about one stopped phone, from the queue database only. `seq` is
// the rowid of the attempt that stopped it, `now` the moment to decide.
function caseFacts(db,{device,seq,now,reconnectsToday=0,reconnectLimit}){
 const rows=db.prepare(`SELECT a.rowid seq,a.state,a.error,a.finished,json_extract(r.payload,'$.operation') op FROM attempts a
  JOIN units u ON u.id=a.unit_id JOIN requests r ON r.id=u.request_id
  WHERE a.device_id=? AND a.rowid<=? AND a.finished IS NOT NULL AND a.finished>? ORDER BY a.rowid`).all(device,seq,now-14*DAY)
  .map(r=>{const e=parse(r.error);return {...r,code:e?uiCode(e):null,scope:e?.scope||null};});
 const last=rows.at(-1),code=last.code,stopped=r=>r.state==='failed'&&r.scope!=='item';
 const ago=r=>Math.round((now-r.finished)/MIN),day=phoneDay(now);
 const same=rows.slice(0,-1).map((r,i)=>({r,next:rows[i+1]})).filter(x=>stopped(x.r)&&x.r.code===code);
 let inRow=0;
 for(let i=rows.length-1,later=last.finished;i>=0&&rows[i].state==='failed'&&later-rows[i].finished<=ROW_GAP;later=rows[i].finished,i--)if(stopped(rows[i]))inRow++;
 const prior=rows.slice(0,-1).filter(stopped).at(-1);
 return {
  failure:code,meaning:GLOSSARY[code]||null,during:last.op,stopped_min_ago:ago(last),
  stops_in_a_row:inRow,
  previous_stop:prior?{failure:prior.code,hours_before_this_one:Math.round((last.finished-prior.finished)/HOUR*10)/10,
   good_reads_between:rows.filter(r=>r.seq>prior.seq&&r.state==='succeeded').length}:null,
  stops_today:rows.filter(r=>stopped(r)&&r.finished>=day).map(r=>({failure:r.code,min_ago:ago(r)})),
  same_failure_before_14_days:{times:same.length,next_read_worked:same.filter(x=>x.next.state==='succeeded').length,
   next_read_failed_the_same_way:same.filter(x=>x.next.state==='failed'&&x.next.code===code).length},
  app_ended_today:rows.filter(r=>stopped(r)&&r.finished>=day&&APP_ENDED_CODES.has(r.code)).length,app_ended_limit:APP_ENDS_PER_DAY,
  returns_today:reconnectsToday,returns_limit:reconnectLimit??null,
  last_reads:rows.slice(-7,-1).map(r=>({min_ago:ago(r),op:r.op,result:r.state==='succeeded'?'ok':r.code})),
 };
}

// `memory` is text from tools/brain: earlier cases, how each action turned out, and blocked actions.
// It travels with the facts as data, never as part of the rules.
function prompt(facts,options,playbook='',memory=null){
 const system='You operate the phones of a multi-platform data crawler (XHS phones). One phone stopped because of something on our side (not a platform signal), and you decide what happens now. '+
  'The facts were computed by code and are correct; use only them and invent nothing.\n'+
  (memory?'episodic_memory lists earlier cases and whether each action held (healed, still_failing, regressed). Prefer an action that healed the same case; do not repeat one that did not hold. BLOCKED actions are not open to you.\n':'')+
  `Actions open to you now: ${options.map(o=>`"${o}" (${ACTIONS[o]})`).join('; ')}.\n`+
  (options.includes('rest')?'How to decide:\n'+
  '- reconnect: the normal answer. A stop whose previous stop was more than 2 hours earlier is a one-off.\n'+
  '- rest: the previous stop was less than 2 hours before this one and there were fewer than about 10 good reads between them, so returning it at once did not hold.\n':'')+
  (options.includes('phone.frida_recycle')?'- phone.frida_recycle: the same observer failure came back after a plain reconnect.\n':'')+
  'code_change: null when this failure came fewer than twice before (same_failure_before_14_days.times). When same_failure_before_14_days.times >= 2 on an internal failure (e.g. OBSERVER_DETACHED, OBSERVER_START_TIMEOUT, SEARCH_CONTROL_UNAVAILABLE, APP_MAIN_PROCESS_MISMATCH, PROFILE_RESTORE_UNCONFIRMED), you MUST provide one crisp sentence naming the failing adapter/observer step so fix-draft investigates it; null only if times < 2 or the facts truly do not identify any step.\n'+
  'Return only JSON: {"action":"one of the actions","why":"one plain English sentence for partners that cites a number from the facts","code_change":null or "one sentence"}'+ (playbook?'\n\n'+playbook:'');
 return {system,user:JSON.stringify(memory?{...facts,episodic_memory:memory}:facts)};
}
// null when the answer is unusable: the caller then follows the fixed rule.
const CHRONIC_INTERNAL_CODES=new Set(['OBSERVER_DETACHED','OBSERVER_START_TIMEOUT','SEARCH_CONTROL_UNAVAILABLE','APP_MAIN_PROCESS_MISMATCH','PROFILE_RESTORE_UNCONFIRMED','APP_WARNING_CANCEL_UNAVAILABLE','APP_WARNING_DISMISS_FAILED']);
function parseDecision(text,options,facts){
 const j=text?parse(String(text).match(/\{[\s\S]*\}/)?.[0]||''):null;
 if(!j||!options.includes(j.action)||typeof j.why!=='string'||!j.why.trim())return null;
 const times=facts?.same_failure_before_14_days?.times??0;
 const repeated=times>=2;
 let codeChange=repeated&&typeof j.code_change==='string'&&j.code_change.trim()?j.code_change.trim().slice(0,300):null;
 // Permanent guard: if an internal adapter failure repeats >=3x in 14d and the model still omits code_change, synthesize one.
 if(!codeChange&&times>=3&&facts?.failure&&CHRONIC_INTERNAL_CODES.has(facts.failure)&&!PLATFORM_SIGNALS.has(facts.failure)){
  codeChange=`${facts.failure} has recurred ${times} times in 14 days during ${facts.during||'adapter'} operations; inspect and harden the adapter recovery step.`;
 }
 return {action:j.action,why:j.why.trim().slice(0,300),code_change:codeChange};
}
module.exports={ACTIONS,REST_MIN,caseFacts,prompt,parseDecision,modelName};
