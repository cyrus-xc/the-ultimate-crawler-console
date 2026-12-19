'use strict';
// Model switch alert + guard that no crawler code hard-codes a model deploy (2026-12-04).
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),os=require('os'),path=require('path');
const {Store}=require('../service/store');
const {Watcher}=require('../tools/watcher/watcher.js');

test('the watcher tells Feishu once when the local model deploy switches, naming both models',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'watcher-model-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const runtime=path.join(dir,'runtime'),env={FEISHU_APP_ID:'app',PIPELINE_AGENT_APP_SECRET:'secret',FEISHU_CHAT_ID:'chat',FEISHU_INFRA_CHAT_ID:'infra-chat'};
 fs.mkdirSync(runtime,{recursive:true});
 const store=new Store(path.join(runtime,'queue.db'),{now:()=>Date.UTC(2026,11,4,1)});t.after(()=>store.close?.());
 let served='DeepSeek-V4.1-Flash-1017';const sent=[];
 const fetchImpl=async(url,o={})=>{
  if(url.endsWith('/v1/models'))return {ok:true,json:async()=>({served_model:served,data:[{id:'local',served_model:served}]})};
  if(url.includes('tenant_access_token'))return {ok:true,json:async()=>({tenant_access_token:'t'})};
  sent.push(JSON.parse(o.body||'{}'));return {ok:true,json:async()=>({code:0})};};
 const w=new Watcher({runtime,env,until:Date.now()+1,now:()=>Date.UTC(2026,11,4,1),fetchImpl});
 await w.modelHealth(Date.UTC(2026,11,4,1));
 assert.equal(sent.length,0,'the first sighting is not a switch');
 served='hy4-flash-sq-64';
 await w.modelHealth(Date.UTC(2026,11,4,2));
 await w.modelHealth(Date.UTC(2026,11,4,3));
 const text=sent.map(b=>JSON.stringify(b)).join('\n');
 assert.equal(sent.length,1,'one line per switch');
 assert.equal(sent[0].receive_id,'infra-chat','model switch routes to infra channel, not main chat');
 assert.match(text,/Local model switched: DeepSeek-V4\.1-Flash-1017 → hy4-flash-sq-64/);
});

test('no crawler code hard-codes a model deploy port or name (use the local-auto source / proxy 18199)',()=>{
 const bad=/127\.0\.0\.1:1(8190|8180|9150)|DeepSeek-V4\.1-Flash|Qwen3\.8-Flash|hy4-flash/;
 const hits=[];
 const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);
  if(e.isDirectory()){if(e.name!=='node_modules')walk(p);}else if(/\.(js|py|json)$/.test(e.name)&&bad.test(fs.readFileSync(p,'utf8')))hits.push(path.relative(path.join(__dirname,'..'),p));}};
 for(const d of ['tools','service','adapters','config'])if(fs.existsSync(path.join(__dirname,'..',d)))walk(path.join(__dirname,'..',d));
 assert.deepEqual(hits,[]);
});
