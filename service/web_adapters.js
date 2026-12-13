'use strict';
const fs=require('node:fs'),path=require('node:path');
const {XhsWebAdapter}=require('../adapters/xhs-web/adapter');const {DouyinWebAdapter}=require('../adapters/douyin-web/adapter');
const {parseProxySpec,normalizeProxyKey}=require('../adapters/xhs-web/proxy_bridge');
const XHS_OPERATIONS=['link.resolve','search.posts','profile.get','profile.posts','post.detail','post.comments','place.posts'];
const XHS_SORTS=['综合','最新','最多点赞','最多评论','最多收藏'];
const DEFAULT_WARMUP={daily_cap:60,hourly_cap:8,rate:{ops:['profile.get','profile.posts'],per_hour:8,spread:[0.4,1.6]},op_caps:{'search.posts':{daily:5,hourly:1,gap_min:[15,30]}}};

function loadXhsWebAccounts({env=process.env,baseDir=path.join(__dirname,'..')}={}){
 const rawPath=env.XHS_WEB_ACCOUNTS_FILE;
 if(rawPath===''||rawPath==='0'||rawPath==='none')return {require_distinct_proxy:true,warmup_defaults:DEFAULT_WARMUP,accounts:[]};
 const file=rawPath?path.resolve(rawPath):path.join(baseDir,'config','xhs-web-accounts.json');
 if(!fs.existsSync(file)){
  if(rawPath)throw Object.assign(Error('WEB_ACCOUNTS_CONFIG_MISSING'),{code:'WEB_ACCOUNTS_CONFIG_MISSING'});
  return {require_distinct_proxy:true,warmup_defaults:DEFAULT_WARMUP,accounts:[]};
 }
 const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
 return {
  require_distinct_proxy:cfg?.require_distinct_proxy!==false,
  warmup_defaults:cfg?.warmup_defaults||DEFAULT_WARMUP,
  accounts:Array.isArray(cfg?.accounts)?cfg.accounts:[],
 };
}

function xhsCapabilities(excludeSet){
 return XHS_OPERATIONS.filter(op=>!excludeSet.has(op)).map(operation=>({platform:'xiaohongshu',operation,...(operation==='search.posts'?{sorts:XHS_SORTS}:{})}));
}

