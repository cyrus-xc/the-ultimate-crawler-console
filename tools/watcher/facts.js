'use strict';
// Code-computed facts for one crawler interruption. The local model is asked
// only to pick among the causes these facts support, or "unknown"; the
// confidence and the value to review are decided here, never by the model.
// (Until 12-05 the model got raw JSON and had to name one trigger and one
// pacing value every time, so it always produced both, evidence or not.)
const {summarize,HUMAN_BASELINE}=require('./guard');
const {devicePlatform}=require('./behavior_planner');
const {codesOf}=require('../../service/outage_codes');
const {PLATFORM_SIGNALS}=require('../../service/auth_risk');

const MIN=60000;
const SITES={xiaohongshu:['XHS','Xiaohongshu'],douyin:['Douyin','Douyin'],bili:['Bilibili','Bilibili'],youtube:['YouTube','YouTube']};
// Which platform and surface an incident is about. Without a device id: an XHS phone, as before.
function deviceContext(device){
 const id=String(device||'android:'),[site,siteName]=SITES[devicePlatform(id)]||['The platform','unknown-platform'];
 return {id,site,siteName,surface:id.startsWith('android:')?'phone':id.startsWith('headless:')?'headless':'web'};
}
// Codes any platform can raise: worded for the platform of the device that hit them.
const SITE_MEANING={
 VERIFICATION_REQUIRED:s=>`${s} showed a verification (slider or captcha) screen: a platform signal about the account or device.`,
 CRAWLER_VERIFICATION_REQUIRED:s=>`${s} showed a verification screen: a platform signal about the account or device.`,
 LOGIN_OR_VERIFICATION_REQUIRED:s=>`${s} asked to log in or verify: a platform signal, or an expired session.`,
 CRAWLER_ACCESS_RESTRICTED:s=>`${s} restricted access: a platform signal.`,
 ACCESS_RESTRICTED:s=>`${s} restricted access: a platform signal.`,
 CRAWLER_ACCESS_UNAVAILABLE:s=>`The ${s} web crawler could not open a target card/page (often ${s==='XHS'?'missing xsec_token or deleted post':'a deleted or private post'}), not a login/captcha signal.`,
};
// What each code means, in the words Feishu readers need (XHS wording; meaningOf words it per device).
const GLOSSARY={
 ...Object.fromEntries(Object.entries(SITE_MEANING).map(([code,text])=>[code,text('XHS')])),
 LOGIN_REQUIRED:'The account was logged out (session expired or revoked).',
 XHS_ACCESS_RESTRICTED:'XHS restricted access to a page or the account: a platform signal.',
 XHS_NOTE_IDS_ALTERED:'XHS sent this phone a list with altered note ids: a platform signal that it distrusts the account or device. The list was not used, and the phone rests.',
 PHONE_CAPTCHA:'A captcha appeared on the phone: a platform signal.',
 UI_BLOCKED_BY_OVERLAY:'Something covered the XHS screen (an XHS prompt or an Android dialog).',
 UI_BLOCKED:'The phone saw the screen stop responding to scrolling; an overlay is named when one was seen.',
 XHS_NOTICE:'XHS showed a notice the phone dismissed (rules reminder, update, activity); usually informational.',
 SEARCH_NEXT_PAGE_UNAVAILABLE:'A search result list stopped loading more results (page 2 or later never came).',
 PHONE_PAGE_RESPONSE_UNOBSERVED:'The phone scrolled but no new page of data arrived.',
 PHONE_FIRST_PAGE_UNOBSERVED:'A profile or search opened but its first page of data never arrived.',
 QUICK_FILTER_RESET_UNAVAILABLE:'Our adapter did not find the search filter reset control: our UI miss, not a platform signal.',
 FILTER_RESET_UNAVAILABLE:'Our adapter did not find a filter control: our UI miss.',
 APP_MAIN_PROCESS_MISMATCH:'The XHS App had restarted under us at attachment: our side, not a platform signal.',
 OBSERVER_START_TIMEOUT:'The local Frida observer host timed out during attachment: our side, not a platform signal.',
 OBSERVER_ATTACH_FAILED:'The local Frida observer failed to attach to the XHS App process: our side, not a platform signal.',
 OBSERVER_DETACHED:'Our screen observer stopped: our side.',
 OBSERVER_LINK_LOST:'The link to our screen observer was cut (USB, or our own process on this computer) while the App kept running: our side, not a platform signal.',
 PHONE_LOCKED:'The phone was behind its lock screen, which only a person can open: our side, not a platform signal.',
 CLIPBOARD_PORT_BUSY:'The host clipboard helper port was temporarily busy: our side, not a platform signal.',
 RATE_LIMITED:'The platform rate-limited requests on this device; back off instead of retrying immediately.',
 PLATFORM_RATE_LIMITED:'The platform rate-limited requests on this device; back off instead of retrying immediately.',
 CRAWLER_TIMEOUT:'A page or API read exceeded its timeout without completing.',
 ACCOUNT_LOGIN_EXPIRED:'The logged-in platform account session expired; human re-login required.',
 LOGIN_EXPIRED:'The logged-in platform account session expired; human re-login required.',
 CRAWLER_RELOGIN_REQUIRED:'The XHS web session was logged out: a person has to scan its QR code again.',
 ACCOUNT_REQUIRED:'The App on the phone shows a login or verification page.',
 AUTH_REQUIRED:'The platform refused the read without a login.',
 XHS_ACCOUNT_RESTRICTED:'XHS account risk restriction (HTTP 461 / biz_code 300011 / security restriction screen): platform risk control, NOT logged out or re-login needed — wait out clean rest and canary-verify before resuming.',
 DOUYIN_WORKER_PROTOCOL:'The Douyin web worker wrote unexpected output on its protocol stream; transient worker glitch, auto-recoverable.',
 DOUYIN_READ_FAILED:'The Douyin web worker failed a read cleanly without a platform verification/login wall; transient worker glitch, auto-recoverable.',
 IP_COLLISION:'Two or more fleet phones share the same exit IP, proxy relay endpoint, or direct-Wi-Fi egress group: high cross-account correlation risk.',
 ASN_COLLISION:'Two or more active fleet phones share the same carrier ASN: moderate carrier correlation warning.',
};
const meaningOf=(code,device)=>SITE_MEANING[code]?.(deviceContext(device).site)??GLOSSARY[code]??null;
const STALL_CODES=new Set(['SEARCH_NEXT_PAGE_UNAVAILABLE','PHONE_PAGE_RESPONSE_UNOBSERVED']);
const SEARCH_OPS=new Set(['search.posts','place.search']);
// Labels of an ordinary search result page (tabs), in both XHS builds.
const RESULT_PAGE=/^(?:Top|Latest|Nearby|综合|最新|附近|最热)$/;
// The value a person would review for each cause; null when nothing in our
// pacing explains it.
const REVIEW={
 search_burst:'android.op_caps.search.posts.gap_min (minutes between searches)',
 deep_search_swipe_burst:'android.op_caps.search.posts (hourly/gap_min: space deep phone searches to avoid swipe bursts)',
 stalled_pages:'android.op_caps.search.posts.rest_after.min (rest after a stalled page)',
 fast_gestures:'adapter scroll rhythm (adapters/xhs-phone/navigation.js swipe/read waits)',
 link_burst:'android.rate.per_hour (profile reads an hour)',
 no_break:'android.burst / android.break_s (items before a break, break length)',
 long_day:'devices.<id>.daily_cap',
 discovery_bypass:'service/discovery_sessions.js (enforce pacer sleep/brake gate on discovery sessions)',
 repeat_trust_signal:'config/pacing.json devices.<id> recovery caps & independent device IP',
 crawl_only_account:'PHONE_ACTIVITY / config/activity.json (enable organic follow/post & higher searchShare)',
 profile_burst_6h:'config/pacing.json (android.speed.max, android.rate.per_hour, preferredDevices web routing)',
 dm_crawl_overlap:'config/activity.json (dm_crawl_cooldown_min & daily DM cap)',
 recent_fast_input:'adapters/xhs-phone/navigation.js (swipe/overshoot waits triggered guard FAST_INPUT)',
 target_profile_restricted:'adapters/xhs-phone/social.js restriction check (tell a restricted target profile from our own account)',
 shared_exit_ip:'config/phone-proxies.json (dedicate a unique exit IP/relay/ASN per phone)',
 session_expiry:null,notice_only:null,our_ui_miss:null,
};
const RESTRICTED=codesOf('restriction'),LOGGED_OUT=codesOf('auth');
// XHS words a notice about another user as "that account", and one about us as "your account".
const TARGET_NOTICE=/^(?:该(?:账号|帐号|用户)|this (?:account|user)\b)/i;
// REVIEW is worded for phones; a web device has its own pacing section and no phone activity.
function reviewOf(cause,device){
 const base=REVIEW[cause]??null,{id,site,surface}=deviceContext(device);
 if(!base||surface==='phone')return base;
 if(cause==='crawl_only_account')return site==='XHS'
  ?`config/activity.json devices.${id} (web follow/post & higher searchShare)`
  :`config/pacing.json ${surface}.devices.${id} (profile.posts vs search.posts mix; no follow/post activity is configured for ${site} ${surface})`;
 if(cause==='deep_search_swipe_burst')return `${surface}.devices.${id}.op_caps.search.posts (hourly/gap_min: space deep searches)`;
 if(cause==='fast_gestures'||cause==='recent_fast_input')return `${site} ${surface} adapter scroll rhythm`;
 return base.replaceAll('android.',`${surface}.`).replaceAll('devices.<id>',`devices.${id}`);
}

