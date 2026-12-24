'use strict';
// Watcher part: the phones' batteries, from the 5-minute telemetry (device_telemetry.js).
//   careForBattery  has the charge playbook look at a phone that is hot or outside 50-70%
//   batteryAlerts   tells a person what stays wrong all the same, once a day at most for each cause
// The alerts look at the battery and never at the switch: the OPPO's was off for 95 minutes on 12-23 and
// its battery was still at 100% and 4306 mV, because the phone went on running on USB power.
// One reading over a limit is no alert either: it has to last.
const path=require('node:path');
const {LIMITS}=require('./device_telemetry');
const {readTelemetry}=require('../../service/device_telemetry_view');
const {holdMissing}=require('../../service/usb_power');
const {BATTERY_RULES,chargeWanted}=require('../brain/playbook_phone');
const {isFlapping}=require('../brain/phone_power_fsm');
const {isQuietHours}=require('./feishu_policy');
const {MIN,HOUR,DAY,nameOf}=require('./common');

const LOOK_EVERY_MS=20*MIN,TELL_AGAIN_MS=DAY,STEP_PCT=2,TWO_READINGS=4*MIN;
const span=ms=>{const m=Math.round(ms/MIN),h=Math.floor(m/60);return h?`${h} h${m%60?` ${m%60} min`:''}`:`${m} min`;};
// By the telemetry's own warning. `after`: how long it lasts before a person hears of it. `over`: what ends
// it, a little past the limit, so that a value that hovers there stays one case. `better`: the level moves
// the right way, so the wait starts again. `say`: what is wrong, what was done, what to do.
const RULES={
 BATTERY_CRITICAL_HEAT:{after:TWO_READINGS,over:b=>b.temp_c<=LIMITS.critical_c-2,
  say:(b,{lasted,resting})=>[`At or above ${LIMITS.critical_c} C for ${lasted}`,
   `${resting?'the phone rests':'the phone does not rest'}, and ${b.powered?'it still takes USB power':'charging is off'}`,
   'make sure nothing covers it. If it does not cool down, unplug it and switch it off']},
 BATTERY_HEALTH:{after:TWO_READINGS,
  say:(b,{lasted})=>[`The phone reports its battery as "${b.health}" for ${lasted}`,'nothing, this cannot be fixed from here','take the phone out of service and look at the battery']},
 BATTERY_HIGH_VOLTAGE:{after:HOUR,held:26*HOUR,over:b=>b.voltage_mv<=LIMITS.high_mv-50,better:(b,was)=>b.level_pct<=was-STEP_PCT,
  say:(b,{lasted,held})=>[`Full, at or above ${LIMITS.high_mv} mV for ${lasted}`,
   (!b.powered?'charging is off inside the phone, but it runs on USB power and stays full':b.stays_awake?'the charge switch inside the phone could not stop it from charging':'nothing, because without charging its screen goes dark and locks')+(held?'. Its USB port is set to go off at night, and that did not lower it':''),
   `unplug it until it shows about ${BATTERY_RULES.stop_pct}%, plug it in again and unlock its screen, and look for a swollen back. A battery kept this full ages fast`]},
 BATTERY_LOW:{after:TWO_READINGS,over:b=>b.level_pct>=LIMITS.low_pct+5,
  say:(b,{lasted})=>[`At or below ${LIMITS.low_pct}% for ${lasted} although it is on USB`,
   b.powered?'charging is on, but the phone uses more than the port gives':noSupply(b)?'charging is allowed, but no power arrives: its cable or plug is loose':'charging is off inside the phone and could not be switched on','charge it with its own charger, then use a stronger USB port']},
 BATTERY_NOT_CHARGING:{after:2*HOUR,better:(b,was)=>b.level_pct>=was+STEP_PCT,
  say:(b,{lasted})=>[`Not charging for ${lasted} although it is on USB`,
   `nothing, charging is allowed${b.input_max_ma?`: the port gives ${b.input_max_ma} mA at most and the phone uses all of it`:''}`,'move it to a USB port that gives more power, or charge it with its own charger']},
};
const ruleOf=code=>RULES[code.startsWith('BATTERY_HEALTH_')?'BATTERY_HEALTH':code];
// Android sees no power although our own switch is on: a cable, a plug or a charger, and nothing to switch.
const noSupply=b=>b.powered===false&&b.charge_switch_suspended===false;

