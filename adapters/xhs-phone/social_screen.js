'use strict';
// What is on the screen of the XHS phone App: the parsers that follow, DM and publish share. They read uiautomator
// nodes and touch nothing.
const {label,discoveryTitle,isNoteUi,RED_ID}=require('./navigation');

const XHS='com.xingin.xhs';
const fail=(code,scope='item',detail)=>{throw Object.assign(Error(code),{code,scope,...(detail?{detail:String(detail).slice(0,300)}:{})});};

// ---- geometry ---------------------------------------------------------------
function rect(n){
 const m=String(n?.bounds||'').match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
 if(m)return m.slice(1).map(Number);
 return n?.center?[n.center[0]-(n.width||0)/2,n.center[1]-(n.height||0)/2,n.center[0]+(n.width||0)/2,n.center[1]+(n.height||0)/2]:null;
}
const inside=(a,b)=>!!a&&!!b&&a[0]>=b[0]&&a[1]>=b[1]&&a[2]<=b[2]&&a[3]<=b[3];
const area=r=>(r[2]-r[0])*(r[3]-r[1]);
const clickable=n=>n.clickable==='true'&&n.enabled!=='false'&&!!n.center;
function enclosing(nodes,node,predicate=clickable){
 const r=rect(node);
 return nodes.filter(n=>predicate(n)&&inside(r,rect(n))).sort((a,b)=>area(rect(a))-area(rect(b)))[0]||null;
}
const textsIn=(nodes,r)=>nodes.filter(n=>label(n)&&inside(rect(n),r));
function viewport(nodes){
 const width=Math.max(0,...nodes.map(n=>rect(n)?.[2]||0)),height=Math.max(0,...nodes.map(n=>rect(n)?.[3]||0));
 if(width<200||height<400)fail('VIEWPORT_UNAVAILABLE','item');
 return {width,height};
}
const sameName=(a,b)=>String(a||'').replace(/\s+/g,' ').trim()===String(b||'').replace(/\s+/g,' ').trim();

// ---- platform signals -------------------------------------------------------
// Shown by XHS itself; the transport already stops on login/verification.
const DENIED=/访问已被限制|检测到异常访问|安全验证|验证码|请先登录|账号已退出登录|Access (?:is )?restricted|unusual (?:access|activity)|Security (?:verification|restrictions?)|Account abnormal|Switch account|Verification code|Please log ?in|logged out/i;
// Feedback right after our own follow/send/publish tap. Checked only on short
// labels at that moment, so a note's body text cannot brake the account.
const ACTION_RISK=/操作(?:过于|太)?频繁|频繁操作|账号(?:存在)?异常|功能(?:暂时)?(?:已)?(?:被)?限制|已被限制|禁言|违反社区|社区规范|暂时无法(?:关注|私信|发送|发布)|关注(?:已)?达(?:到)?上限|今日关注|发送过于频繁/;
// The same words can be about the account on screen, not ours: a muted creator's
// profile says so in its header. OPPO follow #185 (12-22 08:05) took that banner
// for its own restriction: a 20 h brake and a device fault for nothing.
const TARGET_BANNER=/^(?:该|此|对方)(?:账号|帐号|用户|博主).{0,30}(?:禁言|封禁|封号|冻结|限制|违反|违规|异常)/;
const targetBanner=nodes=>nodes.map(label).find(t=>t.length<=40&&TARGET_BANNER.test(t))||null;
// Risk wording on screen and how often it shows. Taken right before our tap:
// only what shows up beyond it afterwards is an answer to the tap.
function riskLabels(nodes){
 const seen=new Map();
 for(const n of nodes){const t=label(n);if(t.length<=40&&ACTION_RISK.test(t))seen.set(t,(seen.get(t)||0)+1);}
 return seen;
}