const median=values=>{if(!values.length)return null;const s=[...values].sort((a,b)=>a-b);return s[Math.floor((s.length-1)/2)];};
const r1=x=>x===null?null:Math.round(x*10)/10;

// Follows, DMs and posts are not queue attempts, so a failure there used to reach the model with
// no operation, target or screen (OPPO #185, 12-22). `activities` are the device's rows around the
// failure, `inputs` its input-log rows: they name what ran, on whom, and what the screen said.
function enrichIncident(incident,{activities=[],inputs=[]}={}){
 const json=text=>{try{return JSON.parse(text)||{};}catch{return {};}};
 const near=activities.map(a=>({...a,payload:json(a.payload),result:json(a.result)}))
  .filter(a=>a.state==='failed'&&Math.abs(a.done_at-incident.at)<=2*MIN)
  .sort((a,b)=>(b.result.code===incident.code)-(a.result.code===incident.code)||Math.abs(a.done_at-incident.at)-Math.abs(b.done_at-incident.at));
 const kindOf=op=>/^activity\./.test(op||'')?op.slice(9):null;
 const row=near.find(a=>a.result.code===incident.code&&(!incident.op||kindOf(incident.op)===a.kind))||null;
 const labelled=inputs.filter(e=>(e.ui_labels||e.labels)?.length&&Math.abs(e.at-incident.at)<=5*MIN)
  .sort((a,b)=>(b.code===incident.code)-(a.code===incident.code)||Math.abs(a.at-incident.at)-Math.abs(b.at-incident.at))[0];
 const labels=incident.labels?.length?incident.labels:labelled?(labelled.ui_labels||labelled.labels):row?.result.detail?[String(row.result.detail)]:incident.labels;
 return {...incident,op:incident.op||(row?`activity.${row.kind}`:undefined),labels,
  activity:row?{id:row.id,kind:row.kind,target:String(row.payload.nickname||row.payload.title||row.payload.user_id||'').slice(0,60)||null,detail:row.result.detail?String(row.result.detail).slice(0,160):null}:null,
  input_tail:inputs.filter(e=>e.at<=incident.at+MIN).slice(-6).map(e=>({s_before:Math.round((incident.at-e.at)/1000),kind:e.kind,...(e.target||e.package||e.code?{on:String(e.target||e.package||e.code).slice(0,60)}:{})}))};
}

