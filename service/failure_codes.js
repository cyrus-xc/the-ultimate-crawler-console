'use strict';
// What the failure of one attempt says: about the item, the phone, the App or our own observer.
// The store, the connection repair and the watcher read the same tables.

// Transient phone failures a guarded connection repair may return to service after an idle
// check: UI observation misses, and an App or observer that ended (the next unit relaunches the
// App). Login, verification and version faults are never here.
const REPAIRABLE_UI_CODES=new Set(['PHONE_FIRST_PAGE_UNOBSERVED','PHONE_PAGE_RESPONSE_UNOBSERVED','UI_BLOCKED_BY_OVERLAY',
  'APP_MAIN_PROCESS_MISMATCH','APP_NOT_READY','OBSERVER_DETACHED','OBSERVER_LINK_LOST','OBSERVER_START_TIMEOUT','OBSERVER_ATTACH_FAILED','QUICK_FILTER_RESET_UNAVAILABLE',
  'FILTER_RESET_UNAVAILABLE','SORT_CONTROL_UNAVAILABLE','SORT_OPTION_UNAVAILABLE',
  'APP_WARNING_CANCEL_UNAVAILABLE','APP_WARNING_DISMISS_FAILED',
  // The search entry or box not found (OPPO 12-06 06:21 sat out on UI_CONTROL_AMBIGUOUS).
  'UI_CONTROL_AMBIGUOUS','UI_CONTROL_NOT_FOUND','SEARCH_CONTROL_UNAVAILABLE','SEARCH_INPUT_UNAVAILABLE',
  // A command the gateway refused is the adapter's bug, not the phone's state; one that failed is
  // adb's link to the phone (a cable or hub that dropped out during a read).
  'ADB_COMMAND_UNSUPPORTED','ADB_COMMAND_FAILED',
  // The computer's clipboard helper port was taken for a moment (OPPO 12-10 05:32): a host-side
  // conflict, not the phone. The next unit binds it again and fails the same way if it is still taken.
  'CLIPBOARD_PORT_BUSY','PROFILE_RESTORE_UNCONFIRMED',
  // Its screen is locked. A person unlocks it, and the repair only finds that out (phone_idle.js).
  'PHONE_LOCKED']);
// The App ended under us. Three in one day rest the phone until 05:00 (connection_recovery.js).
const APP_ENDED_CODES=new Set(['APP_MAIN_PROCESS_MISMATCH','APP_NOT_READY','OBSERVER_DETACHED']);
// Nothing to do with the item being read: the repaired phone may try that item once more.
const NOT_THE_ITEM=new Set([...APP_ENDED_CODES,'PHONE_LOCKED','ADB_COMMAND_FAILED','OBSERVER_LINK_LOST','OBSERVER_START_TIMEOUT','OBSERVER_ATTACH_FAILED']);
// A search results page whose filter or sort controls are missing.
const SEARCH_FILTER_MISSES=new Set(['QUICK_FILTER_RESET_UNAVAILABLE','FILTER_RESET_UNAVAILABLE','SORT_CONTROL_UNAVAILABLE','SORT_OPTION_UNAVAILABLE']);
// Web failures that are no platform signal: a slow page (CRAWLER_TIMEOUT) and
// the web crawler's unclassified error (CRAWLER_ACCESS_UNAVAILABLE; captchas,
// restrictions, rate limits and logins have their own codes). One alone does
// not take the web out; two in a row do.
const WEB_LONE_FAILURES=new Set(['CRAWLER_TIMEOUT','CRAWLER_ACCESS_UNAVAILABLE','PROFILE_STATE_UNAVAILABLE','NOTE_STATE_UNAVAILABLE','SEARCH_STATE_UNAVAILABLE','DOUYIN_WORKER_PROTOCOL','DOUYIN_READ_FAILED']);
const WEB_LONE_EXCLUDE_CODES=new Set(['CRAWLER_ACCESS_UNAVAILABLE','PROFILE_STATE_UNAVAILABLE','NOTE_STATE_UNAVAILABLE']);