const methods={
 // This phone's last reading, or null when it is old, incomplete or not from the phone itself.
 batteryReading(d,now){
  const t=readTelemetry(path.join(this.dir,'device-telemetry.json'),{now})[d.serial],b=t?.battery;
  return t&&!t.stale&&Number.isFinite(b?.level_pct)&&Number.isFinite(b.temp_c)?{b:{...b,stays_awake:t.stays_awake===true},warnings:t.warnings||[],at:Date.parse(t.collected_at)}:null;
 },
 // The telemetry only says when to look; the playbook reads the phone itself. "Not powered" is not "switched
 // off": taken for it, the Redmi with its loose charger was looked at every 20 minutes for nothing.
 async careForBattery(d,now,last){
  const seen=this.batteryReading(d,now);if(!seen)return;
  const {b}=seen,{level_pct:level,temp_c:temp,stays_awake}=b,pause=this.guard?.state.pauses[d.id],ours=pause?.codes.includes('THERMAL');
  const R=BATTERY_RULES,hot=temp>=R.pause_c,cooled=ours&&temp<=R.resume_c,urgent=hot&&!(ours&&pause.until-now>15*MIN);
  // No charge switch mends a cable. Only the rest we gave it for its heat may end now.
  if(noSupply(b)&&!hot){if(cooled)await this.guard.liftOwn(d.id,'THERMAL',now);return;}
  // A switch the telemetry could not read may be off, so a phone without power is worth the look then.
  const suspended=b.charge_switch_suspended===true||(b.charge_switch_suspended==null&&b.powered===false);
  const vbus_sag=seen.warnings.includes('USB_VBUS_SAG')||noSupply(b),flapping=isFlapping(this.healer?.ctx.powerState?.(d.id));
  const due=hot||cooled||!!chargeWanted({level,temp_c:temp,suspended,stays_awake,flapping,vbus_sag});
  if(!due||(!urgent&&now-(last[d.id]??-Infinity)<LOOK_EVERY_MS))return;
  last[d.id]=now;
  await this.playbook('phone.thermal_charge_guard',{serial:d.serial},{code:hot?'BATTERY_HOT':'BATTERY_CHARGE_RANGE'});
 },
 // The cases of one phone that have lasted long enough. A reading counts by its own time, so the same one
 // seen twice is not longer.
 batteryCases(d,seen,now){
  const {b,warnings,at}=seen,s=((this.state.battery??={})[d.id]??={open:{},told:{}});
  for(const code of warnings)if(ruleOf(code))s.open[code]??={since:at,level:b.level_pct};
  const due=[];
  for(const [code,c] of Object.entries(s.open)){
   const rule=ruleOf(code),on=warnings.includes(code);
   if(!rule||(!on&&(!rule.over||rule.over(b)))){delete s.open[code];continue;}
   if(rule.better?.(b,c.level))Object.assign(c,{since:at,level:b.level_pct});
   const held=!!rule.held&&b.stays_awake&&!holdMissing(this.env(),d.serial,this.healer?.ctx.findUhubctl);
   // One message for one empty battery: the healer has told of it when it parked the phone (self_heal.js).
   if(code==='BATTERY_LOW'&&this.state.powerAlerted?.[d.id])continue;
   if(on&&at-c.since>=(held?rule.held:rule.after)&&!(now-s.told[code]<TELL_AGAIN_MS))due.push({d,b,code,c,s,held,lasted:span(at-c.since)});
  }
  return due;
 },
 // One message for all phones. Overnight it is held once (feishu_policy.js), and sent after the quiet
 // hours if it is still true.
 async batteryAlerts(now){
  const phones=this.db.prepare("SELECT id,serial FROM devices WHERE kind='android' ORDER BY id").all(),quiet=isQuietHours(now,this.env());
  for(const id of Object.keys(this.state.battery||{}))if(!phones.some(d=>d.id===id))delete this.state.battery[id];
  const due=phones.flatMap(d=>{const seen=this.batteryReading(d,now);return seen?this.batteryCases(d,seen,now):[];}).filter(({c})=>!(quiet&&c.held));
  if(!due.length)return;
  const lines=due.map(({d,b,code,lasted,held})=>{
   const resting=!!this.guard?.state.pauses[d.id]?.codes.includes('THERMAL'),[wrong,done,todo]=ruleOf(code).say(b,{lasted,held,resting});
   return `- ${nameOf(d.id)}: ${b.level_pct}%, ${b.voltage_mv??'?'} mV, ${b.temp_c} C. ${wrong}. [${code}]\n  Done so far: ${done}.\n  Please: ${todo}.`;
  });
  const text=`Crawler watcher alert (person needed): phone battery\n${lines.join('\n')}`;
  this.lastFeishuResult=null;
  if(!await this.feishu(text,{tier:'action',all:true,key:'battery:'+due.map(({d,code})=>d.id+':'+code).join(','),source:'crawler-watcher'}))return;
  const heldBack=!!this.lastFeishuResult?.held;
  if(!heldBack)this.journal('Battery alert',text);
  for(const {d,b,code,c,s} of due){
   if(!c.held)this.rememberEscalation({device:d.id,code,why:`${b.level_pct}%, ${b.voltage_mv} mV, ${b.temp_c} C`},now);
   if(heldBack)c.held=true;
   else{s.told[code]=now;delete c.held;}
  }
 },
};
module.exports={methods,RULES};