// incident: {code, op, overlay, labels, activity, input_tail, vision}; seq: watcher.sequence(); inputs: raw
// input-log rows of the 30 min before; ctx: {searchGapMin, dailyCap, countToday}.
function incidentFacts(incident,seq,inputs,ctx={}){
 const code=incident.code,items=seq.items||[],where=deviceContext(incident.device),meaning=meaningOf(code,incident.device);
 const before=items.filter(i=>i.t<=60);
 const searches=before.filter(i=>SEARCH_OPS.has(i.op)).map(i=>i.t).sort((a,b)=>a-b);
 const searchGaps=[];for(let i=1;i<searches.length;i++)searchGaps.push((searches[i]-searches[i-1])/60);
 const stalls=before.filter(i=>STALL_CODES.has(i.code)).length;
 const s=summarize(inputs,[],{from:0,to:30*MIN});
 const swipes=inputs.filter(e=>e.kind==='swipe').map(e=>e.at).sort((a,b)=>a-b);
 let swipesMaxMin=0;for(let i=0,j=0;i<swipes.length;i++){while(swipes[i]-swipes[j]>=MIN)j++;swipesMaxMin=Math.max(swipesMaxMin,i-j+1);}
 const gapsS=seq.gaps_s||[];
 const longestGapMin=gapsS.length?r1(Math.max(...gapsS)/60):null;
 const resultPage=(incident.labels||[]).some(l=>RESULT_PAGE.test(String(l).trim()));
 const facts={
  code,platform:where.siteName,surface:where.surface,meaning,platform_signal:PLATFORM_SIGNALS.has(code),op:incident.op||null,
  items_30min:before.length,failed_30min:before.filter(i=>i.state==='failed').length,
  searches_30min:searches.length,closest_searches_min:searchGaps.length?r1(Math.min(...searchGaps)):null,
  search_gap_rule_min:ctx.searchGapMin??null,stalled_pages_30min:stalls,
  swipes_30min:swipes.length,swipes_max_per_min:swipesMaxMin,
  gesture_gap_median_s:s.gap_median_s,gesture_gap_p10_s:s.gap_p10_s,gestures_30min:s.actions,
  deep_links_max_10min:s.open_link_max_10min,
  item_gap_median_s:median(gapsS),longest_pause_min:longestGapMin,
  items_today:ctx.countToday??null,daily_cap:ctx.dailyCap??null,
  overlay_seen:incident.overlay||null,screen_is_result_list:resultPage,filter_sheet_open:!!incident.panel,
  discovery_trust_signals_48h:ctx.discoveryTrustSignals48h??0,
  discovery_bypass_48h:ctx.discoveryBypass48h??0,
  trust_signals_48h:ctx.trustSignals48h??0,
  social_activities_7d:ctx.socialActivities7d??null,
  profile_posts_share_3d:ctx.profilePostsShare3d??null,
  profile_posts_6h:ctx.profilePosts6h??0,
  open_links_6h:ctx.openLinks6h??0,
  dm_sent_2h:ctx.dmSent2h??0,
  fast_input_12h:ctx.fastInput12h??0,
  proxy_ip_collision:Boolean(ctx.proxyCollision?.ip_collision),
  proxy_asn_collision:Boolean(ctx.proxyCollision?.asn_collision),
  activity:incident.activity||null,input_tail:incident.input_tail||[],vision:incident.vision||null,
 };
 const candidates=[];
 const add=(id,evidence)=>candidates.push({id,evidence,review:reviewOf(id,incident.device)});
 if(code==='XHS_NOTICE')add('notice_only','a notice the phone dismissed; work went on');
 else if(LOGGED_OUT.has(code)&&facts.failed_30min===0)add('session_expiry',`logged out with ${facts.items_30min} items and no failure in the 30 min before`);
 else if(!facts.platform_signal&&!['UI_BLOCKED','UI_BLOCKED_BY_OVERLAY'].includes(code))add('our_ui_miss',meaning||code);
 // The look at the screen counts only when it was sure and soon after the failure.
 const notice=(incident.labels||[]).map(l=>String(l).trim()).find(l=>TARGET_NOTICE.test(l)),eye=incident.vision;
 const saw=eye?.subject==='target_profile'&&eye.confidence>=.6&&eye.lag_s<=600;
 if(RESTRICTED.has(code)&&(notice||saw))add('target_profile_restricted',
  notice?`the on-screen notice is worded about the profile being viewed ("${notice.slice(0,60)}"), not about our account`:`the local vision model saw a notice about the viewed profile ${eye.lag_s} s after the failure (confidence ${eye.confidence})`);
 // Our own filter sheet over the results takes the scrolls (12-07); the list did not stall.
 if(code==='UI_BLOCKED'&&facts.filter_sheet_open)add('our_ui_miss','our own search filter sheet was still open over the results, so the scrolls never reached the list');
 else if(code==='UI_BLOCKED'&&!facts.overlay_seen&&facts.screen_is_result_list)
  add('stalled_pages',`no overlay was seen and the screen was the ordinary result list: the list stopped loading (${stalls} stalled page(s) in 30 min)`);
 else if(stalls)add('stalled_pages',`${stalls} search/profile page(s) stopped loading in the 30 min before`);
 const ruleMin=ctx.searchGapMin??4;
 if(searches.length>=3||(facts.closest_searches_min!==null&&facts.closest_searches_min<ruleMin))
  add('search_burst',`${searches.length} searches in 30 min, closest ${facts.closest_searches_min??'-'} min apart (spacing rule ${ruleMin} min)`);
 if(facts.platform_signal&&SEARCH_OPS.has(facts.op)&&(facts.swipes_30min>=60||(facts.searches_30min>=2&&facts.swipes_30min>=45)))
  add('deep_search_swipe_burst',`${facts.searches_30min} deep search(es) with ${facts.swipes_30min} swipes in 30 min (max ${facts.swipes_max_per_min}/min)`);
 const p10=HUMAN_BASELINE.fast_gap_p10_s;
 // The guard's baseline (checked against four days of real input), or a
 // sustained one swipe every 2.4 s; a feed read swipes 10-15 times a minute.
 if((s.actions>=15&&s.gap_p10_s!==null&&s.gap_p10_s<p10)||swipesMaxMin>=25)
  add('fast_gestures',`gesture gap p10 ${s.gap_p10_s??'-'} s (baseline ${p10} s), up to ${swipesMaxMin} swipes in one minute`);
 if(s.open_link_max_10min>HUMAN_BASELINE.open_link_10min_min)
  add('link_burst',`${s.open_link_max_10min} deep links within 10 min (baseline ${HUMAN_BASELINE.open_link_10min_min})`);
 if(before.length>=10&&longestGapMin!==null&&longestGapMin<3)
  add('no_break',`${before.length} items in 30 min, no pause longer than ${longestGapMin} min`);
 if(facts.daily_cap&&facts.items_today!==null&&facts.items_today>=0.8*facts.daily_cap)
  add('long_day',`${facts.items_today} items today of a ${facts.daily_cap} cap`);
 if(facts.platform_signal&&(facts.discovery_bypass_48h>0||facts.discovery_trust_signals_48h>0))
  add('discovery_bypass',`${facts.discovery_trust_signals_48h} discovery platform signal(s) and ${facts.discovery_bypass_48h} sleep/brake discovery bypass(es) in the last 48 h`);
 if(facts.platform_signal&&facts.trust_signals_48h>=2)
  add('repeat_trust_signal',`${facts.trust_signals_48h} platform trust signals on this device in the last 48 h (elevated account/device risk)`);
 if(facts.platform_signal&&facts.social_activities_7d===0&&facts.profile_posts_share_3d!==null&&facts.profile_posts_share_3d>=0.9)
  add('crawl_only_account',`0 organic social activities in 7 d while ${Math.round(facts.profile_posts_share_3d*100)}% of reads are profile.posts`);
 if(facts.platform_signal&&(facts.profile_posts_6h>=35||facts.open_links_6h>=40))
  add('profile_burst_6h',`${facts.profile_posts_6h} profile.posts and ${facts.open_links_6h} deep links in the last 6 h`);
 if(facts.platform_signal&&facts.dm_sent_2h>=1&&((facts.items_today??0)>=30||facts.profile_posts_6h>=15))
  add('dm_crawl_overlap',`${facts.dm_sent_2h} cold DM(s) sent within 2 h while crawling (${facts.profile_posts_6h} profile.posts in 6 h, ${facts.items_today??0} items today)`);
 if(facts.platform_signal&&facts.fast_input_12h>=1)
  add('recent_fast_input',`${facts.fast_input_12h} guard FAST_INPUT gesture warning(s) on this device in the last 12 h`);
 if(facts.platform_signal&&facts.proxy_ip_collision){
  const peers=Array.isArray(ctx.proxyCollision?.peers)&&ctx.proxyCollision.peers.length?` with ${ctx.proxyCollision.peers.join(', ')}`:'';
  add('shared_exit_ip',`device shares an exit IP/endpoint${peers} in fleet proxy audit`);
 }
 // Confidence by rule, not by the model: one behavioural cause stands out, or
 // several compete, or nothing in the evidence explains a platform signal.
 const behavioural=candidates.filter(c=>REVIEW[c.id]);
 const benign=candidates.some(c=>['notice_only','session_expiry','our_ui_miss'].includes(c.id));
 const confidence=benign&&!facts.platform_signal?'high':behavioural.length===1?'medium':'low';
 return {facts,candidates,confidence};
}

