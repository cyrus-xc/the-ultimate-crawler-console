'use strict';
// Names, clock helpers and code sets shared by the watcher and the modules split from it.
const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,OFFSET=8*HOUR;
const localDay=ms=>Math.floor((ms+OFFSET)/DAY)*DAY-OFFSET;
const stamp=ms=>new Date(ms+OFFSET).toISOString().slice(0,16).replace('T',' ');
// Feishu readers know the phones by name.
const NAMES={'fleet:xiaohongshu':'XHS phones','android:7e9c701e':'Redmi','android:c7dee0b3':'OPPO','web:xhs:default':'web','web:douyin:default':'Douyin web','web:bili:default':'Bilibili web','web:youtube:default':'YouTube web','headless:bili':'Bilibili headless','headless:youtube':'YouTube headless'};
const nameOf=id=>{if(NAMES[id])return `${NAMES[id]} (${id})`;const m=String(id||'').match(/^web:xhs:(.+)$/);return m?`XHS web (${m[1]}) (${id})`:id;};
const BAD_ACCOUNT_AUTH=new Set(['expired','verification_required','restricted','banned']);
const DETECTION=new Set(['VERIFICATION_REQUIRED','CRAWLER_VERIFICATION_REQUIRED','LOGIN_OR_VERIFICATION_REQUIRED','LOGIN_REQUIRED',
 'XHS_ACCESS_RESTRICTED','XHS_NOTE_IDS_ALTERED','CRAWLER_ACCESS_RESTRICTED','ACCESS_RESTRICTED','UI_BLOCKED_BY_OVERLAY','PHONE_CAPTCHA']);
module.exports={MIN,HOUR,DAY,OFFSET,localDay,stamp,NAMES,nameOf,BAD_ACCOUNT_AUTH,DETECTION};
