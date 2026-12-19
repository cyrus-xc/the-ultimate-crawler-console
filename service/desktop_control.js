'use strict';
const net=require('node:net');
const {WebSocketServer}=require('ws');
const {timingSafeEqual}=require('node:crypto');
const {DEFAULT_EXTERNAL_LEASE_IDLE_MS,parseExternalIdleTimeoutMs}=require('./store');

// RFC 6143 RFB Client-to-Server message classifier:
// Passive screen polling (FramebufferUpdateRequest=3, SetPixelFormat=0, SetEncodings=2,
// EnableContinuousUpdates=150, ClientFence=248, SetDesktopSize=251) and handshake frames
// do NOT count as human activity. Only real user input (KeyEvent=4, PointerEvent=5,
// ClientCutText=6, QEMU ExtendedKeyEvent=255/0) resets the idle clock.
function isRfbUserActivity(data){
 const buf=Buffer.isBuffer(data)?data:Buffer.from(data);
 if(buf.length<=1)return false;
 if(buf.length>=4&&buf[0]===0x52&&buf[1]===0x46&&buf[2]===0x42&&buf[3]===0x20)return false;
 let off=0;
 while(off<buf.length){
  const type=buf[off];
  if(type===4)return off+8<=buf.length;
  if(type===5)return off+6<=buf.length;
  if(type===6)return off+8<=buf.length;
  if(type===0){if(off+20>buf.length)return false;off+=20;continue;}
  if(type===2){if(off+4>buf.length)return false;const sz=4+4*buf.readUInt16BE(off+2);if(off+sz>buf.length)return false;off+=sz;continue;}
  if(type===3){if(off+10>buf.length)return false;off+=10;continue;}
  if(type===150){if(off+10>buf.length)return false;off+=10;continue;}
  if(type===248){if(off+9>buf.length)return false;const sz=9+buf[off+8];if(off+sz>buf.length)return false;off+=sz;continue;}
  if(type===251){if(off+8>buf.length)return false;const sz=8+16*buf[off+6];if(off+sz>buf.length)return false;off+=sz;continue;}
  if(type===255)return off+12<=buf.length&&buf[off+1]===0;
  return false;
 }
 return false;
}

