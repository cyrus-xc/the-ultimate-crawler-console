'use strict';
// Can the phone be used at all? Both answers are in `dumpsys activity activities`.
// A dark screen takes no taps and shows no App, so it is woken once. That opens no lock: a phone with a PIN
// then shows its lock screen, and only a person gets further (OPPO 12-23: charging was off since 17:56 KST,
// Android saw no cable, the screen went dark at 19:02 and the 20:32 read failed as APP_NOT_READY).
const ASLEEP=/^\s*isSleeping=true\b/m,LOCKED=/(?:^|\s)m?KeyguardShowing=true\b/m;
const WAKEUP='224',LIGHT_UP_MS=1000;
const isLocked=activity=>LOCKED.test(activity);
async function wakeScreen(adb){
 const read=()=>adb.shell('dumpsys','activity','activities');
 let activity=await read();
 if(ASLEEP.test(activity)){await adb.shell('input','keyevent',WAKEUP);await adb.wait(LIGHT_UP_MS);activity=await read();}
 if(isLocked(activity))throw Object.assign(Error('PHONE_LOCKED'),{code:'PHONE_LOCKED',scope:'device'});
}
module.exports={wakeScreen,isLocked};
