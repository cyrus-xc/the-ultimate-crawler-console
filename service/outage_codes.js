'use strict';
// The codes that say a device of this pool, or the account on it, is out: it has to log in, the platform refused it, its
// link or its battery is gone, or nothing is left to do the work. None of them says anything about the item being read.
// One list for every repository. This module owns it; xhs-analysis copies its export byte for byte. After a change:
//   node service/outage_codes.js > contracts/device-outage-codes.v1.json
// kind: what is wrong. scope: which devices raise it: android, web (a browser session or a headless reader), or any.
// Left out on purpose: RATE_LIMITED (the pacer waits it out, and other services use the same word), QUEUE_DEADLINE and
// DEVICES_BUSY (too much work, nothing broken), LOW_BATTERY_SHED (campaign work goes on), and what our own steps on the
// screen miss (failure_codes.js).
const SCHEMA='device_outage_codes_v1';
const KINDS=Object.freeze(['auth','verification','restriction','risk','transport','power','capacity','quarantine']);
const SCOPES=Object.freeze(['android','web','any']);
const OUTAGE_CODES=Object.freeze([
  ['ACCESS_RESTRICTED','restriction','any'],
  ['ACCOUNT_LOGIN_EXPIRED','auth','any'],
  ['ACCOUNT_REQUIRED','auth','android'],
  ['ADB_COMMAND_FAILED','transport','android'],
  ['AUTH_REQUIRED','auth','web'],
  ['CRAWLER_ACCESS_RESTRICTED','restriction','web'],
  ['CRAWLER_RELOGIN_REQUIRED','auth','web'],
  ['CRAWLER_VERIFICATION_REQUIRED','verification','web'],
  ['CRITICAL_BATTERY_PARK','power','android'],
  ['DEVICE_DISCONNECTED','transport','android'],
  ['DEVICE_QUARANTINED','quarantine','any'],
  ['DEVICE_UNAVAILABLE','transport','any'],
  ['LOGIN_EXPIRED','auth','any'],
  // The phone cannot tell the two apart; a verification is the one that must not be touched.
  ['LOGIN_OR_VERIFICATION_REQUIRED','verification','android'],
  ['LOGIN_REQUIRED','auth','any'],
  ['NO_AVAILABLE_DEVICE','capacity','any'],
  ['NO_AVAILABLE_DISCOVERY_DEVICE','capacity','any'],
  ['OBSERVER_DETACHED','transport','android'],
  ['OBSERVER_LINK_LOST','transport','android'],
  ['PHONE_CAPTCHA','verification','android'],
  ['PHONE_DISCONNECTED','transport','android'],
  ['VERIFICATION_REQUIRED','verification','any'],
  ['XHS_ACCESS_RESTRICTED','restriction','android'],
  ['XHS_ACCOUNT_RESTRICTED','restriction','android'],
  ['XHS_ANDROID_EXHAUSTED','capacity','android'],
  ['XHS_NOTE_IDS_ALTERED','risk','android'],
].map(([code,kind,scope])=>Object.freeze({code,kind,scope})));

const codesOf=(...kinds)=>new Set(OUTAGE_CODES.filter(c=>kinds.includes(c.kind)).map(c=>c.code));
// The export: one code on each line, so that a change of one code is a change of one line.
const manifest=()=>`{"schema":"${SCHEMA}","codes":[\n${OUTAGE_CODES.map(c=>JSON.stringify(c)).join(',\n')}\n]}\n`;

module.exports={SCHEMA,KINDS,SCOPES,OUTAGE_CODES,codesOf,manifest};
if(require.main===module)process.stdout.write(manifest());
