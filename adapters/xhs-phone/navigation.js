'use strict';
const {DevicePause}=require('../../android/android_adb');
const {writeAndroidClipboard}=require('../../android/android_clipboard');
const {UiLocator,SORT_ANCHORS}=require('../../android/ui_locator');
const {createPhoneVisionDismisser}=require('../../tools/watcher/vision_triage');
const {hasAuthOrRiskNode,AUTH_WORDS,RISK_WORDS,FEED_CARD_RE:FEED_CARD}=require('../../service/auth_risk');
const RESET_LABELS=['重置','Reset','Clear'];
const QUICK_ROW=['综合','最新','附近','Top','Latest','Nearby'];
// The tab bar of a results page: 全部 with 用户 on the same line.
const resultTabs=nodes=>nodes.some(a=>['全部','All'].includes(label(a))&&a.center&&nodes.some(b=>['用户','Users'].includes(label(b))&&b.center&&Math.abs(a.center[1]-b.center[1])<40));
const panelOpen=nodes=>nodes.some(n=>SORT_ANCHORS.includes(label(n))||RESET_LABELS.includes(label(n)));
const SORT_LABELS={general:'综合',time_descending:'最新',popularity_descending:'最多点赞',comment_descending:'最多评论',collect_descending:'最多收藏'};
const label=n=>String(n?.text||n?.['content-desc']||'').trim();
// Observed profile cards expose one clickable accessibility description, not
// necessarily an independent title node. Parse its bounded native structure.
// The English App (Redmi) writes "Note, <title>, from <author>, 0 likes", and
// ", 0 views" after it on our own page: P112 (12-08) was up, read as missing.
const CARD_ZH=/^(?:视频|图文|笔记|图片),([\s\S]+),来自[\s\S]+,[\d.,万亿]+赞[，,]?$/;
const CARD_EN=/^(?:Video|Note|Image|Photo|Post), ([\s\S]+), from [\s\S]+, [\d.,kKmMbB万亿]+ likes?(?:, [\d.,kKmMbB万亿]+ views?)?[，,]?$/;
function discoveryTitle(node){const value=label(node);const match=value.match(CARD_ZH)||value.match(CARD_EN);return match?match[1].trim():value;}
const failed=code=>{throw new DevicePause(code,code);};
function choose(nodes,predicate,code){const found=nodes.filter(predicate);if(found.length!==1)failed(code);return found[0];}
function isProfileUi(nodes){
 const labels=nodes.map(label);
 return labels.some(t=>/^(?:已选定)?笔记$|^(?:Selected )?Notes$|^Notes selected$|^노트$/i.test(t))
  &&labels.some(t=>/^粉丝$|^Followers$|^팔로워$|^小红书号[：:]|^(?:rednote|RED) ID[：:]/i.test(t));
}
// A note's detail page. The GM1910 build exposes moreOperateIV; the Redmi's
// English build obfuscates it but keeps the author/body views.
const NOTE_IDS=new Set(['com.xingin.xhs:id/moreOperateIV','com.xingin.xhs:id/matrixNickNameView','com.xingin.xhs:id/noteContentText']);
const isNoteUi=nodes=>nodes.some(n=>NOTE_IDS.has(n['resource-id']));
const top=n=>n.center[1]-n.height/2,left=n=>n.center[0]-n.width/2;
// The ID line under a user's name (Chinese and English XHS builds).
const RED_ID=/^(?:小红书号|rednote ID|RED ID)[：:]\s*(\S+)$/i;
const USERS_TAB=/^(?:用户|Users)$/i,SEARCH_TABS=/^(?:全部|用户|商品|图片|视频|All|Users|Products|Images|Videos|Locations)$/i;
// Rows of the search 用户 tab: an exact nickname with the 小红书号 printed
// under it in the same row. The query box (top of the screen) never counts.
// "粉丝 1.1万" / "粉丝 368" under the name of a 用户-tab row; the English build
// prints "Fans 277.5k" (12-05: unread there, so follow #78 stayed USER_AMBIGUOUS).
const FANS=/^(?:粉丝|Fans)[\s·・]*([\d.]+)\s*([万wW千kKmM亿])?$/;
const fansCount=s=>{const m=String(s).match(FANS);if(!m)return null;const v=parseFloat(m[1]);return Math.round(v*({万:1e4,w:1e4,W:1e4,千:1e3,k:1e3,K:1e3,m:1e6,M:1e6,亿:1e8}[m[2]]||1));};
function searchUserRows(nodes,nickname){
 const ids=nodes.filter(n=>n.center&&RED_ID.test(label(n)));
 const fans=nodes.filter(n=>n.center&&FANS.test(label(n)));
 // Results start under the tab row; the query box above repeats the nickname.
 const tabs=nodes.filter(n=>n.center&&SEARCH_TABS.test(label(n)));
 const below=tabs.length?Math.max(...tabs.map(n=>top(n)+n.height)):480;
 const under=(list,name)=>list.find(i=>top(i)>top(name)&&top(i)-top(name)<=320&&Math.abs(left(i)-left(name))<=60);
 const rows=nodes.filter(n=>n.center&&label(n)===nickname&&!/EditText$/.test(n.class||'')&&top(n)>=below).map(name=>{
  const id=under(ids,name),f=under(fans,name);
  return {node:name,redId:id?label(id).match(RED_ID)[1]:null,fans:f?fansCount(label(f)):null};
 });
 // A 小红书号 is one account: two name nodes over the same number are one row.
 return rows.filter((r,i)=>!r.redId||rows.findIndex(o=>o.redId===r.redId)===i);
}
// Image-note cards of a profile grid (videos are left alone: a playing video
// keeps the UI from settling). Only cards whose upper cover, where the tap
// lands, is on screen.
const GRID_NOTE=/^(?:笔记|图文|图片|Note|Image|Photo|Post)[,，]\s*[\s\S]+,\s*(?:来自|from )[\s\S]+,\s*[\d.,万亿kKmM]+\s*(?:赞|likes?)/i;
function gridNotes(nodes){
 const height=Math.max(...nodes.map(n=>n.center?n.center[1]+n.height/2:0));
 return nodes.filter(n=>n.center&&GRID_NOTE.test(String(n['content-desc']||''))&&top(n)>=height*.12&&top(n)+n.height*.6<=height*.92);
}
function knownOplusWarning(nodes){
 const own=nodes.filter(n=>n.package==='com.oplus.battery');
 return own.some(n=>label(n)==='“小红书”异常')&&own.some(n=>label(n)==='“小红书”运行异常，建议前往软件商店更新至最新版本。');
}
// Dialogs with one known, harmless dismissal. Never accept an update/install/permission grant.
const LATER=/^(?:稍后再说|以后再说|暂不更新|暂不升级|暂不开启|不再提示|下次再说|不用了|跳过|残忍拒绝|Not now|No thanks|No, thanks|Don't show again|Maybe later|Later|Skip|Dismiss|나중에|다시 보지 않기|건너뛰기)$/i;
const NOTICE_OK=/^(?:知道了|我知道了|好的|Got it|OK|Ok|확인|알겠어요)$/;
// The words of an offer to update the App, in both builds. Its "later" is tapped, the offer itself never.
const UPDATE_OFFER=/^(?:免流量升级|发现新版本|版本更新|立即升级|立即更新|立即安装|Free upgrade|New version(?:\b.{0,60})?|(?:Install|Update|Upgrade) now)$/i;
const NOTIF_PROMPT_RE=/Turn on personalized notifications|when people you follow post new content|开启(?:消息)?通知|打开(?:消息)?推送|接收(?:更新|直播)?通知/i;
const NOTIF_DISMISS_RE=/^(?:Don't show again|Not now|No thanks|Cancel|Later|暂不开启|暂不|以后再说|稍后再说|不再提示|取消|关闭|不用了)$/i;
function isFeedScreen(own){return own.filter(n=>FEED_CARD.test(String(n['content-desc']||label(n)))).length>=2;}
function isFeedAuthorLabel(own,txt){return own.some(n=>{const d=String(n['content-desc']||label(n));return FEED_CARD.test(d)&&(d.includes('来自'+txt)||d.includes('from '+txt));});}
// A note detail screen (e.g. creator literally named '知道了' on Redmi 12-13/14)
// carries engagement buttons (Like/Save/Comment or Say something); without risk
// wording, a single author text node must never be mistaken for an XHS notice modal.
function isNoteDetailScreen(own){
 if(isNoteUi(own))return true;
 const lbls=own.map(label);
 const hasEngage=lbls.some(t=>/^(?:Like|赞)\s*\d*$/i.test(t))&&lbls.some(t=>/^(?:Save|收藏)\s*\d*$/i.test(t));
 const hasComment=lbls.some(t=>/^(?:Say something|说点什么|Comment\s*\d*|评论\s*\d*|\d+\s*comment\(s\))$/i.test(t));
 return hasEngage&&hasComment;
}
const KNOWN_DIALOGS=[
 {id:'oplus_battery_warning',match:knownOplusWarning,
  dismiss:n=>n.package==='com.oplus.battery'&&label(n)==='取消'&&n.class==='android.widget.Button'},
 {id:'xhs_update_prompt',
  match:nodes=>{const own=nodes.filter(n=>n.package==='com.xingin.xhs');
   return own.some(n=>UPDATE_OFFER.test(label(n)))&&own.some(n=>LATER.test(label(n)))&&!hasAuthOrRiskNode(own);},
  dismiss:n=>n.package==='com.xingin.xhs'&&LATER.test(label(n))},
 // Post-follow / feature notification sheet ("Turn on personalized notifications... | Don't show again | Turn on").
 // Dismiss strictly through the negative/later control; never tap "Turn on" or "开启".
 {id:'xhs_notification_prompt',
  match:nodes=>{const own=nodes.filter(n=>n.package==='com.xingin.xhs');
   if(own.some(n=>AUTH_WORDS.test(label(n))||RISK_WORDS.test(label(n))||/EditText/.test(n.class||'')))return false;
   return own.some(n=>NOTIF_PROMPT_RE.test(label(n)))&&own.some(n=>NOTIF_DISMISS_RE.test(label(n)));},
  dismiss:n=>n.package==='com.xingin.xhs'&&NOTIF_DISMISS_RE.test(label(n))},
 // An XHS notice with one acknowledge button and nothing to type.
 // Normal feed cards, note detail author nicknames (e.g. a creator literally named
 // '知道了' on home feed or note detail) without risk wording must never match as
 // a dialog. Real untappable dialogs/risk notices still match so ui() records them
 // and pauses on risk. Login/verification prompts never match here.
 {id:'xhs_notice',
  match:nodes=>{const own=nodes.filter(n=>n.package==='com.xingin.xhs');
   const hits=own.filter(n=>NOTICE_OK.test(label(n)));
   if(hits.length!==1||own.some(n=>AUTH_WORDS.test(label(n))||/EditText/.test(n.class||'')))return false;
   const hasRisk=own.some(n=>RISK_WORDS.test(label(n)));
   if(!hasRisk&&(isFeedScreen(own)||isNoteDetailScreen(own)||isFeedAuthorLabel(own,label(hits[0]))))return false;
   return true;},
  dismiss:n=>n.package==='com.xingin.xhs'&&NOTICE_OK.test(label(n))},
];
// Something other than the feed/grid is in front: a foreign window or an
// actionable prompt inside XHS. Used only after scrolling stopped changing UI.
function overlayIn(nodes){
 const foreign=nodes.find(n=>n.package&&!['com.xingin.xhs','com.android.systemui'].includes(n.package));
 if(foreign)return 'package:'+foreign.package;
 const own=nodes.filter(n=>n.package==='com.xingin.xhs');
 const riskOrAuth=hasAuthOrRiskNode(own)||own.some(n=>AUTH_WORDS.test(label(n))||RISK_WORDS.test(label(n)));
 if(riskOrAuth)return null;
 const harmlessEn=own.find(n=>/^(?:Got it|Not now|Don't show again|Maybe later|Skip)$/i.test(label(n)));
 if(harmlessEn)return 'prompt:'+label(harmlessEn);
 const prompt=own.find(n=>/^(?:立即安装|立即升级|立即更新|Free upgrade|(?:Install|Update|Upgrade) now|去开启|允许|同意|我知道了|知道了|去设置|开启通知|去评分)$/i.test(label(n)));
 return prompt?'prompt:'+label(prompt):null;
}
const fingerprint=nodes=>nodes.map(n=>label(n)).filter(Boolean).join('|');
const between=(random,min,max)=>min+random()*(max-min);

class XhsNavigation {
  constructor(adb,{guard,writeClipboard=writeAndroidClipboard,locator,clipboardPort,random=Math.random,searchInput='clipboard',visionDismiss}={}) {
    if(typeof guard!=='function')throw new Error('Device lease guard required');
    if(!['clipboard','deeplink'].includes(searchInput))throw new Error('Unsupported search input');
    this.adb=adb;this.guard=guard;this.writeClipboard=writeClipboard;this.random=random;this.searchInput=searchInput;this.pendingQuery=null;
    this.clipboardPort=clipboardPort;this.locator=locator||new UiLocator({serial:adb.serial||'offline',appVersion:'unverified'});this.pendingSort=null;
    const autoVision=visionDismiss===undefined&&!process.env.NODE_TEST_CONTEXT&&process.env.CRAWLER_VISION_POPUP_DISMISS!=='0'&&Boolean(adb?.serial&&adb?.tap&&adb?.shell);
    this.visionDismiss=typeof visionDismiss==='function'?visionDismiss:(autoVision?createPhoneVisionDismisser({adb,serial:adb.serial}):null);
    this.visionAttempts=0;
  }
  async action(fn){await this.guard();return await fn();}
  async tryVisionDismiss(code,nodes){
    if(!this.visionDismiss||this.visionAttempts>=2)return null;
    this.visionAttempts++;
    await this.guard();
    let res;
    try{res=await this.visionDismiss(code,nodes);}catch{return null;}
    if(!res)return null;
    if(res.class==='security_captcha')throw new DevicePause('VERIFICATION_REQUIRED','PHONE_VISION_CAPTCHA');
    if(res.dismissed){
      this.adb.logIncident?.({kind:'dialog_dismissed',dialog:'vision:'+code,labels:(nodes||[]).map(label).filter(Boolean).slice(0,20)});
      return res.nodes||await this.adb.ui();
    }
    return null;
  }
  // A popup may be hiding the control that was not found. The vision eye looks only at a screen that is none of the
  // pages we know, and never at one with login, verification or risk wording.
  async uncover(code,nodes){
    if(hasAuthOrRiskNode(nodes)||!overlayIn(nodes)&&(isProfileUi(nodes)||isNoteUi(nodes)||isFeedScreen(nodes)))return null;
    return this.tryVisionDismiss(code,nodes);
  }
  async ui(){
    await this.guard();let nodes=await this.adb.ui();
    // Dismiss only listed dialogs through their unique harmless control (the
    // OnePlus battery warning's Cancel, XHS update's "later"). Never install or
    // update the App; unknown authentication/system dialogs are not handled here.
    for(let round=0;round<2;round++){
      const dialog=KNOWN_DIALOGS.find(d=>d.match(nodes));
      if(!dialog)return nodes;
      const labels=nodes.map(label).filter(Boolean).slice(0,30);
      const risk=dialog.id==='xhs_notice'&&(labels.some(t=>RISK_WORDS.test(t))||hasAuthOrRiskNode(nodes));
      // Permanent Red-Line #1: NEVER tap a risk/restriction modal before throwing.
      // Leave the warning visible on screen for human inspection and stop immediately.
      if(risk){
       this.adb.logIncident?.({kind:'platform_signal',code:'XHS_ACCESS_RESTRICTED',dialog:dialog.id,labels});
       throw new DevicePause('XHS_ACCESS_RESTRICTED','XHS_ACCESS_RESTRICTED');
      }
      let control;
      try{control=choose(nodes,n=>dialog.dismiss(n)&&n.clickable==='true'&&n.enabled!=='false'&&n.center,'APP_WARNING_CANCEL_UNAVAILABLE');}
      catch(error){
       // Record what was on screen so the next look can tell which dialog it was.
       this.adb.logIncident?.({kind:'dialog_unhandled',dialog:dialog.id,labels});
       if(dialog.id!=='oplus_battery_warning'){
        const after=await this.tryVisionDismiss('APP_WARNING_CANCEL_UNAVAILABLE',nodes);
        if(after&&!dialog.match(after)){nodes=after;continue;}
       }
       throw error;
      }
      await this.tap(control);this.adb.logIncident?.({kind:'dialog_dismissed',dialog:dialog.id,labels});
      await this.adb.wait(600);await this.guard();nodes=await this.adb.ui();
      if(dialog.match(nodes)){
       if(dialog.id!=='oplus_battery_warning'){
        const after=await this.tryVisionDismiss('APP_WARNING_DISMISS_FAILED',nodes);
        if(after&&!dialog.match(after)){nodes=after;continue;}
       }
       failed('APP_WARNING_DISMISS_FAILED');
      }
    }
    return nodes;
  }
  // Read-only evidence of the stopped screen. 12-04 15:26, 12-05 18:37 and
  // 12-06 22:24/22:48 the Redmi's search list stopped moving 2-3 swipes into
  // page 2 with no overlay, and 20 labels could not say why: a spinner still
  // turning, the list's end marker, or a list that no longer scrolls.
  blocked(nodes){
    const overlay=overlayIn(nodes);
    const loading=nodes.some(n=>/ProgressBar/.test(n.class||'')||/^(?:加载中|正在加载|Loading)/i.test(label(n)));
    const end=nodes.map(label).find(t=>/没有更多|到底了|THE END|No more/i.test(t))||null;
    const lists=nodes.filter(n=>n.scrollable==='true').slice(0,5).map(n=>({c:String(n.class||'').split('.').pop(),id:n['resource-id']||'',h:n.height||null}));
    this.adb.logIncident?.({kind:'ui_blocked',overlay,panel:panelOpen(nodes),loading,end,lists,labels:nodes.map(label).filter(Boolean).slice(0,40)});
    failed(overlay?'UI_BLOCKED_BY_OVERLAY':'PHONE_PAGE_RESPONSE_UNOBSERVED');
  }
  async shell(...args){return this.action(()=>this.adb.shell(...args));}
  async tap(node){return this.action(()=>this.adb.tap(node));}
  async search(keyword,{submit=true}={}) {
    if(typeof keyword!=='string'||!keyword.trim()||keyword.length>200)failed('INVALID_KEYWORD');
    if(this.searchInput==='deeplink'){
      // Phones without the Chrome clipboard helper open XHS's own search link,
      // the way a shared search link opens; the query box is then verified.
      this.pendingQuery=keyword;
      if(submit)await this.submitSearch();
      return;
    }
    await this.shell('monkey','-p','com.xingin.xhs','-c','android.intent.category.LAUNCHER','1');
    let nodes=await this.ui();
    // Only the top-bar EditText is the search box; XHS may reopen on a note
    // whose comment box is an EditText too. The search page also shows 搜索 as
    // a text button on that row; a video note's 搜索 is an icon and it may hold
    // a hidden EditText up there (OPPO 12-06 06:39), so it is never taken for it.
    const searchBox=ns=>ns.filter(n=>this.locator.matches('search.input',n,ns));
    const onSearchPage=ns=>{const box=searchBox(ns);if(box.length!==1)return null;const y=box[0].center[1],tol=Math.max(20,(box[0].height||40)/2);
      return ns.some(n=>['搜索','Search'].includes(n.text)&&n.center&&Math.abs(n.center[1]-y)<tol)?box:null;};
    // One look per search at what may cover the page; the search goes on only from its input box.
    let looked=false;
    const uncover=async(code,ns)=>{if(looked)return null;looked=true;return this.uncover(code,ns);};
    const inputMiss=async ns=>{
      this.controlMiss('search.input',{code:'SEARCH_INPUT_UNAVAILABLE'},ns);
      const clear=await uncover('SEARCH_INPUT_UNAVAILABLE',ns);
      if(clear&&onSearchPage(clear))return clear;
      failed('SEARCH_INPUT_UNAVAILABLE');
    };
    let edits=onSearchPage(nodes)||[];
    if(!edits.length){
      let search;
      let retriedHome=false;
      for(let depth=0;depth<5;depth++){
        try{search=this.locator.locate('search.query',nodes);}catch{}
        if(!search){try{search=this.locator.locate('search.open',nodes);}catch{}}
        if(search)break;
        const onHome=nodes.some(n=>['发现','Discover','Explore'].includes(label(n)));
        const hasSearchLabel=nodes.some(n=>['搜索','Search','검색'].includes(label(n))&&this.locator.matches('search.open',n,nodes));
        // Right after launch_app the top bar may still be hydrating or XHS may be on another bottom tab.
        if(!retriedHome&&(onHome||hasSearchLabel)){
          retriedHome=true;
          const homeTab=nodes.find(n=>/^(?:首页|Home)$/i.test(n['content-desc']||label(n))&&n.clickable==='true'&&n.selected!=='true'&&n.center);
          if(homeTab)await this.tap(homeTab);
          if(this.adb.wait)await this.adb.wait(600);nodes=await this.ui();
          try{search=this.locator.locate('search.query',nodes);}catch{}
          if(!search){try{search=this.locator.locate('search.open',nodes);}catch{}}
          if(search)break;
        }
        // A prior detail/profile job may leave XHS away from its search entry.
        // Use bounded normal Back navigation, never guessed icon coordinates.
        // A profile's own notes search is not an entry: go Back past it.
        if(depth===4||onHome||hasSearchLabel){
          this.controlMiss?.('search.open',{code:'SEARCH_CONTROL_UNAVAILABLE'},nodes);
          const clear=await uncover('SEARCH_CONTROL_UNAVAILABLE',nodes);
          if(!clear)failed('SEARCH_CONTROL_UNAVAILABLE');
          nodes=clear;if(onSearchPage(nodes))break;
          retriedHome=false;depth=-1;continue;
        }
        await this.shell('input','keyevent','4');await this.adb.wait(350);nodes=await this.ui();
      }
      for(let attempt=0;search&&attempt<2;attempt++){
        await this.tap(search.node);await this.adb.wait(350);nodes=await this.ui();
        if(onSearchPage(nodes)){
          this.locator.locate('search.input',nodes);this.locator.confirm(search,'search_input_visible');break;
        }
        // An open filter sheet may consume the first click to dismiss itself.
        // Re-resolve the query from the new tree; never repeat stale coordinates.
        if(attempt===1){nodes=await inputMiss(nodes);break;}
        try{search=this.locator.locate('search.query',nodes);}catch{nodes=await inputMiss(nodes);break;}
      }
    }
    choose(nodes,n=>searchBox(nodes).includes(n),'SEARCH_INPUT_UNAVAILABLE');
    await this.action(()=>this.writeClipboard(this.adb,keyword,{port:this.clipboardPort}));
    await this.shell('monkey','-p','com.xingin.xhs','-c','android.intent.category.LAUNCHER','1');
    nodes=await this.ui();if(!onSearchPage(nodes))nodes=await inputMiss(nodes);
    const inputCandidate=this.locator.locate('search.input',nodes),input=inputCandidate.node;
    await this.tap(input);await this.shell('input','keyevent','123');
    await this.shell('input','keyevent',...Array(Math.min(280,label(input).length+8)).fill('67'));
    await this.shell('input','keyevent','279');
    nodes=await this.ui();let box=searchBox(nodes);if(box.length!==1)box=searchBox(await inputMiss(nodes));const actual=label(box[0]).replace(/^(?:搜索|Search),\s*/i,'');
    if(actual!==keyword)failed('SEARCH_INPUT_MISMATCH');
    this.locator.confirm(inputCandidate,'search_text_verified');
    if(submit)await this.submitSearch();
  }
  async submitSearch(){
    if(this.searchInput!=='deeplink'){await this.shell('input','keyevent','66');await this.adb.wait(500);return;}
    const keyword=this.pendingQuery;this.pendingQuery=null;
    if(!keyword)failed('SEARCH_INPUT_UNAVAILABLE');
    await this.shell('am','start','-a','android.intent.action.VIEW','-d',`xhsdiscover://search/result?keyword=${encodeURIComponent(keyword)}`,'-p','com.xingin.xhs');
    await this.adb.wait(500);
    let nodes=[];
    for(let attempt=0;attempt<6;attempt++){
      nodes=await this.ui();
      if(nodes.some(n=>/EditText$/.test(n.class||'')||label(n)===keyword))break;
      await this.adb.wait(400);
    }
    const shown=nodes.filter(n=>n.center&&n.center[1]<400&&label(n).replace(/^(?:搜索|Search),\s*/i,'')===keyword);
    if(!shown.length)failed('SEARCH_INPUT_MISMATCH');
  }
  // A search filter control was not found: keep what the screen showed
  // (label, class, position), so the fix starts from the real layout. OPPO's
  // Chinese build missed 综合 9 times on 12-01 and nothing recorded what it saw.
  controlMiss(role,error,nodes){
    // Unlabeled buttons in the upper third (a filter icon has no text) are
    // kept with their size; a grid of note cards further down is not.
    const top=Math.max(0,...nodes.map(n=>n.center?n.center[1]+(n.height||0)/2:0))*.3;
    const seen=nodes.filter(n=>n.center&&(label(n)||/EditText$/.test(n.class||'')||(n.clickable==='true'&&n.center[1]<=top))).sort((a,b)=>a.center[1]-b.center[1]||a.center[0]-b.center[0]).slice(0,80)
     .map(n=>({t:label(n).slice(0,40),c:String(n.class||'').split('.').pop(),x:n.center[0],y:n.center[1],...(label(n)?{}:{w:n.width||null,h:n.height||null}),...(n.selected==='true'?{sel:true}:{}),...(n.clickable==='true'?{click:true}:{})}));
    this.adb.logIncident?.({kind:'control_miss',role,reason:error?.code||null,nodes:seen});
  }
  async sort(value){
    const wanted=SORT_LABELS[value];if(!wanted)failed('UNSUPPORTED_SORT');
    let nodes=await this.ui();
    if(nodes.some(n=>SORT_ANCHORS.includes(label(n)))){await this.shell('input','keyevent','4');await this.adb.wait(350);nodes=await this.ui();}
    // XHS draws the shortcut row (综合 最新 附近) a moment after the results, and
    // for some keywords not at all: OPPO 12-07 15:24, 上海美食避雷 had its tabs and
    // cards, no row. Nothing is preselected then; the sheet behind 全部 still
    // resets and sorts, and the response has to carry the sort either way.
    let quick=null;
    for(let look=0;!quick;look++){
      try{quick=this.locator.locate('filter.quick_general',nodes);}
      catch(e){
        const rowless=e.code==='UI_CONTROL_NOT_FOUND'&&resultTabs(nodes)&&!nodes.some(n=>QUICK_ROW.includes(label(n)));
        if(rowless&&look>=4)break;
        if(!rowless&&(e.code!=='UI_CONTROL_NOT_FOUND'||look>=4)){this.controlMiss('filter.quick_general',e,nodes);failed('QUICK_FILTER_RESET_UNAVAILABLE');}
        await this.adb.wait(500);nodes=await this.ui();
      }
    }
    if(quick&&quick.node.selected!=='true'){await this.tap(quick.node);await this.adb.wait(350);nodes=await this.ui();}
    const expanded=nodes.some(n=>SORT_ANCHORS.includes(label(n)));
    if(!expanded){
      let opener;try{opener=this.locator.locate('sort.open',nodes);}catch(e){this.controlMiss('sort.open',e,nodes);failed('SORT_CONTROL_UNAVAILABLE');}
      await this.tap(opener.node);await this.adb.wait(350);nodes=await this.ui();
      // The panel slides in; the OPPO (GM1910) was read 350 ms after the tap
      // and showed no panel yet (12-06 06:50). Look again for up to 3 s.
      for(let look=0;look<6&&!panelOpen(nodes);look++){await this.adb.wait(500);nodes=await this.ui();}
    }
    // New tasks must not inherit filters selected by an earlier task/person.
    let reset;try{reset=this.locator.locate('sort.reset',nodes);}catch(e){this.controlMiss('sort.reset',e,nodes);failed('FILTER_RESET_UNAVAILABLE');}
    await this.tap(reset.node);await this.adb.wait(350);nodes=await this.ui();
    if(!nodes.some(n=>SORT_ANCHORS.includes(label(n)))){
      const opener=this.locator.locate('sort.open',nodes);await this.tap(opener.node);await this.adb.wait(350);nodes=await this.ui();
      for(let look=0;look<6&&!nodes.some(n=>SORT_ANCHORS.includes(label(n)));look++){await this.adb.wait(500);nodes=await this.ui();}
    }
    let candidate;try{candidate=this.locator.locate('sort.'+value,nodes);}catch(e){this.controlMiss('sort.'+value,e,nodes);failed('SORT_OPTION_UNAVAILABLE');}
    await this.tap(candidate.node);this.pendingSort={value,candidate};
    await this.adb.wait(350);
    // Selection is not proof that the response honors sorting; capture matching
    // validates the actual request's sort as well.
    await this.closeSortPanel();
  }
  // The filter sheet stays open after a choice and covers the results down to
  // its Reset row. A scroll that starts on it never reaches the list, and one
  // that starts below only closes it: of the 20 phone searches that went for
  // page 2 from 12-02 to 12-07, the 9 whose first or second scroll started below
  // it went on and the other 11 stopped at page 1. Close it as a person does,
  // with one tap on the dimmed results under it.
  async closeSortPanel(){
    let nodes=await this.ui();
    if(!panelOpen(nodes))return;
    // It may be sliding away by itself, and a tap on the bare list opens a note.
    await this.adb.wait(Math.round(between(this.random,500,1100)));nodes=await this.ui();
    if(!panelOpen(nodes))return;
    const bottom=n=>n.center?n.center[1]+(n.height||0)/2:0,right=n=>n.center?n.center[0]+(n.width||0)/2:0;
    const edge=Math.max(0,...nodes.filter(n=>RESET_LABELS.includes(label(n))).map(bottom)),height=Math.max(...nodes.map(bottom)),width=Math.max(...nodes.map(right));
    if(edge&&height-edge>height*.15){
      const r=this.random;
      await this.tap({center:[Math.round(width*between(r,.35,.65)),Math.round(edge+(height-edge)*between(r,.4,.65))]});
      for(let look=0;look<4;look++){await this.adb.wait(400);nodes=await this.ui();if(!panelOpen(nodes))return;}
    }
    this.controlMiss('sort.close',{code:'SORT_PANEL_STILL_OPEN'},nodes);
  }
  confirmSortResponse(actualSort){
    const canonical=actualSort===''?'general':actualSort;
    if(!this.pendingSort || this.pendingSort.value!==canonical)failed('SORT_RESPONSE_MISMATCH');
    const result=this.locator.confirm(this.pendingSort.candidate,'response_sort_verified');this.pendingSort=null;return result;
  }
  hasProfileNotesTab(nodes){
    return nodes.some(n=>/^(?:已选定\s*)?笔记$|^(?:Selected )?Notes$|^노트$/i.test(label(n)));
  }
  discoveryCard(target,nodes){
    const matches=nodes.filter(n=>n.center&&discoveryTitle(n)===target.title);
    const unique=[...new Map(matches.map(n=>[n.center.join(','),n])).values()];
    if(unique.length>1)failed('DISCOVERY_CARD_LOCATOR_AMBIGUOUS');
    return unique[0];
  }
  async positionDiscoveryCard(state,control={}){
    const target=state.card;
    if(!target||!target.title)failed('DISCOVERY_CARD_LOCATOR_UNAVAILABLE');
    const direction=target.index<state.index?-1:1;let waitingForGrid=0;state.trace=[];
    for(let attempt=0;attempt<60;attempt++){
      control.guard?.();const nodes=await this.ui();control.guard?.();
      const profileTab=this.hasProfileNotesTab(nodes);
      if(!profileTab){state.trace.push({action:'wait_for_profile_grid',profile_tab:false});if(waitingForGrid++<12){await this.adb.wait(250);attempt--;continue;}failed('DISCOVERY_GRID_POSITION_UNOBSERVED');}
      const card=this.discoveryCard(target,nodes);
      if(card)return card;
      // Position the current grid before observing the selected note. Scroll
      // prefetch must never satisfy the detail observer for the actual tap.
      const visible=state.cards.filter(c=>c.title&&nodes.some(n=>discoveryTitle(n)===c.title));
      if(!visible.length){state.trace.push({action:'wait_for_profile_grid',profile_tab:true,known_indices:[]});if(waitingForGrid++<12){await this.adb.wait(250);attempt--;continue;}failed('DISCOVERY_GRID_POSITION_UNOBSERVED');}waitingForGrid=0;
      const low=Math.min(...visible.map(c=>c.index)),high=Math.max(...visible.map(c=>c.index));
      if(target.index>=low&&target.index<=high)failed('DISCOVERY_CARD_LOCATOR_UNAVAILABLE');
      const move=target.index<low?-1:target.index>high?1:direction;state.trace.push({action:'swipe',direction:move,known_indices:visible.map(c=>c.index)});await this.swipe(move,control);
    }
    failed('DISCOVERY_CARD_NOT_FOUND');
  }
  async openDiscoveryCard(state,control={},positioned=false){
    let node;
    if(positioned){
      const nodes=await this.ui();
      if(!this.hasProfileNotesTab(nodes))failed('DISCOVERY_GRID_POSITION_UNOBSERVED');
      node=this.discoveryCard(state.card,nodes);
      if(!node)failed('DISCOVERY_CARD_LOCATOR_UNAVAILABLE');
    }else node=await this.positionDiscoveryCard(state,control);
    state.trace.push({action:'tap',index:state.card.index,profile_tab:true,title_match:'exact_observed_title'});
    await this.action(()=>{control.guard?.();return this.adb.tap(node);});state.index=state.card.index;
  }
  async atDiscoveryProfile(state){
    const nodes=await this.ui();
    return this.hasProfileNotesTab(nodes)&&nodes.some(n=>state.cards.some(c=>c.title&&discoveryTitle(n)===c.title));
  }
  async assertDiscoveryProfile(state){
    for(let attempt=0;attempt<3;attempt++){
      if(await this.atDiscoveryProfile(state)){
        state.trace?.push({action:'profile_restored',profile_tab:true,known_card:true});
        return;
      }
      if(attempt<2)await this.adb.wait(350);
    }
    failed('PROFILE_RESTORE_UNCONFIRMED');
  }
  async isNoteScreen(){
    const nodes=await this.ui();
    return nodes.some(n=>n['resource-id']==='com.xingin.xhs:id/moreOperateIV');
  }
  async openNote(noteId){
    if(!/^[a-f0-9]{24}$/.test(noteId))failed('INVALID_NOTE_ID');
    await this.shell('am','start','-a','android.intent.action.VIEW','-d',`xhsdiscover://item/${noteId}`,'-p','com.xingin.xhs');
    await this.adb.wait(350);await this.ui();
  }
  async openProfile(userId){
    if(!/^[a-f0-9]{24}$/.test(userId))failed('INVALID_USER_ID');
    await this.shell('am','start','-a','android.intent.action.VIEW','-d',`xhsdiscover://user/${userId}`,'-p','com.xingin.xhs');
    await this.adb.wait(350);await this.ui();
  }
  // The way a person reaches a profile: search the nickname, open the 用户
  // tab, tap the row whose 小红书号 is the one this user_id's own profile
  // showed. Anything less than exactly one such row returns false untapped
  // (the caller then uses the profile link); a wrong user is never tapped.
  async openProfileBySearch(userId,{nickname,redId}={}){
    if(!/^[a-f0-9]{24}$/.test(userId))failed('INVALID_USER_ID');
    if(typeof nickname!=='string'||!nickname.trim()||nickname.length>60||typeof redId!=='string'||!redId)return false;
    // The search entry may simply not be where the locator expects it on this
    // screen (Redmi 12-13 11:16 and 12-16 22:15: a profile read drawn to the
    // search path failed SEARCH_CONTROL_UNAVAILABLE on a screen that was a
    // rendered profile). This is one way in, not the only one: give up
    // quietly and let the caller fall back to the profile link.
    try{await this.search(nickname);}
    catch(error){
      if(error?.code!=='SEARCH_CONTROL_UNAVAILABLE'&&error?.code!=='SEARCH_INPUT_UNAVAILABLE')throw error;
      return false;
    }
    await this.adb.wait(Math.round(between(this.random,700,1600)));
    let nodes=await this.ui();
    const height=Math.max(...nodes.map(n=>n.center?n.center[1]+n.height/2:0));
    const tab=nodes.filter(n=>n.center&&USERS_TAB.test(label(n))&&n.center[1]<height*.3);
    if(tab.length!==1)return false;
    await this.tap(tab[0]);
    let rows=[];
    for(let attempt=0;attempt<5;attempt++){
      await this.adb.wait(Math.round(between(this.random,600,1400)));
      nodes=await this.ui();rows=searchUserRows(nodes,nickname);
      if(rows.some(r=>r.redId)||nodes.some(n=>/^(?:无更多用户|暂无相关用户|没有找到相关用户|No more users|No results)/i.test(label(n))))break;
    }
    const match=rows.filter(r=>r.redId===redId);
    if(match.length!==1)return false;
    await this.adb.wait(Math.round(between(this.random,400,1300)));
    await this.tap(match[0].node);
    for(let attempt=0;attempt<5;attempt++){
      await this.adb.wait(Math.round(between(this.random,500,1000)));
      nodes=await this.ui();
      if(isProfileUi(nodes)){
        // The profile states its own 小红书号; it must be the one searched for.
        if(!nodes.some(n=>{const m=label(n).match(RED_ID);return m&&m[1]===redId;}))failed('PROFILE_SEARCH_MISMATCH');
        return true;
      }
    }
    failed('PROFILE_SEARCH_UNCONFIRMED');
  }
  // One thumb scroll through a profile grid while looking at it.
  async browseGrid(control={}){return this.swipe(1,control);}
  // Open one fully visible image note from the grid by tapping its picture.
  // Returns false (nothing left open) when there is none or the tap did not open it.
  async openGridNote(){
    let nodes=await this.ui();const cards=gridNotes(nodes);
    if(!cards.length)return false;
    const card=cards[Math.min(cards.length-1,Math.floor(this.random()*cards.length))];
    // Upper middle of the cover: never the like control in the card's corner.
    // Whole pixels only: an odd-height card puts its top on a half pixel, and
    // the device gateway refuses a fractional tap (ADB_COMMAND_UNSUPPORTED).
    const [x,y]=[Math.round(card.center[0]+between(this.random,-.2,.2)*card.width),Math.round(top(card)+between(this.random,.25,.55)*card.height)];
    await this.action(()=>this.adb.tap({...card,center:[x,y]}));
    await this.adb.wait(Math.round(between(this.random,1200,2200)));
    nodes=await this.ui();
    if(isNoteUi(nodes))return true;
    if(gridNotes(nodes).length)return false;
    this.adb.logIncident?.({kind:'grid_note_unexpected',labels:nodes.map(label).filter(Boolean).slice(0,20)});
    await this.back();return false;
  }
  // Back from a note opened by openGridNote to the profile grid.
  async leaveNote(){
    for(let attempt=0;attempt<2;attempt++){
      await this.back();await this.adb.wait(Math.round(between(this.random,400,900)));
      const nodes=await this.ui();
      if(!isNoteUi(nodes))return;
    }
    failed('GRID_NOTE_NOT_CLOSED');
  }
  async assertProfile(){
    // Read only: a recovery eligibility check must never dismiss an overlay.
    await this.guard();
    if(!isProfileUi(await this.adb.ui()))failed('PROFILE_RESTORE_UNCONFIRMED');
  }
  // One Back off an open profile, so that its link opens the page anew. XHS answers a link to
  // the profile it already shows from its own cache, with no request. False: none was open.
  async leaveProfile(){
    if(!isProfileUi(await this.ui()))return false;
    await this.back();return true;
  }
  // One pull down on the grid of an open profile: XHS asks for its first page again, no link needed.
  async pullToRefresh(control={}){return this.swipe(-1,control);}
  async restoreProfile(userId){
    await this.openProfile(userId);
    for(let attempt=0;attempt<8;attempt++){
      // UI establishes the page type; the capture validates the requested UID.
      if(isProfileUi(await this.ui()))return;
      if(attempt<7)await this.adb.wait(1000);
    }
    failed('PROFILE_RESTORE_UNCONFIRMED');
  }
  async openPlace(observedUrl){
    let url;try{url=new URL(observedUrl);}catch{failed('PLACE_OBSERVED_URL_REQUIRED');}
    if(url.protocol!=='https:'||!['www.xiaohongshu.com','xiaohongshu.com'].includes(url.hostname)||url.username||url.password)failed('PLACE_OBSERVED_URL_REQUIRED');
    await this.shell('am','start','-a','android.intent.action.VIEW','-d',url.href,'-p','com.xingin.xhs');
  }
  async comments(){
    const nodes=await this.ui();
    const controls=nodes.filter(n=>n.center&&/^(?:共\s*)?\d+\s*条评论$|^评论(?:\s*\d+)?$|^Comments?(?:\s*\d+)?$/i.test(label(n)));
    // A note without comments opens the composer when its comment control is
    // tapped. Never tap it then; scrolling still reveals the (empty) list.
    const empty=nodes.some(n=>/^(?:还没有评论哦|抢首评|这里还没有评论)/.test(label(n)))||(controls.length===1&&/^(?:评论|Comments?)\s*0$/i.test(label(controls[0])));
    if(controls.length===1&&!empty){
      await this.tap(controls[0]);await this.adb.wait(350);
      if(await this.composerOpen()){
        // Nothing is typed; leave the composer and record it for review.
        this.adb.logIncident?.({kind:'comment_composer_closed'});await this.back();return false;
      }
      return true;
    }
    await this.swipe();return false;
  }
  async composerOpen(){
    const nodes=await this.ui();
    return nodes.some(n=>n.package==='com.xingin.xhs'&&n.class==='android.widget.EditText'&&n.focused==='true');
  }
  async back(){await this.shell('input','keyevent','4');await this.adb.wait(350);}
  async waitForProfileFirstPage(responseReady=()=>false,control={}){
    // Opening the profile triggers its initial request. Keep the grid in place
    // until that response is observed so pagination begins at the first cursor.
    for(let attempt=0;attempt<8;attempt++){
      control.guard?.();
      if(responseReady())return;
      await this.adb.wait(500);
    }
    control.guard?.();
    if(!responseReady())failed('PHONE_FIRST_PAGE_UNOBSERVED');
  }
  async nextPage(responseReady=()=>false,{maxSwipes=12,guard=()=>{}}={}){
    if(!Number.isInteger(maxSwipes)||maxSwipes<1||maxSwipes>120)failed('INVALID_PAGE_SWIPE_LIMIT');
    // Two swipes that leave the screen unchanged mean scrolling is not reaching
    // the list (overlay, end of grid). Stop instead of swiping blind. After the
    // first, wait for the list end to load the way a person waits for the
    // spinner, instead of swiping again at once (12-05 18:37: three swipes in
    // 11 s at a stalled search end).
    let last=null,unchanged=0;
    for(let attempt=0;attempt<maxSwipes;attempt++){
      guard();if(responseReady())return;
      const before=(await this.swipe(1,{guard}))?.nodes;
      if(!before)continue;
      if(last!==null&&fingerprint(before)===last){
        if(++unchanged>=2){
          if(overlayIn(before)){
            const cleared=await this.tryVisionDismiss('UI_BLOCKED_BY_OVERLAY',before);
            if(cleared){unchanged=0;last=fingerprint(cleared);continue;}
          }
          this.blocked(before);
        }
        await this.adb.wait(Math.round(between(this.random,2500,6000)));guard();
      }else unchanged=0;
      last=fingerprint(before);
    }
    if(!responseReady())failed('PHONE_PAGE_RESPONSE_UNOBSERVED');
  }
  // A thumb scroll: varied column, length, slight drift and speed, then a
  // variable look at the result (occasionally a longer read or a small
  // correction back). Every 3-6 scrolls the look is a real read of the cards
  // (5-14 s): 12-05's search paging was 16 even 4-7 s scrolls in a row.
  // Returns the screen observed before the swipe.
  async swipe(direction=1,control={}){
    const nodes=await this.ui();const width=Math.max(...nodes.map(n=>n.center?n.center[0]+n.width/2:0));const height=Math.max(...nodes.map(n=>n.center?n.center[1]+n.height/2:0));
    if(width<200||height<400)failed('VIEWPORT_UNAVAILABLE');
    const r=this.random,x=width*between(r,.35,.65),drift=between(r,-40,40);
    const low=height*between(r,.70,.85),high=height*between(r,.22,.40);
    const [y0,y1]=direction<0?[high,low]:[low,high];
    await this.action(()=>{control.guard?.();return this.adb.shell('input','swipe',Math.round(x),Math.round(y0),Math.round(x+drift),Math.round(y1),String(Math.round(between(r,280,650))));});
    if(direction>0&&r()<.07){
      // Small correction back, as when a thumb overshoots (varied X + >=1.5s wait to avoid FAST_INPUT / identical-X bot fingerprint).
      const back=height*between(r,.08,.16),y=height*between(r,.35,.55);
      const xShift=(r()<.5?-1:1)*between(r,25,65);
      const xBack=Math.min(width*.8,Math.max(width*.2,x+xShift));
      await this.adb.wait(Math.round(between(r,1500,3200)));
      await this.action(()=>{control.guard?.();return this.adb.shell('input','swipe',Math.round(xBack),Math.round(y),Math.round(xBack+between(r,-25,25)),Math.round(y+back),String(Math.round(between(r,280,480))));});
    }
    if(direction>0&&(this.untilRead??=3+Math.floor(r()*4))>0)this.untilRead--;
    const read=direction>0&&this.untilRead===0;
    if(read)this.untilRead=3+Math.floor(r()*4);
    await this.adb.wait(Math.round(read?between(r,5000,14000):r()<.08?between(r,4000,8000):between(r,900,3500)));
    return {nodes};
  }
}
module.exports={XhsNavigation,SORT_LABELS,label,choose,discoveryTitle,searchUserRows,gridNotes,isNoteUi,isProfileUi,RED_ID,fansCount,overlayIn,RISK_WORDS};
