'use strict';
// Watcher part: notices about the local model going away or changing, and about fix drafts.
const fs=require('node:fs'),path=require('node:path');
const operator=require('./operator');
const {MIN,stamp,nameOf}=require('./common');

const methods={
 // The brain must not go quiet unnoticed: tell people once when the local
 // model has been unreachable for 10 minutes, and once when it is back.
 async modelHealth(now){
  const source=this.llmSource();
  if(!source)return;
  let up=false,served=null;
  try{
   const res=await this.fetchImpl(source.base_url.replace(/\/$/,"")+"/v1/models",{method:"GET",signal:AbortSignal.timeout(8000)});up=!!res.ok;
   // The local proxy names the model it serves now; deploys change it (DeepSeek-V4.1 -> hy4 on 12-04).
   if(up)try{const d=await res.json();served=d.served_model||d.data?.find(x=>x.id===source.model)?.served_model||null;}catch{}
  }catch{}
  const m=this.state.model=this.state.model||{};
  if(up){
   const name=served||m.served||source.model;
   if(m.alerted)await this.feishu("Local model "+name+" is back online ("+stamp(now).slice(11)+"). Analysis and drafting resume.",{tier:'infra',key:'model:online',source:'crawler-watcher'});
   else if(m.served&&served&&m.served!==served){
    this.journal("Model switched",m.served+" → "+served);
    await this.feishu("Local model switched: "+m.served+" → "+served+" ("+stamp(now).slice(11)+"). Analysis, DM and post drafting now use "+served+".",{tier:'infra',key:'model:switched:'+served,source:'crawler-watcher',alreadyJournaled:true});
   }
   this.state.model={up:true,checked:now,served:served||m.served||null};return;
  }
  m.downSince=m.downSince||now;m.up=false;m.checked=now;
  if(!m.alerted&&now-m.downSince>=10*MIN){
   m.alerted=true;
   this.journal("Model offline",(m.served||source.model)+" has not answered since "+stamp(m.downSince));
   await this.feishu("Local model "+(m.served||source.model)+" has been offline since "+stamp(m.downSince).slice(11)+". Crawling continues; incident analysis, DM and post drafting are paused until it is back.",{tier:'action',key:'model:offline',source:'crawler-watcher',alreadyJournaled:true});
  }
 },
 // ---- fix drafts (tools/fixer/draft.js, its own timer) ----
 // People hear only about a draft that passed every check; the rest is journaled.
 async fixDrafts(){
  const root=path.join(this.runtime,'fix-drafts');let names=[];
  try{names=fs.readdirSync(root).sort();}catch{return;}
  const seen=(this.state.fixDrafts??={});
  for(const id of names){
   let r;try{r=JSON.parse(fs.readFileSync(path.join(root,id,'report.json'),'utf8'));}catch{continue;}
   if(r?.schema!=='fix_draft_v1')continue;
   const stageKey=r.deploy_status?`${r.status}:${r.deploy_status}`:r.status;
   if(seen[id]===stageKey)continue;
   const who=operator.modelName(r.model),where=`${r.request.failure} during ${r.request.op} on ${nameOf(r.request.device)} (${r.times} times in 14 days)`;
   if(r.deploy_status==='auto_deployed'){
    if(!await this.feishu(`Auto-deployed Tier-1 fix by ${who} (${String(r.deploy_commit||'').slice(0,7)}): ${where}\nCause: ${r.cause}\nChange: ${r.change}\nFiles: ${(r.files||[]).join(', ')}\nCanary is watching the next 3 attempts and will auto-revert on regression (runtime/fix-drafts/${id}).`,{tier:'infra',key:`fixdraft:deployed:${id}`,source:'crawler-watcher'}))continue;
   }else if(r.deploy_status==='canary_reverted'){
    if(!await this.feishu(`Canary auto-reverted Tier-1 fix (${String(r.deploy_commit||'').slice(0,7)} -> ${String(r.canary?.revert_commit||'').slice(0,7)}): ${where}\nReason: ${r.canary?.verdict?.reason||'regression detected'} (runtime/fix-drafts/${id}).`,{tier:'action',all:true,key:`fixdraft:reverted:${id}`,source:'crawler-watcher'}))continue;
   }else if(r.status==='draft'&&!seen[id]){
    if(!await this.feishu(`Fix draft by ${who}, not live: ${where}\nCause: ${r.cause}\nChange: ${r.change}\nFiles: ${(r.files||[]).join(', ')}\nAll tests pass, and its new test fails without the change. It can still be wrong, so a person or supervisor (Tier ${r.tier||2}) must review it before it is used (runtime/fix-drafts/${id}).`,{tier:'infra',key:`fixdraft:draft:${id}`,source:'crawler-watcher'}))continue;
   }
   this.journal(`Fix draft ${stageKey} · ${r.request.failure}`,`- ${where}\n- ${r.reason||r.cause||r.missing||'-'}\n- ${id}, ${r.turns??0} steps, ${r.seconds} s`);
   seen[id]=stageKey;
  }
 },
};
module.exports={methods};