function registerWebAdapters(store,{env=process.env,baseDir=path.join(__dirname,'..')}={}){
 const adapters=new Map();const enabled=x=>x==='true'||x==='1';
 if(enabled(env.CRAWLER_XHS_WEB_ENABLED)&&enabled(env.CRAWLER_DOUYIN_WEB_ENABLED)&&env.XHS_BROWSER_PROFILE&&env.DOUYIN_BROWSER_PROFILE&&path.resolve(env.XHS_BROWSER_PROFILE)===path.resolve(env.DOUYIN_BROWSER_PROFILE))throw Object.assign(Error('WEB_PROFILE_CONFLICT'),{code:'WEB_PROFILE_CONFLICT'});
 const specs=[['xiaohongshu','CRAWLER_XHS_WEB_ENABLED',XhsWebAdapter,XHS_OPERATIONS],['douyin','CRAWLER_DOUYIN_WEB_ENABLED',DouyinWebAdapter,['link.resolve','search.posts','profile.get','profile.posts','post.detail','post.comments']]];
 // e.g. CRAWLER_XHS_WEB_EXCLUDE=search.posts keeps those operations on phones only
 // (Web search drew most verification challenges).
 const excluded=platform=>new Set(String(env[platform==='xiaohongshu'?'CRAWLER_XHS_WEB_EXCLUDE':'CRAWLER_DOUYIN_WEB_EXCLUDE']||'').split(',').map(v=>v.trim()).filter(Boolean));
 const usedProfiles=new Set(),usedCookies=new Set(),usedProxies=new Set();
 for(const [platform,flag,Adapter,all] of specs){if(!enabled(env[flag]))continue;
  const operations=all.filter(operation=>!excluded(platform).has(operation));
  const id=platform==='xiaohongshu'?'web:xhs:default':'web:douyin:default';const capabilities=operations.map(operation=>({platform,operation,...(operation==='search.posts'?{sorts:platform==='xiaohongshu'?XHS_SORTS:['综合','最新','最多点赞']}: {})}));
  store.register({id,kind:'web',capabilities});
  adapters.set(id,platform==='xiaohongshu'?new Adapter({env,deviceId:id}):new Adapter({env}));
  if(platform==='xiaohongshu'){
   if(env.XHS_BROWSER_PROFILE)usedProfiles.add(path.resolve(env.XHS_BROWSER_PROFILE));
   if(env.COOKIES_PATH)usedCookies.add(path.resolve(env.COOKIES_PATH));
   if(String(env.XHS_PROXY||'').trim())usedProxies.add(normalizeProxyKey(env.XHS_PROXY));
  }else if(env.DOUYIN_BROWSER_PROFILE){
   usedProfiles.add(path.resolve(env.DOUYIN_BROWSER_PROFILE));
  }
 }
 // Additional XHS web account slots (web:xhs:acct2, acct3, ...) from config/xhs-web-accounts.json.
 if(enabled(env.CRAWLER_XHS_WEB_ENABLED)){
  const webCfg=loadXhsWebAccounts({env,baseDir});
  const baseExclude=excluded('xiaohongshu');
  for(const acct of webCfg.accounts){
   if(!acct||acct.enabled!==true)continue;
   const id=String(acct.id||'');
   if(!/^web:xhs:[a-z0-9_-]+$/.test(id)||id==='web:xhs:default')throw Object.assign(Error('INVALID_WEB_ACCOUNT_ID: '+id),{code:'INVALID_WEB_ACCOUNT_ID'});
   if(adapters.has(id))throw Object.assign(Error('DUPLICATE_WEB_ACCOUNT_ID: '+id),{code:'DUPLICATE_WEB_ACCOUNT_ID'});
   if(!acct.profile||!acct.cookies)throw Object.assign(Error('WEB_ACCOUNT_PATHS_REQUIRED: '+id),{code:'WEB_ACCOUNT_PATHS_REQUIRED'});
   const profilePath=path.resolve(baseDir,acct.profile),cookiesPath=path.resolve(baseDir,acct.cookies);
   if(usedProfiles.has(profilePath)||usedCookies.has(cookiesPath))throw Object.assign(Error('WEB_PROFILE_CONFLICT: '+id),{code:'WEB_PROFILE_CONFLICT'});
   const proxy=String(acct.proxy||'').trim();
   const requireDistinct=webCfg.require_distinct_proxy!==false&&acct.allow_shared_ip!==true;
   if(requireDistinct&&!proxy)throw Object.assign(Error('WEB_PROXY_REQUIRED: '+id),{code:'WEB_PROXY_REQUIRED'});
   if(proxy){
    parseProxySpec(proxy); // fail fast on invalid URL or unsupported authenticated SOCKS
    const key=normalizeProxyKey(proxy);
    if(requireDistinct&&usedProxies.has(key))throw Object.assign(Error('WEB_PROXY_DUPLICATE: '+id),{code:'WEB_PROXY_DUPLICATE'});
    usedProxies.add(key);
   }
   usedProfiles.add(profilePath);usedCookies.add(cookiesPath);
   fs.mkdirSync(profilePath,{recursive:true,mode:0o700});
   fs.mkdirSync(path.dirname(cookiesPath),{recursive:true,mode:0o700});
   const slotExclude=new Set([...baseExclude,...(Array.isArray(acct.exclude_ops)?acct.exclude_ops:[])]);
   const slotEnv={...env,XHS_BROWSER_PROFILE:profilePath,COOKIES_PATH:cookiesPath,XHS_PROXY:proxy};
   store.register({id,kind:'web',capabilities:xhsCapabilities(slotExclude)});
   adapters.set(id,new XhsWebAdapter({env:slotEnv,deviceId:id}));
  }
 }
 // Bilibili and YouTube: a logged-in browser profile signs in, the HTTP readers read with its cookies.
 const {MediaWebAdapter}=require('../adapters/media-web/adapter');
 const MEDIA_OPERATIONS=['link.resolve','search.posts','profile.get','profile.posts','post.detail','post.metrics','post.comments'];
 for(const [platform,flag,sorts] of [['bili','CRAWLER_BILI_WEB_ENABLED',['综合','最新','最多播放','最多收藏','最多弹幕']],['youtube','CRAWLER_YOUTUBE_WEB_ENABLED',['综合','最新']]]){
  if(!enabled(env[flag]))continue;const id=`web:${platform}:default`;
  store.register({id,kind:'web',capabilities:MEDIA_OPERATIONS.map(operation=>({platform,operation,...(operation==='search.posts'?{sorts}:{})}))});
  adapters.set(id,new MediaWebAdapter({env,platform}));
 }
 return adapters;
}
module.exports={registerWebAdapters,loadXhsWebAccounts,DEFAULT_WARMUP};
