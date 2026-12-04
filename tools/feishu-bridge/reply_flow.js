'use strict';
// Reply flow helpers for the Feishu bridge (no Feishu I/O here):
//  - classify a creator's reply with the LOCAL model only (llm-settings agent
//    source must be provider "local"; never a metered API), with a rule-based
//    fallback when the model is down
//  - pull out a WeChat ID the creator wrote indirectly ("v: abc123",
//    "绿泡泡 abc123", "vx abc_123", a mobile number used as WeChat)
//  - save a WeChat ID to ROCK-HOUSE through xhs-analysis
//    tools/rockhouse_contact.py save-wechat <uid> <wechat>; while that helper
//    does not exist the decision stays pending and is retried later.
// Our side never mentions WeChat: the only follow-up is FOLLOW_UP.
const fs=require('node:fs'),path=require('node:path');
const {execFile}=require('node:child_process');

const FOLLOW_UP='那怎么联系你比较方便呀？';
// A reasoning model can spend the whole budget thinking: 200 left the answer
// empty in 1 of 3 live calls (12-02 smoke), and the qwen3.8 served on 12-04
// thinks 400+ tokens even at 'low'. Reasoning follows sources.json ('none' by
// default) and the budget leaves room anyway.
const MAX_TOKENS=800;
const CLASSES=['interested','question','declined','gave_contact','other'];
const SEND_FOR=new Set(['interested','question']);
// WeChat ID rule: 6-20 chars, starts with a letter; or a mainland mobile number.
const ID=/^(?:[A-Za-z][-_A-Za-z0-9]{5,19}|1[3-9]\d{9})$/;
const ID_PART='([A-Za-z][-_A-Za-z0-9]{5,19}|1[3-9]\\d{9})(?![-_A-Za-z0-9])';
// Chinese / mixed markers may touch the ID; bare latin ones (v, vx, wx) need a
// separator so words like "very good" are not read as "v erygood".
const CN_MARK='(?:绿泡泡|绿色泡泡|微信号|微信|薇信|威信|徽信|[vV]信|加[vV]|[➕+][vV]|[vV]❤|威|薇)';
const LATIN_MARK='(?<![A-Za-z])(?:weixin|wechat|vx|wx|v)';
const SEP='[\\s:：=＝是]';
const MARKED=[new RegExp(CN_MARK+SEP+'*'+ID_PART,'iu'),new RegExp(LATIN_MARK+SEP+'+'+ID_PART,'iu')];
const PHONE=/(?<!\d)(1[3-9]\d{9})(?!\d)/;

function validId(s){return typeof s==='string'&&ID.test(s.trim());}
function extractWechat(text){
 const s=String(text||'').normalize('NFKC');
 let best=null;
 for(const re of MARKED){const m=s.match(re);if(m&&(best===null||m.index<best.index))best={index:m.index,id:m[1]};}
 if(best)return best.id;
 const p=s.match(PHONE);
 return p?p[1]:null;
}
// The creator's words since our last message (what the reading is about).
function latestInbound(messages){
 const list=messages||[];let i=list.length;
 while(i>0&&list[i-1].dir==='in')i--;
 return list.slice(i).filter(m=>m.dir==='in').map(m=>m.text).join('\n');
}
function lastOutbound(messages){const out=(messages||[]).filter(m=>m.dir==='out');return out.length?out[out.length-1].text:'';}

