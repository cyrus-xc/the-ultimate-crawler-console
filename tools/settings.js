'use strict';
// Settings of this repository's own tools (watcher, fix drafts, fleetctl): the process
// environment, then this repository's .env, then ~/.config/crawler-watcher.env. Nothing is
// read from another repository.
//   CRAWLER_SERVICE_TOKEN_FILE, CRAWLER_PORT   the crawler service
//   FEISHU_APP_ID, FEISHU_APP_SECRET, FEISHU_CHAT_ID   where device alerts go
//   LOCAL_LLM_URL   the local model proxy (default http://127.0.0.1:18199)
const fs=require('node:fs'),path=require('node:path');
function readEnv(file){
 const env={};try{for(const line of fs.readFileSync(file,'utf8').split('\n')){const m=line.match(/^([A-Z0-9_]+)=(.*)$/);if(m)env[m[1]]=m[2].trim().replace(/^"|"$/g,'');}}catch{}
 return env;
}
function settings(env=process.env){return {...readEnv(path.join(env.HOME||'.','.config','crawler-watcher.env')),...readEnv(path.join(__dirname,'..','.env')),...env};}
function service(env){
 const home=env.HOME||'',file=(env.CRAWLER_SERVICE_TOKEN_FILE||'').replace('$HOME',home).replace(/^~(?=\/)/,home);
 try{return file?{url:env.CRAWLER_SERVICE_URL||`http://127.0.0.1:${env.CRAWLER_PORT||18323}`,token:fs.readFileSync(file,'utf8').trim()}:null;}catch{return null;}
}
// The proxy names whatever model hpc serves. Only a model on this machine: never a metered one.
function localModel(env){
 let url;try{url=new URL(env.LOCAL_LLM_URL||'http://127.0.0.1:18199');}catch{return null;}
 return ['127.0.0.1','localhost','[::1]'].includes(url.hostname)?{base_url:url.origin,model:'local',reasoning_effort:env.LOCAL_LLM_REASONING||'none'}:null;
}
module.exports={settings,service,localModel,readEnv};