// ---- screens ----------------------------------------------------------------
// Chinese labels from the GM1910 build; the English ones are the Redmi build's
// names for the same tabs (its home screen has not been dumped yet).
const TAB=[/^(?:首页|Home)$/i,/^(?:消息|Messages?)$/i,/^(?:我|Me)$/i];
const tabBar=nodes=>TAB.every(t=>nodes.some(n=>t.test(label(n))&&n.center))&&nodes.some(n=>/^(?:发布|release|Post|Publish|Create)$/i.test(n['content-desc']||''));
// Home is the selected 首页 tab; the 我 tab also has a (profile) 搜索 icon.
const isHome=nodes=>tabBar(nodes)&&nodes.some(n=>TAB[0].test(n['content-desc']||'')&&n.selected==='true')&&nodes.some(n=>['搜索','Search'].includes(label(n))&&clickable(n));
// A verified account (e.g. an actor, seen 12-05 on the Redmi) shows its title
// (演员) where others show their rednote ID; every profile shows its IP line.
const PROFILE_IP=/^IP(?:属地)?[：:]\s*\S+$/;
const PROFILE_TAB=/^(?:已选定)?笔记$|^Notes(?: selected)?$/i;
const isProfile=nodes=>nodes.some(n=>RED_ID.test(label(n))||PROFILE_IP.test(label(n)))&&nodes.some(n=>PROFILE_TAB.test(label(n)));
const profileRedId=nodes=>{for(const n of nodes){const m=label(n).match(RED_ID);if(m)return m[1];}return null;};
// The nickname in the profile header: above the 笔记/Notes tab row (note cards
// under it carry author names too), or in the top quarter when no tab shows.
// A header image or video pushes the name below the top quarter (12-05: 王宁,
// follow #91 failed PROFILE_UNCONFIRMED on his own profile).
const profileName=(nodes,nickname)=>{
 const tabs=nodes.filter(n=>PROFILE_TAB.test(label(n))&&rect(n));
 const limit=tabs.length?Math.min(...tabs.map(n=>rect(n)[1])):viewport(nodes).height*.25;
 return nodes.some(n=>sameName(label(n),nickname)&&rect(n)&&rect(n)[1]<limit);
};
const isNote=nodes=>isNoteUi(nodes)||nodes.some(n=>n['content-desc']==='评论框');
// The inbox's three header buttons; the Redmi's English build names them in
// English (dumped 12-05) and its tab reads "MessagesUnread" while one is unread.
const INBOX_HEADERS=[['赞和收藏','新增关注','评论和@'],['Likes & Saves','New followers','Comments & @']];
const INBOX_HEADER_DESC=/^(?:赞和收藏|新增关注|评论和@|Likes & Saves|New followers|Comments & @)\s*(?:按钮|Button)$/;
const INBOX_END=['你可能感兴趣的人','Recommended for You'];
const INBOX_TAB=/^(?:消息|Messages?)/i;
const INBOX_TOP_TITLE=/^(?:消息|Messages)$/i;
const INBOX_TOP_ACTION=/^(?:Create|发现群聊|创建群聊|发起群聊)(?:按钮|\s*Button)?$/i;
const inboxTopNodes=nodes=>{
 const {height}=viewport(nodes);
 return nodes.filter(n=>{const r=rect(n);return r&&r[3]<=height*.18&&(INBOX_TOP_TITLE.test(label(n))||INBOX_TOP_ACTION.test(label(n))||INBOX_TOP_ACTION.test(n['content-desc']||''));});
};
const isInboxTopBar=nodes=>{
 const top=inboxTopNodes(nodes);
 return top.some(n=>INBOX_TOP_TITLE.test(label(n)))&&top.some(n=>INBOX_TOP_ACTION.test(label(n))||INBOX_TOP_ACTION.test(n['content-desc']||''));
};
const isInbox=nodes=>INBOX_HEADERS.some(set=>set.every(t=>nodes.some(n=>label(n)===t)))||isInboxTopBar(nodes);
// The publish flow on both builds: GM1910 (Chinese) and the Redmi's English
// build (dumped 12-02: release / Choose from album / Drafts / Photos / closure /
// Next (1) / Filter / Next / Add a title / Add text / Post notes).
const ALBUM_ENTRY=/^(?:从相册选择|Choose from album)$/;
const PLUS_DESC=/^(?:发布|release|Post|Publish|Create)$/i;
const PHOTOS_TAB=/^(?:照片|Photos)$/;
const CLOSE_DESC=/^(?:关闭|closure)$/;
const NEXT=/^(?:下一步|Next)$/;
const nextWith=count=>new RegExp('^(?:下一步\\('+count+'\\)|Next \\('+count+'\\))$');
const PUBLISH_BUTTON=/^(?:发笔记|Post notes)$/;
// The App's own word after publishing from an account without a name (P112, 12-08).
const POSTED=/^(?:Posted\.|发布成功|笔记发布成功)/i;
const TITLE_HINTS=['添加标题','Add a title'],CONTENT_HINTS=['添加正文','Add text'];
const isPublishSheet=nodes=>nodes.some(n=>ALBUM_ENTRY.test(label(n)));
const isPicker=nodes=>nodes.some(n=>/^(?:草稿箱|Drafts)$/.test(label(n)))&&nodes.some(n=>PHOTOS_TAB.test(label(n)))&&nodes.some(n=>CLOSE_DESC.test(n['content-desc']||''));
const isImageEdit=nodes=>nodes.some(n=>/^(?:滤镜|Filter)$/.test(label(n)))&&nodes.some(n=>NEXT.test(label(n))&&clickable(n));
const isEditor=nodes=>nodes.some(n=>PUBLISH_BUTTON.test(label(n))&&clickable(n))&&nodes.filter(n=>/EditText$/.test(n.class||'')).length>=2;

