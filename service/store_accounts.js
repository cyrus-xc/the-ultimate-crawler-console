'use strict';
// Part of the store: the platform accounts, and the device each one is on.
const {randomUUID} = require('node:crypto');
const {canonical,problem,identifier,PLATFORMS} = require('./contract');
const {parse}=require('./store_schema');
const ACCOUNT_AUTH_STATES = new Set(['valid','expiring','expired','verification_required','login_required','restricted','banned','anonymous','unknown']);
const withAccounts=Base=>class StoreAccounts extends Base {
  markAccountValid(deviceId,platform='xiaohongshu',at=this.now()) {
    if(!deviceId||!PLATFORMS.includes(platform))return;
    this.db.prepare("UPDATE accounts SET auth_state='valid',last_verified_at=?,updated_at=? WHERE device_id=? AND platform=?").run(at,at,deviceId,platform);
  }
  accounts({platform=null,deviceId=null}={}) {
    const clauses=[],params=[];
    if(platform){if(!PLATFORMS.includes(platform))throw problem('INVALID_PLATFORM',400);clauses.push('platform=?');params.push(platform);}
    if(deviceId){clauses.push('device_id=?');params.push(deviceId);}
    const where=clauses.length?' WHERE '+clauses.join(' AND '):'';
    return this.db.prepare(`SELECT * FROM accounts${where} ORDER BY platform,id`).all(...params)
      .map(({metadata_json,...a})=>({...a,metadata:parse(metadata_json)||{}}));
  }
  account(id) {
    if(!identifier(id))throw problem('INVALID_ACCOUNT_ID',400);
    const row=this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id);
    if(!row)throw problem('ACCOUNT_NOT_FOUND',404);
    const {metadata_json,...rest}=row;
    return {...rest,metadata:parse(metadata_json)||{}};
  }
  createAccount(input) {
    if(!input||typeof input!=='object'||Array.isArray(input))throw problem('INVALID_ACCOUNT',400);
    const allowed=new Set(['id','platform','handle','device_id','auth_state','proxy_url','last_verified_at','metadata']);
    if(Object.keys(input).some(k=>!allowed.has(k)))throw problem('INVALID_ACCOUNT',400);
    const id=input.id||`account:${input.platform||'unknown'}:${randomUUID().slice(0,8)}`;
    if(!identifier(id)||!PLATFORMS.includes(input.platform))throw problem('INVALID_ACCOUNT',400);
    const authState=input.auth_state??'unknown';
    if(!ACCOUNT_AUTH_STATES.has(authState))throw problem('INVALID_AUTH_STATE',400);
    if(input.handle!=null&&(typeof input.handle!=='string'||input.handle.length>256))throw problem('INVALID_ACCOUNT',400);
    if(input.proxy_url!=null&&(typeof input.proxy_url!=='string'||input.proxy_url.length>1024))throw problem('INVALID_ACCOUNT',400);
    if(input.last_verified_at!=null&&!Number.isSafeInteger(input.last_verified_at))throw problem('INVALID_ACCOUNT',400);
    const metadata=input.metadata??{};
    if(!metadata||typeof metadata!=='object'||Array.isArray(metadata))throw problem('INVALID_ACCOUNT',400);
    return this.tx(()=>{
      if(this.db.prepare('SELECT 1 FROM accounts WHERE id=?').get(id))throw problem('ACCOUNT_ALREADY_EXISTS',409);
      if(input.device_id!=null&&!this.db.prepare('SELECT 1 FROM devices WHERE id=?').get(input.device_id))throw problem('DEVICE_NOT_FOUND',404);
      const at=this.now();
      this.db.prepare(`INSERT INTO accounts(id,platform,handle,device_id,auth_state,proxy_url,last_verified_at,metadata_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id,input.platform,input.handle??null,input.device_id??null,authState,input.proxy_url??null,input.last_verified_at??null,canonical(metadata),at,at);
      this.event(null,'account.created',{account_id:id,platform:input.platform,device_id:input.device_id??null});
      return this.account(id);
    });
  }
  updateAccount(id,patch) {
    if(!patch||typeof patch!=='object'||Array.isArray(patch))throw problem('INVALID_ACCOUNT',400);
    const allowed=new Set(['handle','device_id','auth_state','proxy_url','last_verified_at','metadata']);
    if(!Object.keys(patch).length||Object.keys(patch).some(k=>!allowed.has(k)))throw problem('INVALID_ACCOUNT',400);
    return this.tx(()=>{
      const cur=this.account(id);
      if(patch.auth_state!==undefined&&!ACCOUNT_AUTH_STATES.has(patch.auth_state))throw problem('INVALID_AUTH_STATE',400);
      if(patch.handle!==undefined&&patch.handle!==null&&(typeof patch.handle!=='string'||patch.handle.length>256))throw problem('INVALID_ACCOUNT',400);
      if(patch.proxy_url!==undefined&&patch.proxy_url!==null&&(typeof patch.proxy_url!=='string'||patch.proxy_url.length>1024))throw problem('INVALID_ACCOUNT',400);
      if(patch.last_verified_at!==undefined&&patch.last_verified_at!==null&&!Number.isSafeInteger(patch.last_verified_at))throw problem('INVALID_ACCOUNT',400);
      if(patch.metadata!==undefined&&(!patch.metadata||typeof patch.metadata!=='object'||Array.isArray(patch.metadata)))throw problem('INVALID_ACCOUNT',400);
      if(patch.device_id!==undefined&&patch.device_id!==null&&!this.db.prepare('SELECT 1 FROM devices WHERE id=?').get(patch.device_id))throw problem('DEVICE_NOT_FOUND',404);
      const next={
        handle:patch.handle!==undefined?patch.handle:cur.handle,
        device_id:patch.device_id!==undefined?patch.device_id:cur.device_id,
        auth_state:patch.auth_state!==undefined?patch.auth_state:cur.auth_state,
        proxy_url:patch.proxy_url!==undefined?patch.proxy_url:cur.proxy_url,
        last_verified_at:patch.last_verified_at!==undefined?patch.last_verified_at:cur.last_verified_at,
        metadata:patch.metadata!==undefined?patch.metadata:cur.metadata,
      };
      const at=this.now();
      this.db.prepare(`UPDATE accounts SET handle=?,device_id=?,auth_state=?,proxy_url=?,last_verified_at=?,metadata_json=?,updated_at=? WHERE id=?`)
        .run(next.handle,next.device_id,next.auth_state,next.proxy_url,next.last_verified_at,canonical(next.metadata),at,id);
      this.event(null,'account.updated',{account_id:id,fields:Object.keys(patch).sort()});
      return this.account(id);
    });
  }
};

module.exports={withAccounts};