// Frida's own words for a session that ended because its connection did, not the App. A USB blip
// on a shared hub detaches every phone at once (both phones in the same second on 11-20, 11-26
// and 12-15), and three of those must not count as three App ends.
const LINK_LOST=new Set(['connection-terminated','device-lost']);
// The name a failure is handled under. The observer reports most of its own failures as
// CAPTURE_FAILED with the cause in the diagnostics; only the stage says whether the page had been
// touched. A capture-stage failure stays as it is, for a person.
function uiCode(error){
  const {code,diagnostics:d}=error||{};
  if(code==='OBSERVER_DETACHED')return LINK_LOST.has(d?.reason)?'OBSERVER_LINK_LOST':code;
  // The attached script did not report ready within the host's own 15 s.
  if(code==='CAPTURE_OBSERVER_TIMEOUT'&&d?.stage==='attachment')return 'OBSERVER_START_TIMEOUT';
  if(code!=='CAPTURE_FAILED')return code;
  // A Frida script or session that had been destroyed (Redmi 12-06 11:19).
  if(d?.exception_type==='InvalidOperationError')return 'OBSERVER_DETACHED';
  // Our observer process on this computer ended by itself.
  if(d?.exception_type==='ObserverExited')return 'OBSERVER_LINK_LOST';
  if(d?.stage!=='attachment')return code;
  return d.exception_type==='ObserverStartTimeout'?'OBSERVER_START_TIMEOUT':'OBSERVER_ATTACH_FAILED';
}
function repairableUiMiss(error,platform,kind){
  return REPAIRABLE_UI_CODES.has(uiCode(error)) && error.scope==='device' && platform==='xiaohongshu' && kind==='android';
}
function profilePageMiss(error,platform,operation,kind){
  return error?.code==='PHONE_FIRST_PAGE_UNOBSERVED' && error.scope==='device' &&
    platform==='xiaohongshu' && operation==='profile.posts' && kind==='android';
}
// What an item fails with when the phone's USB link goes away under it: the command, the phone, or the observer.
const USB_BLIP_CODES=new Set(['ADB_COMMAND_FAILED','DEVICE_UNAVAILABLE','OBSERVER_DETACHED']);
// Did this phone's USB link drop around `finishedMs`? The inventory looks every 5 s and mostly notes the drop
// after the failure, so the time counts both ways.
function isUsbTransportBlip(db,deviceId,finishedMs,windowMs=15000){
  if(!Number.isFinite(finishedMs))return false;
  // Newest first by device and seq (events_device_seq). Events come in the order of their time, so the walk ends
  // at the first one before the window instead of reading everything this phone ever did.
  const page=db.prepare("SELECT seq,type,created,json_extract(payload,'$.present') present FROM events WHERE json_extract(payload,'$.device_id')=? AND seq<? ORDER BY seq DESC LIMIT 500");
  for(let before=Number.MAX_SAFE_INTEGER;;){
    const rows=page.all(deviceId,before);
    for(const e of rows){
      if(e.created<finishedMs-windowMs)return false;
      if(e.type==='device.presence'&&e.present===0&&e.created<=finishedMs+windowMs)return true;
    }
    if(rows.length<500)return false;
    before=rows.at(-1).seq;
  }
}
// How often the App ended under one phone's work since `since`. Also asked by the watcher, over
// its own read-only connection. An observer that went with the USB link says nothing about the App.
function appEnds(db,id,since){
  return db.prepare("SELECT error,finished FROM attempts WHERE device_id=? AND state='failed' AND finished>=?").all(id,since)
    .filter(a=>{
      const code=a.error&&uiCode(JSON.parse(a.error));
      return APP_ENDED_CODES.has(code)&&!(USB_BLIP_CODES.has(code)&&isUsbTransportBlip(db,id,a.finished));
    }).length;
}
module.exports={REPAIRABLE_UI_CODES,APP_ENDED_CODES,NOT_THE_ITEM,SEARCH_FILTER_MISSES,WEB_LONE_FAILURES,WEB_LONE_EXCLUDE_CODES,USB_BLIP_CODES,
  uiCode,repairableUiMiss,profilePageMiss,isUsbTransportBlip,appEnds};