const factLine=f=>[
 ...(f.activity?[`activity ${f.activity.kind} #${f.activity.id}`+(f.activity.target?` on ${f.activity.target}`:'')]:[]),
 ...(f.vision?[`screen seen ${f.vision.lag_s} s later: ${f.vision.screen_class}, about ${f.vision.subject} (confidence ${f.vision.confidence})`]:[]),
 `${f.items_30min} items (${f.failed_30min} failed) in the 30 min before`,
 `${f.searches_30min} searches`+(f.closest_searches_min!==null?`, closest ${f.closest_searches_min} min apart`:''),
 `${f.stalled_pages_30min} stalled pages`,
 `${f.swipes_30min} swipes (max ${f.swipes_max_per_min}/min), gesture gap p10 ${f.gesture_gap_p10_s??'-'} s`,
 ...(f.items_today!==null?[`${f.items_today} items today`+(f.daily_cap?` of ${f.daily_cap}`:'')]:[]),
 ...(f.trust_signals_48h>1?[`${f.trust_signals_48h} trust signals in 48 h (discovery: ${f.discovery_trust_signals_48h}, bypasses: ${f.discovery_bypass_48h})`]:[]),
 ...(f.social_activities_7d===0&&f.profile_posts_share_3d>=0.9?[`0 social activities in 7 d, ${Math.round(f.profile_posts_share_3d*100)}% profile.posts`]:[]),
 ...(f.profile_posts_6h>=20||f.open_links_6h>=25?[`6 h load: ${f.profile_posts_6h} profile.posts, ${f.open_links_6h} deep links`]:[]),
 ...(f.dm_sent_2h>=1?[`${f.dm_sent_2h} DM(s) sent in prior 2 h`]:[]),
 ...(f.fast_input_12h>=1?[`${f.fast_input_12h} FAST_INPUT hit(s) in 12 h`]:[]),
].join('; ');

