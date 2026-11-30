'use strict';
// Minimal Feishu Open API client: tenant token, interactive cards, image
// upload, text replies. fetchImpl is injectable so tests never reach Feishu.
const fs=require('node:fs'),path=require('node:path');
const O='https://open.feishu.cn/open-apis';

class FeishuError extends Error{constructor(code,msg){super(msg||String(code));this.code=code;}}

class Feishu {
 constructor({appId,appSecret,fetchImpl=fetch,now=Date.now,log=()=>{}}){
  Object.assign(this,{appId,appSecret,fetchImpl,now,log});
  this.token=null;this.tokenUntil=0;
 }
 async tenantToken(){
  if(this.token&&this.now()<this.tokenUntil)return this.token;
  const r=await (await this.fetchImpl(O+'/auth/v3/tenant_access_token/internal',{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({app_id:this.appId,app_secret:this.appSecret}),signal:AbortSignal.timeout(15000)})).json();
  if(!r.tenant_access_token)throw new FeishuError('FEISHU_TOKEN_'+(r.code??'FAILED'),r.msg);
  this.token=r.tenant_access_token;this.tokenUntil=this.now()+Math.max(60,(r.expire||7200)-300)*1000;
  return this.token;
 }
 async call(method,route,{json,form}={}){
  const token=await this.tenantToken();
  const res=await this.fetchImpl(O+route,{method,headers:{Authorization:'Bearer '+token,...(json?{'Content-Type':'application/json; charset=utf-8'}:{})},
   body:json?JSON.stringify(json):form,signal:AbortSignal.timeout(30000)});
  const r=await res.json().catch(()=>({code:'HTTP_'+res.status}));
  if(r.code!==0){
   if(r.code===99991663||r.code===99991661)this.token=null;   // token expired or invalid
   throw new FeishuError('FEISHU_'+r.code,r.msg);
  }
  return r.data||{};
 }
 async sendCard(chatId,card){
  const d=await this.call('POST','/im/v1/messages?receive_id_type=chat_id',{json:{receive_id:chatId,msg_type:'interactive',content:JSON.stringify(card)}});
  return d.message_id;
 }
 // Update a sent card in place (cards are sent with update_multi=true).
 async updateCard(messageId,card){
  await this.call('PATCH','/im/v1/messages/'+encodeURIComponent(messageId),{json:{content:JSON.stringify(card)}});
 }
 async replyCard(messageId,card){
  const d=await this.call('POST','/im/v1/messages/'+encodeURIComponent(messageId)+'/reply',{json:{msg_type:'interactive',content:JSON.stringify(card)}});
  return d.message_id;
 }
 async replyText(messageId,text){
  const d=await this.call('POST','/im/v1/messages/'+encodeURIComponent(messageId)+'/reply',{json:{msg_type:'text',content:JSON.stringify({text})}});
  return d.message_id;
 }
 async uploadImage(file){
  const stat=fs.statSync(file);
  if(stat.size>10*1024*1024)throw new FeishuError('FEISHU_IMAGE_TOO_LARGE');
  const form=new FormData();
  form.append('image_type','message');
  form.append('image',new Blob([fs.readFileSync(file)]),path.basename(file));
  const d=await this.call('POST','/im/v1/images',{form});
  return d.image_key;
 }
}

module.exports={Feishu,FeishuError};
