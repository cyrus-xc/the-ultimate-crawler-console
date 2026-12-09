'use strict';
// Logged-in Bilibili / YouTube web device. A private Chromium profile (browser_worker.py)
// signs in and hands over its cookies; the existing HTTP readers do the reading with them.
const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const {spawn}=require('node:child_process');const {createInterface}=require('node:readline');
const {BiliAdapter}=require('../bili/adapter');const {YouTubeAdapter}=require('../youtube/adapter');
const fail=(code,scope='device')=>Object.assign(new Error(code),{code,scope});
const PROFILE_ENV={bili:'BILI_BROWSER_PROFILE',youtube:'YOUTUBE_BROWSER_PROFILE'};

class MediaWebAdapter{
 constructor({env=process.env,platform,spawnProcess=spawn,reader=null}={}){
  if(!PROFILE_ENV[platform])throw fail('UNSUPPORTED_PLATFORM');
  this.platform=platform;this.env={...env};this.spawnProcess=spawnProcess;this.session=null;this.queue=Promise.resolve();
  this.profile=env[PROFILE_ENV[platform]]||path.join(env.CRAWLER_RUNTIME_DIR||path.resolve(__dirname,'../../runtime'),platform,'profile');
  this.reader=reader||(platform==='bili'?new BiliAdapter({env}):new YouTubeAdapter({env}));
  this.version=`${platform}-web-v1`;
 }
 ensure(){
  if(this.session&&!this.session.exited)return this.session;
  const child=this.spawnProcess(this.env.CRAWLER_PYTHON||'python3',['-u',path.join(__dirname,'browser_worker.py')],
   {env:{...this.env,MEDIA_WEB_PLATFORM:this.platform,MEDIA_WEB_PROFILE:this.profile},stdio:['pipe','pipe','ignore'],detached:process.platform!=='win32'});
  const session={child,exited:false,lines:createInterface({input:child.stdout,crlfDelay:Infinity})};
  session.iterator=session.lines[Symbol.asyncIterator]();
  session.closed=new Promise(resolve=>{const done=()=>{session.exited=true;resolve();};child.once('error',done);child.once('close',done);});
  this.session=session;return session;
 }
 // One browser action at a time; each answer is one line.
 call(action){
  const run=async()=>{const s=this.ensure();s.child.stdin.write(JSON.stringify({action})+'\n');
   const {value,done}=await s.iterator.next();if(done)throw fail('BROWSER_WORKER_EXITED');
   let answer;try{answer=JSON.parse(value);}catch{throw fail('BROWSER_WORKER_PROTOCOL');}
   if(!answer.ok)throw fail(answer.code||'BROWSER_FAILED',answer.scope||'device');return answer.result;};
  const next=this.queue.then(run,run);this.queue=next.catch(()=>{});return next;
 }
 async execute(ctx){
  ctx.guard();const {authenticated,cookies}=await ctx.input(()=>this.call('cookies'));
  if(!authenticated)throw fail('LOGIN_REQUIRED','platform');
  this.reader.setCookies(cookies);
  return this.reader.execute(ctx);
 }
 async desktop({guard=()=>{}}={}){guard();return this.call('desktop');}
 async loginQr({guard=()=>{}}={}){guard();return this.call('login_qr');}
 async resume({guard=()=>{}}={}){guard();const {authenticated}=await this.call('status');if(!authenticated)throw fail('LOGIN_REQUIRED','platform');return {authenticated:true};}
 async close(){const s=this.session;if(!s)return;this.session=null;await this.reader.close?.();if(!s.exited){try{s.child.stdin.write('{"action":"close"}\n');}catch{}
  const timer=setTimeout(()=>{try{if(process.platform!=='win32')process.kill(-s.child.pid,'SIGKILL');else s.child.kill('SIGKILL');}catch{}},8000);await s.closed;clearTimeout(timer);}s.lines.close();}
}
// Netscape cookie file for yt-dlp, private to this process.
function writeCookieFile(cookies,dir){
 fs.mkdirSync(dir,{recursive:true,mode:0o700});const file=path.join(dir,'cookies.txt');
 const lines=['# Netscape HTTP Cookie File',...cookies.map(c=>[c.domain,c.domain.startsWith('.')?'TRUE':'FALSE',c.path||'/',c.secure?'TRUE':'FALSE',Math.max(0,Math.floor(c.expires>0?c.expires:0)),c.name,c.value].join('\t'))];
 fs.writeFileSync(file,lines.join('\n')+'\n',{mode:0o600});return file;
}
module.exports={MediaWebAdapter,writeCookieFile,PROFILE_ENV,tmpCookieDir:platform=>fs.mkdtempSync(path.join(os.tmpdir(),`crawler-${platform}-`))};