// The prompt: glossary, facts, candidates, and past reviewed cases. The model
// returns JSON; anything else is replaced by the code's own pick.
function prompt(incident,result,examples=[],memory=null){
 const ids=result.candidates.map(c=>c.id);
 const {siteName,surface}=deviceContext(incident.device);
 const system=`You explain one interruption of a ${siteName} crawler account (${surface}) to partners, in English. `+
  'The facts were computed by code and are correct; do not invent numbers or events. '+
  (memory?'episodic_memory lists earlier cases and what came of them: context only, not evidence about this one. ':'')+
  `Pick the cause only from these ids: ${JSON.stringify([...ids,'unknown'])}. Choose "unknown" when no candidate fits the facts. `+
  'Return only JSON: {"screen":"what the screen or notice says, from the labels, at most 12 words, or empty","cause":"one id","why":"one sentence that cites a number from the facts"}';
 const user=JSON.stringify({incident:{code:incident.code,op:incident.op||null,overlay:incident.overlay||null,screen_labels:(incident.labels||[]).slice(0,20)},
  meaning:result.facts.meaning,facts:result.facts,candidates:result.candidates.map(({id,evidence})=>({id,evidence})),
  past_reviewed_cases:examples.slice(0,4),...(memory?{episodic_memory:memory}:{})});
 return {system,user};
}
function parseAnswer(text,result){
 const ids=new Set([...result.candidates.map(c=>c.id),'unknown']);
 let j=null;
 if(text)try{j=JSON.parse(String(text).replace(/^```(?:json)?\s*|\s*```$/g,'').trim().match(/\{[\s\S]*\}/)?.[0]||'');}catch{j=null;}
 if(!j||!ids.has(j.cause)||typeof j.why!=='string')return null;
 return {screen:typeof j.screen==='string'?j.screen.slice(0,120):'',cause:j.cause,why:j.why.slice(0,300)};
}
// What the screen was, when the code can tell: the model copied a post title
// off an ordinary result list as "the screen" (12-05 18:38 replay).
const codeScreen=(facts)=>facts.filter_sheet_open?'the search filter sheet, open over the results':facts.screen_is_result_list&&!facts.overlay_seen?'the ordinary search result list, no overlay':null;
// The code's own pick when the model is down or answers out of bounds.
function fallback(result){
 const c=result.candidates[0];
 return c?{screen:'',cause:c.id,why:c.evidence,by:'code'}:{screen:'',cause:'unknown',why:'no rule in the evidence explains it',by:'code'};
}

module.exports={incidentFacts,enrichIncident,prompt,parseAnswer,fallback,factLine,codeScreen,meaningOf,reviewOf,deviceContext,GLOSSARY,PLATFORM_SIGNALS,REVIEW};
