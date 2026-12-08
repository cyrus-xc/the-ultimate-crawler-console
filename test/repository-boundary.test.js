'use strict';
// The crawler acts on devices and knows no other repository: business decisions, approvals and
// campaign alerts live in xhs-analysis and reach this service over HTTP.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=path.join(__dirname,'..');
test('no tool, service or adapter reads another repository',()=>{
 const hits=[],bad=/Development['",\/ ]+(xhs-analysis|ROCK-HOUSE)|XHS_ANALYSIS_ROOT|ROCKHOUSE_/;
 const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory()){if(!['node_modules','__pycache__'].includes(e.name))walk(p);}else if(/\.(js|cjs|py|json|service|timer|sh)$/.test(e.name)&&bad.test(fs.readFileSync(p,'utf8')))hits.push(path.relative(root,p));}};
 for(const d of ['tools','service','adapters','config','deploy'])walk(path.join(root,d));
 assert.deepEqual(hits,[]);
});
test('tool settings come from the environment and this repository; only a model on this machine is used',t=>{
 const {service,localModel}=require('../tools/settings'),dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'settings-'));t.after(()=>fs.rmSync(dir,{recursive:true}));
 fs.writeFileSync(path.join(dir,'token'),'secret\n');
 assert.deepEqual(service({HOME:dir,CRAWLER_SERVICE_TOKEN_FILE:'$HOME/token',CRAWLER_PORT:'9'}),{url:'http://127.0.0.1:9',token:'secret'});
 assert.equal(service({HOME:dir}),null);
 assert.equal(localModel({}).base_url,'http://127.0.0.1:18199');assert.equal(localModel({LOCAL_LLM_URL:'https://api.deepseek.com'}),null);
});