function searchTabs(nodes){
 const {height}=viewport(nodes);
 const tab=name=>nodes.find(n=>name.test(label(n))&&rect(n)[1]<height*.3);
 return {all:tab(/^(?:全部|All)$/i),users:tab(/^(?:用户|Users)$/i)};
}
// A user result: the smallest clickable row holding the exact nickname and a
// follower count. Note cards by the same author carry no follower count.
function userRows(nodes,nickname){
 const rows=new Map();
 for(const name of nodes.filter(n=>sameName(label(n),nickname))){
  const container=enclosing(nodes,name,n=>clickable(n)&&n!==name);
  if(!container)continue;
  if(!textsIn(nodes,rect(container)).some(t=>/^(?:粉丝|Fans)[·\s]?[\d.]+[万亿kKmM]?$/i.test(label(t))))continue;
  rows.set(container.bounds||rect(container).join(','),{row:container,name});
 }
 return [...rows.values()];
}
const FOLLOWED=/^(?:已关注|互相关注|相互关注|Following|Friends)$/i;
const NOT_FOLLOWED=/^(?:关注|回关|Follow|Follow back)$/i;
const MESSAGE=/^(?:发私信|私信|Message)$/;
// The profile's follow control sits on the row of the message button; the
// "N 关注" count above it is a separate Button labelled with digits.
function profileControls(nodes){
 const message=nodes.find(n=>MESSAGE.test(label(n))&&enclosing(nodes,n));
 const msgRow=message?rect(enclosing(nodes,message)):null;
 const candidates=nodes.filter(n=>FOLLOWED.test(label(n))||NOT_FOLLOWED.test(label(n))).map(n=>({text:n,button:enclosing(nodes,n)}))
  .filter(c=>c.button&&!/\d/.test(label(c.button))&&(!msgRow||Math.abs(c.button.center[1]-(msgRow[1]+msgRow[3])/2)<=(msgRow[3]-msgRow[1])/2));
 const unique=[...new Map(candidates.map(c=>[rect(c.button).join(','),c])).values()];
 return {message:message?enclosing(nodes,message):null,follow:unique.length===1?unique[0]:null,ambiguous:unique.length>1};
}
function followState(nodes){
 const {follow,ambiguous}=profileControls(nodes);
 if(ambiguous)fail('FOLLOW_CONTROL_AMBIGUOUS');
 if(!follow)return null;
 return {state:FOLLOWED.test(label(follow.text))?'followed':'not_followed',node:follow.button};
}
// Profile grid cards ("笔记,<title>,来自<author>,<n>赞，"). Videos are skipped:
// uiautomator cannot dump a playing video page.
function noteCards(nodes){
 const {height}=viewport(nodes);
 return nodes.filter(n=>clickable(n)&&/^(?:笔记|图文|图片|Note|Image|Photo|Post)[,，]/i.test(label(n))&&rect(n)[3]<=height*.97&&rect(n)[1]>=0)
  .map(n=>({node:n,title:discoveryTitle(n)}));
}
// The profile header scrolls away with the grid; its cards still name the author.
// Any card (videos too) names its author: ",来自<nick>," / ", from <nick>,".
const byAuthor=(n,nickname)=>{const s=label(n),nick=String(nickname).trim();return s.includes(',来自'+nick+',')||s.includes(', from '+nick+',');};
const onProfile=(nodes,nickname)=>isProfile(nodes)&&profileName(nodes,nickname)||nodes.some(n=>clickable(n)&&byAuthor(n,nickname));
const imageCount=nodes=>{for(const n of nodes){const m=label(n).match(/^图片,第\d+张,共(\d+)张/);if(m)return {count:+m[1],node:n};}return {count:1,node:null};};

const DAY=86400000,TZ=8*3600000;
const normalizeText=s=>String(s||'').replace(/\r/g,'').replace(/[ \t]+\n/g,'\n').trim();

module.exports={XHS,fail,rect,inside,area,clickable,enclosing,textsIn,viewport,sameName,DENIED,targetBanner,riskLabels,tabBar,isHome,isProfile,
 profileRedId,profileName,isNote,INBOX_HEADER_DESC,INBOX_END,INBOX_TAB,inboxTopNodes,isInbox,ALBUM_ENTRY,PLUS_DESC,PHOTOS_TAB,CLOSE_DESC,NEXT,nextWith,
 PUBLISH_BUTTON,POSTED,TITLE_HINTS,CONTENT_HINTS,isPublishSheet,isPicker,isImageEdit,isEditor,searchTabs,userRows,NOT_FOLLOWED,profileControls,followState,
 noteCards,onProfile,imageCount,DAY,TZ,normalizeText};