class DesktopControl {
 constructor(store,{token,port=15910,scope='pipeline',idleTimeoutMs,onIdleTimeout=null,env=process.env}={}){
  this.store=store;this.token=token;this.port=port;this.scope=scope;
  const fallback=store.externalIdleTimeoutMs??DEFAULT_EXTERNAL_LEASE_IDLE_MS;
  this.idleTimeoutMs=idleTimeoutMs!==undefined?idleTimeoutMs:parseExternalIdleTimeoutMs(env?.DESKTOP_CONTROL_IDLE_MS??env?.EXTERNAL_LEASE_IDLE_TIMEOUT_MS,fallback);
  this.onIdleTimeout=onIdleTimeout;this.server=null;
  this.active=null;this.retired=new Map();this.closing=false;
 }
 assert(leases){
  if(this.closing)throw Error('DESKTOP_CLOSED');
  if(leases.some(l=>this.retired.get(l.device_id)===l.token))throw Error('CONTROL_LEASE_RELEASED');
  const web=this.store.devices().filter(d=>d.kind==='web');
  if(!web.length||web.some(d=>!leases.some(l=>l.device_id===d.id)))throw Error('ALL_WEB_LEASES_REQUIRED');
  for(const lease of leases){const row=this.store.assertLease(lease,{externalOnly:true});if(!row.owner.startsWith('external:'+this.scope+':'))throw Error('LEASE_NOT_OWNED');const d=web.find(d=>d.id===lease.device_id);if(!d||d.quarantined)throw Error('DEVICE_UNAVAILABLE');}
 }
 touchByLease(lease,{userInput=false}={}){
  const active=this.active;
  if(!active||active.stopping||!lease)return false;
  if(!active.leases.some(l=>l.token===lease.token&&l.generation===lease.generation))return false;
  active.lastActivityAt=this.store.now();
  for(const l of active.leases){try{this.store.recordExternalActivity(l,{userInput});}catch{}}
  return true;
 }
 async releaseIdleLeases(leases,idleMs){
  if(this.onIdleTimeout){await this.onIdleTimeout(leases,{reason:'IDLE_TIMEOUT',idleMs});return;}
  if(this.server?.releaseExternalLease){
   await Promise.allSettled(leases.map(l=>this.server.releaseExternalLease(l,{reason:'IDLE_TIMEOUT',idleMs})));
   return;
  }
  for(const l of leases){try{this.store.releaseExternal(l,{reason:'IDLE_TIMEOUT',idleMs});}catch{}}
 }
 attach(server){
  this.server=server;
  server.retireDesktopControl=(lease,opts)=>this.retire(lease,opts);
  server.touchDesktopControl=(lease,opts)=>this.touchByLease(lease,opts);
  this.wss=new WebSocketServer({noServer:true,maxPayload:1024*1024,handleProtocols:p=>p.has('binary')?'binary':false});
  server.on('upgrade',(req,socket,head)=>{
   if(req.url!=='/v1/desktop/socket')return socket.destroy();
   let leases;try{const actual=Buffer.from(req.headers.authorization||''),expected=Buffer.from('Bearer '+this.token);if(actual.length!==expected.length||!timingSafeEqual(actual,expected)||req.headers.origin||this.active)throw Error();leases=JSON.parse(req.headers['x-crawler-leases']);if(!Array.isArray(leases))throw Error();this.assert(leases);}catch{return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');}
   this.wss.handleUpgrade(req,socket,head,ws=>{
    const tcp=net.connect({host:'127.0.0.1',port:this.port});
    let initialAct=0;
    for(const l of leases){const act=this.store.leaseActivity?.(l.token);if(act&&Number.isFinite(act.last_activity_at)&&act.last_activity_at>initialAct)initialAct=act.last_activity_at;}
    const active={ws,tcp,leases,stopping:false,lastActivityAt:initialAct||this.store.now()};this.active=active;
    const tcpClosed=new Promise(resolve=>tcp.once('close',resolve));
    const wsClosed=new Promise(resolve=>ws.once('close',resolve));
    let timer;
    const close=({code=null,reason=null}={})=>{
     if(active.stopping)return active.drained;
     active.stopping=true;clearInterval(timer);
     active.drained=Promise.all([tcpClosed,wsClosed]).then(()=>{if(this.active===active)this.active=null;});
     tcp.destroy();
     if(code&&ws.readyState===1){
      try{ws.close(code,reason||'');}catch{ws.terminate();}
      const fallback=setTimeout(()=>{if(ws.readyState!==3)ws.terminate();},250);fallback.unref();
     }else ws.terminate();
     return active.drained;
    };
    active.close=close;
    const latestActivity=()=>{
     let latest=active.lastActivityAt;
     for(const l of leases){const act=this.store.leaseActivity?.(l.token);if(act&&Number.isFinite(act.last_activity_at)&&act.last_activity_at>latest)latest=act.last_activity_at;}
     return latest;
    };
    timer=setInterval(()=>{
     if(active.stopping)return;
     const now=this.store.now();
     const lastAct=latestActivity();
     if(this.idleTimeoutMs>0&&(now-lastAct)>=this.idleTimeoutMs){
      const idleMs=Math.max(0,now-lastAct);
      for(const l of leases)this.retired.set(l.device_id,l.token);
      close({code:4008,reason:'IDLE_TIMEOUT'}).then(()=>this.releaseIdleLeases(leases,idleMs)).catch(()=>{});
      return;
     }
     try{this.assert(leases);}catch{for(const l of leases)this.store.quarantine(l.device_id,'CONTROL_LEASE_LOST');close();}
    },100);timer.unref();
    tcp.on('data',data=>{if(!active.stopping&&ws.readyState===1&&ws.bufferedAmount<8*1024*1024)ws.send(data);else close();});tcp.on('error',()=>close());tcp.on('close',()=>close());
    ws.on('message',(data,binary)=>{try{if(active.stopping)return;this.assert(leases);if(!binary||tcp.writableLength>1024*1024)throw Error();if(isRfbUserActivity(data)){active.lastActivityAt=this.store.now();for(const l of leases){try{this.store.recordExternalActivity(l,{userInput:true});}catch{}}}tcp.write(data);}catch{close();}});ws.on('close',()=>close());ws.on('error',()=>close());
   });
  });
 }
 async retire(lease,{reason=null}={}){
  this.retired.set(lease.device_id,lease.token);
  const active=this.active;
  if(active?.leases.some(l=>l.token===lease.token&&l.generation===lease.generation)){
   if(reason==='IDLE_TIMEOUT'){
    for(const l of active.leases)this.retired.set(l.device_id,l.token);
    await active.close({code:4008,reason:'IDLE_TIMEOUT'});
   }else{
    await active.close();
   }
  }
 }
 async close(){this.closing=true;await this.active?.close();if(this.wss)await new Promise(r=>this.wss.close(r));}
}
module.exports={DesktopControl,isRfbUserActivity};
