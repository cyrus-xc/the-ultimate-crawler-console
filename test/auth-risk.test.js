'use strict';
// One list of the words and codes with which a platform refuses us, read by the adapters, the service and the watcher.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const risk=require('../service/auth_risk');
const {codesOf}=require('../service/outage_codes');
const {DETECTION}=require('../tools/watcher/common');
const {meaningOf}=require('../tools/watcher/facts');
const triage=require('../tools/watcher/vision_triage');
const {XhsSocial}=require('../adapters/xhs-phone/social');
const {browseFeed}=require('../adapters/xhs-phone/warmup');
const {AndroidAdb}=require('../android/android_adb');
const {AndroidAdb:DouyinAdb}=require('../adapters/douyin-phone/android_adb');
const node=(text,extra={})=>({text,'content-desc':'',package:'com.xingin.xhs',class:'android.widget.TextView',center:[540,900],width:400,height:80,...extra});

// What XHS has shown us, or shows by its own strings, when it refuses the account. Every reader of the App must stop on each.
const DENIED=['访问已被限制','检测到异常访问，请稍后再试','安全验证','请输入验证码','请先登录','账号已退出登录','Access restricted','Access is restricted','unusual activity detected',
 'Security Restrictions','Security verification','Account abnormal. Switch account and retry.','Switch account','Verification code','Verification required','Please log in','You have been logged out'];
// Not a refusal by itself between other people's notes, but nothing is tapped away with one of these in sight.
const NO_TAP=['安全限制','拖动滑块完成拼图','手机号登录','访问受限制','账号违规','您的账号存在异常','操作过于频繁','slide to verify','Security check','Complete the captcha','Log in to continue','Please sign in','Account suspended','Your account has been temporarily restricted','보안 인증'];

test('every reader of the XHS App stops on every wording of a refusal, and none of them taps',async()=>{
 for(const text of DENIED){
  const nodes=[node('返回'),node(text),node('Got it',{clickable:'true'})],taps=[];
  const adb={serial:'s',ui:async()=>nodes,tap:async n=>taps.push(n),shell:async(...a)=>{if(a[0]==='input')taps.push(a);},wait:async()=>{},logIncident(){}};
  const social=new XhsSocial(adb,{guard(){},nav:{ui:async()=>nodes}});
  await assert.rejects(social.ui(),{code:'XHS_ACCESS_RESTRICTED',scope:'platform'},text);
  // Browsing had a shorter copy of the list: "Switch account" or "Access restricted" did not stop it.
  const quiet={...adb,ui:async()=>nodes.slice(0,2)};
  await assert.rejects(browseFeed(quiet,{guard(){},dwell:async()=>{},random:()=>.5}),{code:'XHS_ACCESS_RESTRICTED'},text);
  assert.equal(risk.hasAuthOrRiskNode(nodes),true,text);assert.equal(risk.tapBlock(nodes),'auth_or_risk_node',text);
  assert.deepEqual(taps,[],text);
 }
 for(const text of NO_TAP){assert.equal(risk.hasAuthOrRiskNode([node(text)]),true,text);assert.equal(risk.deniedIn([node(text)]),false,text);}
});

test('a notice about another account, and a note whose title has such words, stop nobody',()=>{
 for(const text of ['该账号因违反社区规范已被禁言','对方账号已被封禁','笔记,忘记登录密码怎么办,来自小王,12赞','Note, Account suspended? Read this, from Kim, 3 likes'])
  assert.equal(risk.hasAuthOrRiskNode([node(text)]),false,text);
 assert.equal(risk.tapBlock([node('笔记,忘记登录密码怎么办,来自小王,12赞')]),null);
 assert.equal(risk.tapBlock([]),'screen_unreadable');
});

test('both phone transports name a login or verification page with the same words',async()=>{
 const page=text=>`<node text="${text}" class="android.widget.TextView" bounds="[0,0][100,100]"/>`;
 for(const text of ['安全验证','请输入验证码','请先登录','登录后查看更多','账号下线提示','Sign in','Log in','Verification code','로그인','보안 인증','인증 코드']){
  assert.ok(risk.VERIFICATION_TEXT.test(text)!==risk.LOGIN_TEXT.test(text),`${text} is one of the two`);
  for(const Adb of [AndroidAdb,DouyinAdb]){
   const adb=new Adb('s',{execute:async(_,args)=>({stdout:args.join(' ').includes('uiautomator')?'UI hierchary dumped to: /sdcard/x.xml':page(text)})});adb.wait=async()=>{};
   await assert.rejects(adb.ui(),{code:'ACCOUNT_REQUIRED'},text);
  }
 }
});

test('the names of the codes: one list, and the web crawlers\' own names are still recognised',()=>{
 assert.deepEqual([...DETECTION].sort(),[...codesOf('auth','verification','restriction','risk'),'UI_BLOCKED_BY_OVERLAY'].sort());
 for(const code of ['LOGIN_OR_VERIFICATION_REQUIRED','XHS_ACCESS_RESTRICTED','CRAWLER_RELOGIN_REQUIRED','ACCOUNT_REQUIRED','AUTH_REQUIRED','DOUYIN_CAPTCHA_SHOWN','USER_BANNED'])assert.ok(risk.isAuthCode(code),code);
 for(const code of ['CRAWLER_TIMEOUT','UI_BLOCKED_BY_OVERLAY','RATE_LIMITED','NO_AVAILABLE_DEVICE',null,undefined,''])assert.equal(risk.isAuthCode(code),false,String(code));
 assert.deepEqual(['LOGIN_OR_VERIFICATION_REQUIRED','CRAWLER_RELOGIN_REQUIRED','XHS_ACCESS_RESTRICTED','CRAWLER_TIMEOUT'].map(risk.authStateOf),['verification_required','expired','restricted',null]);
 assert.deepEqual(['LOGIN_REQUIRED','APP_VERSION_MISMATCH','XHS_NOTE_IDS_ALTERED','UI_BLOCKED_BY_OVERLAY'].map(risk.stopsPhonePlatform),[true,true,false,false]);
 // What the watcher reports it must be able to explain.
 for(const code of DETECTION)assert.ok(meaningOf(code,'web:xhs:default'),`${code} has a meaning`);
});

test('nobody keeps a copy of the words: they are written in service/auth_risk.js only',()=>{
 const root=path.join(__dirname,'..'),copies=[];
 // Douyin's own check page and the QR login tool look for other pages than these.
 const own=new Set(['service/auth_risk.js','adapters/douyin-phone/harvest.js','tools/phone_web_login.js']);
 const walk=d=>{for(const e of fs.readdirSync(path.join(root,d),{withFileTypes:true})){const p=d+'/'+e.name;if(e.isDirectory()){if(e.name!=='node_modules')walk(p);}
  else if(/\.js$/.test(e.name)&&!own.has(p)&&/\/[^/\n]*(?:验证码|安全验证)[^/\n]*\|[^/\n]*\/i?/.test(fs.readFileSync(path.join(root,p),'utf8')))copies.push(p);}};
 for(const d of ['service','adapters','tools','android'])walk(d);
 assert.deepEqual(copies,[]);
 assert.equal(triage.hasAuthOrRiskNode,risk.hasAuthOrRiskNode);assert.equal(triage.tapBlock,risk.tapBlock);
});
