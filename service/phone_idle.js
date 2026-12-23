'use strict';
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const execute=promisify(execFile);
const {problem}=require('./contract');
const {isLocked}=require('../adapters/xhs-phone/screen');

const OBSERVER=/^(?:xhs-lab-frida|frida-server)/;
const INPUT=/^input$|^com\.android\.commands\.input\b|uiautomator/;
const bare=word=>String(word??'').replace(/^['"]+|['"]+$/g,'');
// What a process runs: its own name or, for a launcher, the program it was started for. Words
// further along are only quoted. Magisk's log helper repeats the text of each root command for
// 0.5-0.8 s after it ended, so our own `pgrep -l ^xhs-lab-frida-` made the repair right after it
// refuse the phone as busy, without a word why (Redmi 12-23 11:46 and 11:56 KST).
function programs(words){
 const [first='',...rest]=words.map(bare),name=first.slice(first.lastIndexOf('/')+1);
 // app_process [flags] <start directory> <class> [arguments]
 if(/^app_process(?:32|64)?$/.test(name))return [rest.find(w=>w&&!/^[-/]/.test(w))||name];
 if(name==='sh'||name==='su'){
  const at=words.slice(1).findIndex(w=>bare(w)==='-c');
  // Every command of a script counts: another input may follow the one running now.
  if(at>=0)return words.slice(at+2).join(' ').split(/[;&|(){}\n]+/).map(s=>s.trim()).filter(Boolean).flatMap(s=>programs(s.split(/\s+/)));
  const from=rest.findIndex(w=>w&&!w.startsWith('-')&&!(name==='su'&&/^(?:\d+|root|shell|system)$/.test(w)));
  return from<0?[name]:programs(rest.slice(from));
 }
 if(/^(?:cmd|exec|nohup|toybox|busybox)$/.test(name)||/^\w+=/.test(first))return rest.length?programs(rest):[name];
 return [name];
}
// `ps -A -o NAME,ARGS`, where ARGS repeats the name as its first word on a real phone.
function running(line){
 const [name,...args]=line.trim().split(/\s+/),self=name.slice(name.lastIndexOf('/')+1);
 return programs(args.length&&args[0].slice(args[0].lastIndexOf('/')+1)===self?args:[name,...args]);
}

// A local supervisor, not an HTTP command: only read explicitly selected phones.
// `unlocked`: the phone is about to work again, and behind its lock screen the next read would fail as well.
async function verifyPhoneIdle(serial,{adbPath='adb',run=execute,unlocked=false}={}){
 const options={timeout:5000,maxBuffer:1024*1024,windowsHide:true};
 const read=async args=>String((await run(adbPath,['-s',serial,...args],options)).stdout);
 if((await read(['get-state'])).trim()!=='device')throw problem('PHONE_NOT_ONLINE',409);
 if(unlocked&&isLocked(await read(['shell','dumpsys','activity','activities'])))throw problem('PHONE_LOCKED',409);
 const processes=await read(['shell','su','-c',"'ps -A -o NAME,ARGS'"]);
 if(!/^\s*NAME[ \t]+ARGS[ \t]*\r?\n[ \t]*\S+[ \t]+\S+/m.test(processes))throw problem('PHONE_PROCESS_LIST_UNAVAILABLE',409);
 const found=processes.split(/\r?\n/).filter(line=>line.trim()).flatMap(running);
 if(found.some(name=>INPUT.test(name)))throw problem('PHONE_INPUT_ACTIVE',409);
 if(found.some(name=>OBSERVER.test(name)))throw problem('PHONE_OBSERVER_ACTIVE',409);
 const forwards=await read(['forward','--list']);
 if(forwards.split(/\r?\n/).some(line=>line.trim().split(/\s+/)[0]===serial))throw problem('PHONE_FORWARD_ACTIVE',409);
}
// Boolean form for callers that only need the proof, never the reason.
async function phoneStopped(serial,options){try{await verifyPhoneIdle(serial,options);return true;}catch{return false;}}
module.exports={verifyPhoneIdle,phoneStopped,running};