// Parse a model answer: JSON (maybe fenced) or a bare class word. The model's
// WeChat ID is kept only if it is a valid ID that literally appears in the
// reply (no invented IDs); otherwise the rule-based one is used.
function parseAnswer(answer,text){
 const rule=extractWechat(text);
 if(!answer)return {class:rule?'gave_contact':'unclassified',wechat:rule,by:'rules'};
 let cls=null,wechat=null;
 const raw=String(answer).replace(/```(?:json)?/gi,'');
 const m=raw.match(/\{[\s\S]*\}/);
 if(m){try{const v=JSON.parse(m[0]);cls=String(v.class||v.category||'').toLowerCase().trim();wechat=v.wechat??v.wechat_id??null;}catch{}}
 if(!CLASSES.includes(cls))cls=CLASSES.find(c=>new RegExp('\\b'+c+'\\b','i').test(raw))||'other';
 const seen=s=>validId(s)&&String(text).normalize('NFKC').toLowerCase().includes(s.trim().toLowerCase());
 wechat=seen(wechat)?wechat.trim():rule;
 if(wechat&&['interested','question','other'].includes(cls))cls='gave_contact';
 return {class:cls,wechat,by:'model'};
}

const SYSTEM=`You read a Xiaohongshu creator's reply to our restaurant-collaboration direct message.
Answer with JSON only: {"class": "...", "wechat": "..." or null}
class is one of:
- gave_contact: the creator wrote a WeChat ID or phone number (often disguised: "v: abc123", "vx", "绿泡泡", "薇", digits)
- interested: positive, wants to collaborate or hear more
- question: asks about details (where, when, what, cost, how)
- declined: not interested, refuses, asks us to stop
- other: anything else
If the reply is positive and also asks something, answer question.
wechat: the WeChat ID or phone number exactly as the creator wrote it, or null. Never invent one.`;

async function classify(thread,{ask}={}){
 const text=latestInbound(thread.messages);
 let answer=null;
 if(ask&&text){try{answer=await ask(SYSTEM,JSON.stringify({our_last_message:lastOutbound(thread.messages),creator_reply:text}));}catch{answer=null;}}
 return {...parseAnswer(answer,text),text};
}

// Local model only: the agent source in xhs-analysis llm-settings must be a
// "local" provider; anything metered returns null (rules-only reading).
function localAsk({analysisRoot,fetchImpl=fetch,timeoutMs=120000,perHour=30,now=Date.now}){
 const calls=[];
 return async(system,user)=>{
  let source=null;
  try{
   const settings=JSON.parse(fs.readFileSync(path.join(analysisRoot,'runtime','llm-settings.json'),'utf8'));
   const catalog=JSON.parse(fs.readFileSync(path.join(analysisRoot,'core','llm','sources.json'),'utf8'));
   source=catalog[settings.agent||settings.pipeline];
  }catch{return null;}
  if(source?.provider!=='local'||!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(source.base_url||''))return null;
  const t=now();while(calls.length&&calls[0]<t-3600000)calls.shift();
  if(calls.length>=perHour)return null;calls.push(t);
  try{
   const res=await fetchImpl(source.base_url.replace(/\/$/,'')+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({model:source.model,temperature:0,max_tokens:MAX_TOKENS,reasoning_effort:source.reasoning_effort||'none',messages:[{role:'system',content:system},{role:'user',content:user}]}),
    signal:AbortSignal.timeout(timeoutMs)});
   if(!res.ok)return null;
   const body=await res.json();
   return String(body.choices?.[0]?.message?.content||'').trim()||null;
  }catch{return null;}
 };
}

// Adapter to xhs-analysis tools/rockhouse_contact.py save-wechat, which prints
// JSON {uid,saved:true} or {saved:false,reason:already_has_wechat|creator_not_in_catalog}
// and never overwrites an existing wx_id. save() -> {ok:true[,already]} |
// {pending:true} (helper not installed) | {ok:false,code}.
function contactSaver({analysisRoot,run=execFile}){
 const script=path.join(analysisRoot,'tools','rockhouse_contact.py');
 const venv=path.join(analysisRoot,'.venv','bin','python');
 return {
  available:()=>fs.existsSync(script),
  save:(uid,wechat)=>new Promise(resolve=>{
   if(!fs.existsSync(script))return resolve({pending:true});
   if(!/^[a-f0-9]{24}$/i.test(uid)||!validId(wechat))return resolve({ok:false,code:'INVALID_INPUT'});
   const python=fs.existsSync(venv)?venv:'python3';
   run(python,[script,'save-wechat',uid,wechat],{cwd:analysisRoot,timeout:60000},(error,stdout,stderr)=>{
    if(error)return resolve({ok:false,code:(String(stderr||'').trim().split('\n').pop()||error.code||'SAVE_FAILED').slice(0,160)});
    let r=null;try{r=JSON.parse(String(stdout||'').trim());}catch{}
    if(r?.saved===true)return resolve({ok:true});
    if(r?.saved===false&&r.reason==='already_has_wechat')return resolve({ok:true,already:true});
    resolve({ok:false,code:String(r?.reason||'UNEXPECTED_OUTPUT').slice(0,80)});
   });
  }),
 };
}

module.exports={MAX_TOKENS,FOLLOW_UP,CLASSES,SEND_FOR,validId,extractWechat,latestInbound,parseAnswer,classify,localAsk,contactSaver,SYSTEM};
