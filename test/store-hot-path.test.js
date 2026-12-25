'use strict';
// What is asked all the time must not read a whole table. The statements are taken from the code as it runs, not copied here.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../service/store');
const {buildHealthSnapshot}=require('../tools/brain/health_snapshot');
const PHONE='android:p',MIN=60000;
function setup(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hot-path-'));let now=1.8e12;
 const store=new Store(path.join(dir,'queue.db'),{now:()=>now});t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
 store.register({id:PHONE,kind:'android',serial:'p',capabilities:[{platform:'xiaohongshu',operation:'post.detail'}]});
 const read=(key,priority)=>store.submit({schema_version:'crawler.request.v1',idempotency_key:key,platform:'xiaohongshu',operation:'post.detail',effort:'full',priority,targets:[{post_id:key}]},'pipeline');
 // Every statement prepared while `fn` runs, with its plan.
 const plans=fn=>{const {db}=store,own=db.prepare,seen=new Map();db.prepare=sql=>{seen.set(sql.replace(/\s+/g,' ').trim(),null);return own.call(db,sql);};try{fn();}finally{delete db.prepare;}
  return [...seen.keys()].filter(sql=>/^(?:SELECT|WITH)/i.test(sql)).map(sql=>{const named=(sql.match(/@\w+/g)||[]).map(k=>[k.slice(1),1]),n=(sql.replace(/'[^']*'/g,'').match(/\?/g)||[]).length;
   return {sql,plan:db.prepare('EXPLAIN QUERY PLAN '+sql).all(...(named.length?[Object.fromEntries(named)]:Array(n).fill(1))).map(r=>r.detail)};});};
 return {store,read,plans,pass:ms=>{now+=ms;},now:()=>now,runtime:dir};
}
const WHOLE=/^SCAN (?:requests|units|results|events|attempts|[a-z])\b(?! USING (?:COVERING )?INDEX)/;

test('a look at the queue, a finished read, its results and its events use an index each time',t=>{
 const f=setup(t);f.read('old');f.store.commit(f.store.claim(),{items:[{key:'k',value:{body:1}}],done:true});const waits=f.read('new','campaign');
 const seen=f.plans(()=>{
  f.store.claim({deviceIds:[]});f.store.claim({deviceIds:[],accepts:()=>true});
  const c=f.store.claim();f.store.commit(c,{items:[{key:'k',value:{body:1}}],done:true});
  f.store.results(waits.id);f.store.events(waits.id);f.store.globalEvents(0);f.store.request(waits.id);
 });
 assert.ok(seen.length>15);
 assert.deepEqual(seen.filter(s=>s.plan.some(p=>WHOLE.test(p))),[]);
 const plan=pattern=>seen.find(s=>pattern.test(s.sql)).plan.join(' ; ');
 assert.match(plan(/FROM requests WHERE state IN/),/USING INDEX requests_state/);
 assert.match(plan(/FROM units WHERE request_id=/),/units_request/);assert.match(plan(/FROM results WHERE request_id=\? AND seq/),/results_request/);
 assert.match(plan(/FROM events WHERE request_id IS/),/events_request \(request_id=\? AND seq>\?\)/);
});

test('drops since a time: the last event before it comes from events_created, in its order and without a sort',t=>{
 const f=setup(t);
 for(let i=0;i<4;i++){f.store.setPresence(PHONE,false);f.pass(1000);f.store.setPresence(PHONE,true);f.pass(20*MIN);}
 let snapshot;const seen=f.plans(()=>{snapshot=buildHealthSnapshot({db:f.store.db,runtime:f.runtime,env:{}},f.now());});
 const {plan}=seen.find(s=>/type='device\.presence'/.test(s.sql));
 assert.ok(plan.some(p=>/USING COVERING INDEX events_created \(created<\?\)/.test(p)),plan.join(' ; '));
 assert.ok(!plan.some(p=>/^SCAN|TEMP B-TREE/.test(p)),plan.join(' ; '));
 const {usb}=snapshot.devices.find(d=>d.id===PHONE);
 assert.deepEqual([usb.disconnects_30m,usb.disconnects_24h],[1,4]);
});

test('where nearly every request has the scope, the question begins with the units',t=>{
 const f=setup(t);f.read('one');
 const seen=f.plans(()=>{f.store.capacity();f.store.requestsFor({operation:'post.detail',platform:'xiaohongshu',target:'one',scope:'pipeline'});});
 for(const pattern of [/FROM units u CROSS JOIN requests r/,/FROM units u CROSS JOIN requests q/]){const {plan}=seen.find(s=>pattern.test(s.sql));assert.match(plan[0],/^SCAN u\b/);assert.match(plan[1],/^SEARCH [rq] USING INDEX sqlite_autoindex_requests_1 \(id=\?\)/);}
 assert.equal(f.store.requestsFor({operation:'post.detail',platform:'xiaohongshu',target:'one',scope:'pipeline'}).requests.length,1);
});
