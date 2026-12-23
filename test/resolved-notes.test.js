'use strict';
// 12-23: the daily summary still listed the OPPO's cleared restriction and Bilibili's
// deadlines of the morning before as if they were current.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../service/store');
const {Watcher}=require('../tools/watcher/watcher');
const {Checkup}=require('../tools/watcher/checkup');

const HOUR=3600000,OPPO='android:c7dee0b3',REDMI='android:7e9c701e',BILI='web:bili:default';
const now=Date.parse('2026-12-23T11:35:00+08:00');
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'resolved-notes-')),runtime=path.join(dir,'runtime');fs.mkdirSync(runtime,{recursive:true});
 const store=new Store(path.join(runtime,'queue.db'),{now:()=>now});
 for(const [id,kind,platform] of [[OPPO,'android','xiaohongshu'],[REDMI,'android','xiaohongshu'],[BILI,'web','bili']])
  store.register({id,kind,serial:kind==='android'?id.slice(8):undefined,capabilities:[{platform,operation:'post.detail'}]});
 const w=new Watcher({runtime,env:{},now:()=>now,fetchImpl:async()=>{throw Error('offline');}});
 w.checkup=new Checkup(w,{units:async()=>[],readAudit:()=>null});
 t.after(()=>{w.db.close();store.close();fs.rmSync(dir,{recursive:true,force:true});});
 const deadline=(platform,ago)=>{const id=platform+ago;
  store.db.prepare('INSERT INTO requests(id,scope,key,hash,payload,state,created,updated,queued_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id,'p',id,id,JSON.stringify({platform,operation:'post.metrics',priority:'background'}),'failed',now-ago-HOUR/2,now-ago,now-ago-HOUR/2);
  store.db.prepare('INSERT INTO units(id,request_id,target,state,error) VALUES (?,?,?,?,?)').run('u'+id,id,'{}','failed',JSON.stringify({code:'QUEUE_DEADLINE'}));};
 const note=(key,what,ago=20*HOUR)=>{w.checkup.state.notes[key]={at:now-ago,what};};
 return {store,w,deadline,note,groups:()=>w.checkup.noteGroups(now-24*HOUR,now)};
}

test('a cleared fault and deadlines older than 6 h are resolved; a standing fault and new deadlines stay active',t=>{
 const f=fixture(t);
 f.note(`fault:${OPPO}:xiaohongshu`,'OPPO: XHS_ACCESS_RESTRICTED');f.note(`fault:${REDMI}:xiaohongshu`,'Redmi: LOGIN_REQUIRED');
 f.note('queue_deadline:bili','6 bili reads ended in QUEUE_DEADLINE');f.note('queue_deadline:xiaohongshu','4 XHS reads ended in QUEUE_DEADLINE');
 f.note('follow_failed:12','follow #12 failed');f.note('fault:'+OPPO+':old','two days ago',49*HOUR);
 f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({xiaohongshu:'LOGIN_REQUIRED'}),REDMI);
 f.deadline('bili',26*HOUR);f.deadline('bili',7*HOUR);f.deadline('xiaohongshu',HOUR);
 const {active,resolved}=f.groups();
 assert.deepEqual(resolved,['OPPO: XHS_ACCESS_RESTRICTED','6 bili reads ended in QUEUE_DEADLINE']);
 assert.equal(active.length,3);assert.ok(active.includes('Redmi: LOGIN_REQUIRED')&&active.includes('follow #12 failed'));
 assert.ok(active.some(n=>/QUEUE_DEADLINE/.test(n)&&!/^4 XHS/.test(n)),'told with the count of the last 6 h');
});
test('a restriction that comes back is active again',t=>{
 const f=fixture(t);f.note(`fault:${OPPO}:xiaohongshu`,'OPPO: XHS_ACCESS_RESTRICTED');
 assert.equal(f.groups().active.length,0);
 f.store.db.prepare('UPDATE devices SET faults=? WHERE id=?').run(JSON.stringify({xiaohongshu:'XHS_ACCESS_RESTRICTED'}),OPPO);
 assert.deepEqual(f.groups(),{active:['OPPO: XHS_ACCESS_RESTRICTED'],resolved:[]});
});
test('device, account and idle notes follow the live state; an unknown one stays active',t=>{
 const f=fixture(t),keys=[`web:${BILI}`,`idle:${REDMI}`,'web:web:gone','account:nobody'];
 for(const k of keys)f.note(k,k);
 f.store.db.prepare("UPDATE devices SET health='unavailable' WHERE id=?").run(BILI);
 assert.deepEqual(f.groups(),{active:keys,resolved:[]});
 f.store.db.prepare("UPDATE devices SET health='ready' WHERE id=?").run(BILI);f.deadline('xiaohongshu',30*HOUR);
 f.store.db.prepare('INSERT INTO attempts(id,unit_id,device_id,state,started,finished) VALUES (?,?,?,?,?,?)').run('a1','uxiaohongshu'+30*HOUR,REDMI,'succeeded',now-HOUR-5000,now-HOUR);
 assert.deepEqual(f.groups().resolved,keys.slice(0,2));
});
test('the snapshot keeps them in separate fields',async t=>{
 const f=fixture(t);
 f.note(`fault:${OPPO}:xiaohongshu`,'OPPO: XHS_ACCESS_RESTRICTED');f.note('follow_failed:12','follow #12 failed');
 await f.w.checkup.cycle(now);
 const snap=JSON.parse(fs.readFileSync(path.join(f.w.runtime??path.dirname(f.w.db.name),'watcher','daily-summary-latest.json'),'utf8'));
 assert.ok(snap.notes_24h.includes('follow #12 failed'));assert.ok(!snap.notes_24h.some(n=>/XHS_ACCESS_RESTRICTED/.test(n)));
 assert.ok(snap.resolved_notes_24h.includes('Resolved: OPPO: XHS_ACCESS_RESTRICTED'));
});
