'use strict';
// The list of device outage codes, and the copy of it that other repositories take.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {SCHEMA,KINDS,SCOPES,OUTAGE_CODES,codesOf,manifest}=require('../service/outage_codes');
const {USB_BLIP_CODES,REPAIRABLE_UI_CODES}=require('../service/failure_codes');
const root=path.join(__dirname,'..'),codes=OUTAGE_CODES.map(c=>c.code);

test('contracts/device-outage-codes.v1.json is the module, byte for byte',()=>{
 const file=fs.readFileSync(path.join(root,'contracts','device-outage-codes.v1.json'),'utf8');
 assert.equal(file,manifest(),'run: node service/outage_codes.js > contracts/device-outage-codes.v1.json');
 const {schema,codes:rows,...rest}=JSON.parse(file);
 assert.equal(schema,SCHEMA);assert.equal(SCHEMA,'device_outage_codes_v1');assert.deepEqual(rest,{});
 for(const row of rows)assert.deepEqual(Object.keys(row),['code','kind','scope']);
 assert.deepEqual(rows.map(r=>r.code),[...new Set(codes)].sort(),'sorted, and each code once');
 assert.deepEqual(rows.filter(r=>!KINDS.includes(r.kind)||!SCOPES.includes(r.scope)||!/^[A-Z][A-Z_]+$/.test(r.code)),[]);
});

test('it holds what xhs-analysis relied on, and the phone codes it was missing',()=>{
 const relied=['LOGIN_EXPIRED','ACCOUNT_LOGIN_EXPIRED','CRAWLER_RELOGIN_REQUIRED','CRAWLER_VERIFICATION_REQUIRED','CRAWLER_ACCESS_RESTRICTED','NO_AVAILABLE_DEVICE','DEVICE_QUARANTINED','OBSERVER_DETACHED'];
 const missing=['LOGIN_OR_VERIFICATION_REQUIRED','VERIFICATION_REQUIRED','XHS_ACCESS_RESTRICTED','XHS_NOTE_IDS_ALTERED'];
 assert.deepEqual([...relied,...missing].filter(c=>!codes.includes(c)),[]);
});

test('a signal that brakes a device, or a link that is gone, is always on the list; our own misses never are',()=>{
 const brake=JSON.parse(fs.readFileSync(path.join(root,'config','pacing.json'),'utf8')).human_v1.brake.codes;
 const signals=codesOf('auth','verification','restriction','risk');
 // V2 3-class brake: UI_BLOCKED_BY_OVERLAY is Class A (0h brake); every hard brake code is on the outage list.
 assert.deepEqual(brake.filter(c=>!signals.has(c)),[]);
 const transport=codesOf('transport');
 assert.deepEqual([...USB_BLIP_CODES].filter(c=>!transport.has(c)),[]);
 for(const c of ['RATE_LIMITED','QUEUE_DEADLINE','DEVICES_BUSY','LOW_BATTERY_SHED','CRAWLER_TIMEOUT','UI_BLOCKED_BY_OVERLAY'])assert.ok(!codes.includes(c),c);
 // What the connection repair returns to work by itself is out only when the link itself was lost.
 assert.deepEqual([...REPAIRABLE_UI_CODES].filter(c=>codes.includes(c)&&!transport.has(c)),[]);
});
