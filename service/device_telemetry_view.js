'use strict';
// Read side of tools/watcher/device_telemetry.js: the collector writes the file, /v1/devices shows it.
const fs=require('node:fs');
const STALE_MS=15*60000; // three missed 5-minute passes
// Telemetry by serial; {} when the file is missing or unreadable, so /v1/devices never fails on it.
function readTelemetry(file,{now=Date.now()}={}){
 let devices;
 try{devices=JSON.parse(fs.readFileSync(file,'utf8')).devices;}catch{return {};}
 if(!devices||typeof devices!=='object')return {};
 return Object.fromEntries(Object.entries(devices).filter(([,entry])=>entry&&typeof entry==='object').map(([serial,entry])=>{
  const at=Date.parse(entry.collected_at),age=Number.isFinite(at)?Math.max(0,now-at):null;
  return [serial,{...entry,age_s:age===null?null:Math.round(age/1000),stale:age===null||age>STALE_MS}];
 }));
}
module.exports={readTelemetry,STALE_MS};
