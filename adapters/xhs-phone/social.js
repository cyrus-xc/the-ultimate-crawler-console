'use strict';
// Human activity on the XHS phone App: follow, DM, inbox/thread reading and
// note publishing. Everything is reached the way a person does it (home ->
// search -> user -> profile), never through a profile/note deep link. Screens
// are recognised from uiautomator dumps of XHS 9.56 on the GM1910
// (test/fixtures/xhs-phone-social). Every pause and gesture is drawn from a
// range; nothing here waits a fixed time.
const fs=require('node:fs'),path=require('node:path');
const {writeAndroidClipboard}=require('../../android/android_clipboard');
const {XhsNavigation,label,discoveryTitle,searchUserRows,isNoteUi,RED_ID}=require('./navigation');
const {knownIdentity}=require('./identity');
const {wakeScreen}=require('./screen');

const XHS='com.xingin.xhs';
const OWNER='local:phone-activity';
const ROUTES=['/follow','/dm','/inbox','/thread','/publish','/topics'];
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
const own=nodes=>nodes.filter(n=>!n.package||n.package===XHS);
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
// The English wordings are guesses (no refused send seen on the Redmi yet).
const DM_REFUSED=/发送失败|消息发送失败|对方(?:已)?(?:关闭|设置了)(?:私信|消息)|无法(?:给对方)?发送|你已被对方|已将你拉黑|对方暂不接收|被对方拒收|Failed to send|Message (?:failed|not sent)|Couldn't send|Unable to send|blocked you|not accepting messages/i;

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

// ---- chats ------------------------------------------------------------------
const TIME_ZH=/^(?:刚刚|\d+分钟前|\d+小时前|\d{1,2}:\d{2}|昨天(?:\s*\d{1,2}:\d{2})?|前天(?:\s*\d{1,2}:\d{2})?|星期[一二三四五六日天](?:\s*\d{1,2}:\d{2})?|\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2})?|\d{4}-\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2})?|\d{4}年\d{1,2}月\d{1,2}日(?:\s*\d{1,2}:\d{2})?)$/;
// The Redmi's English build: "1:18 PM" and "Tue" seen (12-05); "2d ago" on its
// profile grid. Yesterday / Just now / N m|h ago are the same build's wording.
const CLOCK_EN='\\d{1,2}:\\d{2}\\s?[AP]M';
const WEEKDAYS_EN=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const TIME_EN=new RegExp(`^(?:Just now|\\d+\\s?(?:m|mins?|minutes?|h|hrs?|hours?|d|days?)\\s+ago|${CLOCK_EN}|(?:Yesterday|${WEEKDAYS_EN.join('|')})(?:\\s+${CLOCK_EN})?|\\d{1,2}-\\d{1,2}\\s+${CLOCK_EN}|\\d{4}-\\d{1,2}-\\d{1,2}\\s+${CLOCK_EN})$`,'i');
const TIME={test:s=>TIME_ZH.test(s)||TIME_EN.test(s)};
const CHAT_NOTICE=/^对方关注或回复你之前|^以下为新消息|^你们已互相关注|^你已关注对方|^打个招呼|^消息已发出，但被对方拒收|^内容由AI生成/;
const DAY=86400000,TZ=8*3600000;
// XHS shows phone-local (Asia/Shanghai) times; returns epoch ms or null.
function parseXhsTime(text,now=Date.now()){
 const t=String(text||'').trim();if(!t)return null;
 const local=now+TZ,today=Math.floor(local/DAY)*DAY-TZ;
 // "1:18 PM": 12 AM is midnight, 12 PM noon.
 const hm=(s,base)=>{const m=s.match(/(\d{1,2}):(\d{2})(?:\s?([AP])M)?/i);if(!m)return base;
  const h=m[3]?(+m[1])%12+(/p/i.test(m[3])?12:0):+m[1];return base+h*3600000+(+m[2])*60000;};
 const weekday=want=>today-(((new Date(local).getUTCDay()-want)+7)%7||7)*DAY;
 let m;
 if(t==='刚刚'||/^just now$/i.test(t))return now;
 if((m=t.match(/^(\d+)分钟前$/)))return now-m[1]*60000;
 if((m=t.match(/^(\d+)小时前$/)))return now-m[1]*3600000;
 if((m=t.match(/^(\d+)\s?(m|mins?|minutes?|h|hrs?|hours?|d|days?)\s+ago$/i)))return now-m[1]*({m:60000,h:3600000,d:DAY}[m[2][0].toLowerCase()]);
 if(/^\d{1,2}:\d{2}(?:\s?[AP]M)?$/i.test(t))return hm(t,today);
 if(t.startsWith('昨天')||/^yesterday\b/i.test(t))return hm(t,today-DAY);
 if(t.startsWith('前天'))return hm(t,today-2*DAY);
 if((m=t.match(/^星期([一二三四五六日天])/)))return hm(t,weekday('日一二三四五六'.indexOf(m[1]==='天'?'日':m[1])));
 if((m=t.match(new RegExp(`^(${WEEKDAYS_EN.join('|')})\\b`,'i'))))return hm(t,weekday(WEEKDAYS_EN.findIndex(d=>d.toLowerCase()===m[1].toLowerCase())));
 const date=(y,mo,d)=>Date.UTC(y,mo-1,d)-TZ;
 if((m=t.match(/^(\d{4})(?:-|年)(\d{1,2})(?:-|月)(\d{1,2})日?/)))return hm(t.slice(m[0].length),date(+m[1],+m[2],+m[3]));
 if((m=t.match(/^(\d{1,2})-(\d{1,2})/))){
  const year=new Date(local).getUTCFullYear();let at=hm(t.slice(m[0].length),date(year,+m[1],+m[2]));
  if(at>now+DAY)at=hm(t.slice(m[0].length),date(year-1,+m[1],+m[2]));
  return at;
 }
 return null;
}
// Conversation rows between the inbox's three header buttons and the
// "你可能感兴趣的人" / "Recommended for You" recommendations (or the tab bar).
function inboxThreads(nodes,now=Date.now()){
 const {width,height}=viewport(nodes);
 const header=Math.max(0,...nodes.filter(n=>INBOX_HEADER_DESC.test(n['content-desc']||'')).map(n=>rect(n)[3]),...inboxTopNodes(nodes).map(n=>rect(n)[3]));
 const stop=Math.min(height,...nodes.filter(n=>INBOX_END.includes(label(n))||['首页','Home'].includes(n['content-desc'])).map(n=>rect(n)[1]));
 const rows=nodes.filter(n=>clickable(n)&&rect(n)[1]>=header&&rect(n)[3]<=stop&&rect(n)[2]-rect(n)[0]>=width*.85&&rect(n)[3]-rect(n)[1]>=120&&rect(n)[3]-rect(n)[1]<=480);
 const seen=new Set(),threads=[];
 for(const row of rows.sort((a,b)=>area(rect(a))-area(rect(b)))){
  const r=rect(row),key=r.join(',');if([...seen].some(k=>inside(k.split(',').map(Number),r)||inside(r,k.split(',').map(Number))))continue;
  // A row may be two views of one box; the English build labels it with a
  // summary ("Event notifications，Unread，…，Tue") that is not a line of text.
  const box=nodes.filter(n=>rect(n)?.join(',')===key);
  const texts=textsIn(nodes,r).filter(t=>!box.includes(t)).sort((a,b)=>rect(a)[1]-rect(b)[1]||rect(a)[0]-rect(b)[0]);
  if(texts.some(t=>NOT_FOLLOWED.test(label(t))))continue;
  const time=texts.find(t=>TIME.test(label(t))&&rect(t)[0]>width*.6);
  const badge=texts.find(t=>/^\d{1,3}\+?$/.test(label(t))&&t!==time&&rect(t)[2]-rect(t)[0]<160&&rect(t)[0]>width*.75);
  const rest=texts.filter(t=>t!==time&&t!==badge);
  if(!rest.length)continue;
  const name=rest[0],lines=rest.slice(1).filter(t=>rect(t)[1]>=rect(name)[3]-10);
  seen.add(key);
  // The English build shows a dot, not a count: its row reads "…，Unread，…".
  const dot=box.some(n=>/(?:^|[，,])\s*(?:Unread|未读)\s*(?:[，,]|$)/i.test(n['content-desc']||''));
  threads.push({nickname:label(name),last_text:lines.map(label).join(' ').trim(),unread:badge?parseInt(label(badge),10):dot?1:0,
   ...(time?{at_text:label(time),at:parseXhsTime(label(time),now)}:{}),_row:row});
 }
 return threads.sort((a,b)=>rect(a._row)[1]-rect(b._row)[1]);
}
const chatInput=nodes=>{const {height}=viewport(nodes);return nodes.filter(n=>/EditText$/.test(n.class||'')&&n.center&&n.center[1]>height*.4).sort((a,b)=>b.center[1]-a.center[1])[0]||null;};
const isChat=(nodes,nickname)=>!!chatInput(nodes)&&!isEditor(nodes)&&nodes.some(n=>sameName(label(n),nickname)&&rect(n)[1]<400);
// The chat's text views between the title bar and the input box.
function chatTexts(nodes){
 const {width}=viewport(nodes),input=chatInput(nodes);
 const list=nodes.filter(n=>/RecyclerView$/.test(n.class||'')).sort((a,b)=>area(rect(b))-area(rect(a)))[0];
 const top=list?rect(list)[1]:400,bottom=Math.min(list?rect(list)[3]:Infinity,input?rect(input)[1]:Infinity);
 const texts=nodes.filter(n=>n.text&&/TextView$/.test(n.class||'')&&rect(n)[1]>=top&&rect(n)[3]<=bottom).sort((a,b)=>rect(a)[1]-rect(b)[1]);
 return {width,top,bottom,texts};
}
// A bubble sits beside its sender's avatar: on the right = ours, on the left =
// theirs. A long bubble fills the row and looks centered (Redmi 12-05: DM #36
// went out but read as a notice, so the send stayed unconfirmed). Without an
// avatar, left-aligned = theirs, right-aligned = ours, and centered texts are
// time separators or notices.
function chatMessages(nodes,now=Date.now()){
 const {width,top,bottom,texts}=chatTexts(nodes);
 const avatars=nodes.filter(n=>{const r=/ImageView$/.test(n.class||'')&&rect(n);if(!r)return false;const w=r[2]-r[0];
  return r[1]>=top&&r[3]<=bottom&&Math.abs(w-(r[3]-r[1]))<=8&&w>=width*.06&&w<=width*.14;}).map(rect);
 const side=r=>{const a=avatars.find(a=>Math.abs(a[1]-r[1])<=width*.06&&(a[0]>=r[2]||a[2]<=r[0]));return a?(a[0]>=r[2]?'out':'in'):null;};
 const messages=[];let at;
 for(const t of texts){
  const value=String(t.text).trim(),r=rect(t),left=r[0],right=width-r[2];
  if(!value||CHAT_NOTICE.test(value))continue;
  const dir=side(r);
  if(!dir&&Math.abs(left-right)<width*.08){if(TIME.test(value))at=parseXhsTime(value,now);continue;}
  messages.push({dir:dir||(right<left?'out':'in'),text:value,...(at!=null?{at}:{})});
 }
 return messages;
}
// Our exact message anywhere in the chat means it went out, whichever side it
// reads as: a retry must never send it twice.
const inChat=(nodes,wanted)=>chatTexts(nodes).texts.some(t=>normalizeText(t.text)===wanted);
function sendButton(nodes){
 const input=chatInput(nodes);if(!input)return null;
 const r=rect(input);
 // The English build (Redmi) labels it Send: DMs 84/85 found no 发送 (12-05).
 return nodes.find(n=>/^(?:发送|Send)$/i.test(label(n))&&clickable(n)&&n.center[1]>=r[1]&&n.center[1]<=r[3]&&n.center[0]>r[2])||null;
}

// ---- publish ----------------------------------------------------------------
function pickerTiles(nodes){
 const {width}=viewport(nodes);
 const tiles=nodes.filter(n=>clickable(n)&&/ImageView$/.test(n.class||'')&&rect(n)[2]-rect(n)[0]>=width*.25&&Math.abs((rect(n)[2]-rect(n)[0])-(rect(n)[3]-rect(n)[1]))<=8)
  .sort((a,b)=>rect(a)[1]-rect(b)[1]||rect(a)[0]-rect(b)[0]);
 return tiles.map(tile=>{const t=rect(tile);
  const circle=nodes.find(n=>clickable(n)&&n!==tile&&/FrameLayout$/.test(n.class||'')&&n.center[0]>(t[0]+t[2])/2&&n.center[1]<(t[1]+t[3])/2&&n.center[0]<t[2]&&n.center[1]>t[1]);
  const mark=circle&&nodes.find(n=>n.selected==='true'&&/^\d+$/.test(label(n))&&inside(rect(n),rect(circle)));
  return {tile,circle,order:mark?+label(mark):null};});
}
// Topic suggestions under the editor while a #tag is typed: "上海美食" + "12.3亿浏览".
const topicViews=t=>{const m=String(t||'').replace(/\s/g,'').match(/^([\d.]+)(亿|万|w|W|k|K|M|B)?次?(?:浏览|views?)$/i);if(!m)return null;return Math.round(Number(m[1])*({亿:1e8,万:1e4,w:1e4,W:1e4,k:1e3,K:1e3,M:1e6,B:1e9}[m[2]]||1));};
// Rows are plain TextViews (real dump, 12-01): the name on the left, the
// count on the right, the name's box spanning the count's line.
function topicRows(nodes){
 const out=[];
 for(const v of nodes.filter(n=>topicViews(label(n))!==null)){
  const rv=rect(v),cy=(rv[1]+rv[3])/2;
  const name=nodes.find(n=>/TextView$/.test(n.class||'')&&n!==v&&label(n)&&topicViews(label(n))===null&&rect(n)&&rect(n)[2]<=rv[0]&&rect(n)[1]<=cy&&rect(n)[3]>=cy);
  if(name)out.push({tag:label(name).replace(/^#/,'').trim(),views:topicViews(label(v)),box:[rect(name)[0],rect(name)[1],rv[2],rect(name)[3]]});
 }
 return out;
}
// While a text field has the keyboard, the editor shows a second, small 发笔记 in
// its title bar, and the big one at the bottom lies under the keyboard: P75
// (12-03) tapped the big one, typed a key instead and published nothing. The
// topmost one is never covered.
const publishButton=nodes=>nodes.filter(n=>PUBLISH_BUTTON.test(label(n))&&clickable(n)&&rect(n)).sort((a,b)=>rect(a)[1]-rect(b)[1])[0]||null;
const editorFields=nodes=>{const edits=nodes.filter(n=>/EditText$/.test(n.class||'')).sort((a,b)=>rect(a)[1]-rect(b)[1]);return {title:edits[0]||null,content:edits[1]||null};};
const editorText=(node,hint)=>{const v=String(node?.text||'');return (Array.isArray(hint)?hint:[hint]).includes(v)?'':v;};
const normalizeText=s=>String(s||'').replace(/\r/g,'').replace(/[ \t]+\n/g,'\n').trim();
// The note editor keeps no blank lines: a pasted "\n\n" between paragraphs
// shows as one "\n" (Redmi dry run 12-03 16:27 hpc: P73's 261 characters
// showed as 258, one per paragraph break). Post text is compared that way.
const noteText=s=>normalizeText(s).replace(/\n{2,}/g,'\n');
// Where pasted text first differs from what the field shows, for the result
// detail (12-03: P73 failed PUBLISH_CONTENT_MISMATCH with no clue). Control,
// joiner/space, variation-selector and non-BMP characters are written as hex
// code points so newlines and emoji sequences can be compared.
const textDiff=(want,got)=>{
 const a=[...want],b=[...got];let i=0;while(i<a.length&&a[i]===b[i])i++;
 const show=c=>c.slice(Math.max(0,i-6),i+10).map(ch=>{const n=ch.codePointAt(0);return n<0x20||(n>=0x2000&&n<=0x206f)||(n>=0xfe00&&n<=0xfe0f)||n>0xffff?'<'+n.toString(16)+'>':ch;}).join('');
 return `at ${i}/${a.length} (field ${b.length}): want "${show(a)}" got "${show(b)}"`;
};

// ---- validation -------------------------------------------------------------
const CONTACT=/微信|weixin|wechat|v信|vx|威信|加v|手机号|电话|qq|http|www\.|\.com|\.cn|@/i;
function validate(route,body){
 if(!ROUTES.includes(route))fail('ACTIVITY_UNSUPPORTED');
 if(!body||typeof body!=='object'||Array.isArray(body))fail('INVALID_ACTIVITY');
 const nick=()=>{if(typeof body.nickname!=='string'||!body.nickname.trim()||body.nickname.length>64)fail('NICKNAME_REQUIRED');};
 if(body.user_id!==undefined&&!/^[a-f0-9]{24}$/.test(body.user_id))fail('INVALID_USER_ID');
 if(route==='/topics'){
  if(!Array.isArray(body.seeds)||!body.seeds.length||body.seeds.length>12||body.seeds.some(t=>typeof t!=='string'||!/^[^#\s]{1,20}$/.test(t)))fail('INVALID_TOPIC_SEEDS');
  if(typeof body.image!=='string'||!body.image)fail('INVALID_ACTIVITY');
 }
 if(route==='/follow'){nick();if(body.read_notes!==undefined&&(!Number.isInteger(body.read_notes)||body.read_notes<0||body.read_notes>6))fail('INVALID_READ_NOTES');
  if(body.followers!==undefined&&body.followers!==null&&!(Number.isFinite(body.followers)&&body.followers>=0))fail('INVALID_ACTIVITY');}
 if(route==='/dm'){
  nick();
  if(body.red_id!==undefined&&!(typeof body.red_id==='string'&&/^[^\s]{1,40}$/.test(body.red_id)))fail('INVALID_ACTIVITY');
  if(typeof body.message!=='string'||!body.message.trim()||body.message.length>500)fail('INVALID_MESSAGE');
  // Our accounts never ask for or give contact details or links.
  if(CONTACT.test(body.message))fail('DM_CONTACT_FORBIDDEN');
  if(body.dry_run!==undefined&&typeof body.dry_run!=='boolean')fail('INVALID_ACTIVITY');
 }
 if(route==='/thread')nick();
 if(route==='/publish'){
  // Publishing is public and cannot be taken back: every call, dry run
  // included, must say so explicitly.
  if(body.confirm_publish!==true)fail('PUBLISH_CONFIRMATION_REQUIRED');
  if(typeof body.title!=='string'||!body.title.trim()||[...body.title].length>20)fail('INVALID_TITLE');
  if(typeof body.content!=='string'||!body.content.trim()||[...body.content].length>900)fail('INVALID_CONTENT');
  const tags=body.tags??[];
  if(!Array.isArray(tags)||tags.length>10||tags.some(t=>typeof t!=='string'||!/^[^\s#@]{1,20}$/u.test(t)))fail('INVALID_TAGS');
  const images=body.images;
  if(!Array.isArray(images)||!images.length||images.length>18)fail('INVALID_IMAGES');
  for(const file of images){
   if(typeof file!=='string'||!path.isAbsolute(file)||!/\.(?:jpe?g|png|webp)$/i.test(file))fail('INVALID_IMAGES',file);
   let stat;try{stat=fs.statSync(file);}catch{fail('IMAGE_MISSING','item',path.basename(file));}
   if(!stat.isFile()||stat.size<100||stat.size>30*1024*1024)fail('INVALID_IMAGES',path.basename(file));
  }
  if(body.dry_run!==undefined&&typeof body.dry_run!=='boolean')fail('INVALID_ACTIVITY');
 }
 if(route==='/inbox'&&body.max_scrolls!==undefined&&(!Number.isInteger(body.max_scrolls)||body.max_scrolls<0||body.max_scrolls>5))fail('INVALID_ACTIVITY');
}

class XhsSocial {
 constructor(adb,{guard=()=>{},random=Math.random,signal,sleep,writeClipboard=writeAndroidClipboard,clipboardPort,searchInput='clipboard',textInput=searchInput==='clipboard',nav,now=Date.now,identify=()=>null}={}){
  this.identify=identify;this.adb=adb;this.guard=guard;this.random=random;this.signal=signal;this.writeClipboard=writeClipboard;this.now=now;
  this.clipboardPort=clipboardPort??adb.clipboardPort;this.searchInput=searchInput;
  // Chinese text (DM, post, topics) goes through the clipboard helper; a phone
  // can have it even when its searches use the XHS search link.
  this.textInput=textInput;
  this.nav=nav||new XhsNavigation(adb,{guard:async()=>guard(),writeClipboard,clipboardPort:this.clipboardPort,random,searchInput});
  this.sleep=sleep||(ms=>new Promise((resolve,reject)=>{
   const done=()=>{clearTimeout(timer);reject(signal.reason||Object.assign(Error('STOP_REQUESTED'),{code:'STOP_REQUESTED'}));};
   const timer=setTimeout(()=>{signal?.removeEventListener('abort',done);resolve();},ms);
   if(signal?.aborted)return done();signal?.addEventListener('abort',done,{once:true});
  }));
  this.trace=[];
 }
 between(min,max){return min+this.random()*(max-min);}
 async pause(min,max){this.guard();const ms=Math.round(this.between(min,max));await this.sleep(ms);this.guard();return ms;}
 async ui(){
  this.guard();const nodes=await this.nav.ui();
  if(nodes.some(n=>DENIED.test(label(n))))fail('XHS_ACCESS_RESTRICTED','platform');
  return nodes;
 }
 // Short feedback (toast/dialog) after one of our own actions: risk wording that
 // was not there before the tap (preTapLabels, from riskLabels) is about our account.
 actionRisk(nodes,preTapLabels){
  for(const [text,count] of riskLabels(nodes))if(count>(preTapLabels.get(text)||0)){
   this.adb.logIncident?.({kind:'platform_signal',labels:[text]});fail('XHS_ACCESS_RESTRICTED','platform',text);
  }
 }
 // The creator's own account is restricted: this item ends untapped, the phone is fine.
 targetRestricted(nodes){
  const banner=targetBanner(nodes);
  if(banner){this.adb.logIncident?.({kind:'target_restricted',labels:[banner]});fail('TARGET_ACCOUNT_RESTRICTED','item',banner);}
 }
 async tap(node,min=500,max=1400){this.guard();await this.adb.tap(node);await this.pause(min,max);}
 async key(...codes){this.guard();await this.adb.shell('input','keyevent',...codes.map(String));}
 async back(){await this.key(4);await this.pause(500,1300);}
 // Text keys go only into the expected EditText while it holds focus. Keys
 // that move focus or click (DPAD, TAB, ENTER) are never sent: a focused
 // button would take them (a DPAD walk once reached 发笔记 and published).
 async keysInto(find,codes,code='TEXT_FOCUS_LOST'){
  if(codes.some(k=>[19,20,21,22,23,61,66].includes(Number(k))))fail('UNSAFE_KEY');
  const nodes=await this.ui(),input=find(nodes);
  if(!input||!/EditText$/.test(input.class||'')||input.focused!=='true')fail(code);
  await this.key(...codes);
 }
 async launch(){this.guard();await this.adb.shell('monkey','-p',XHS,'-c','android.intent.category.LAUNCHER','1');await this.pause(700,1600);}
 async waitFor(predicate,code,{tries=5,min=500,max=1300}={}){
  let nodes;
  for(let attempt=0;attempt<tries;attempt++){nodes=await this.ui();if(predicate(nodes))return nodes;if(attempt<tries-1)await this.pause(min,max);}
  if(this.nav?.tryVisionDismiss&&['FOLLOW_UNCONFIRMED','PROFILE_UNCONFIRMED','SEARCH_RESULTS_UNOBSERVED','CHAT_UNCONFIRMED'].includes(code)){
   let cleared=null;
   try{cleared=await this.nav.tryVisionDismiss('UI_BLOCKED_BY_OVERLAY',nodes);}
   catch(err){if(err?.code==='VERIFICATION_REQUIRED')fail('VERIFICATION_REQUIRED','platform','PHONE_VISION_CAPTCHA');throw err;}
   if(cleared){
    nodes=await this.ui();
    if(predicate(nodes))return nodes;
   }
  }
  this.adb.logIncident?.({kind:'activity_ui_miss',code,labels:(nodes||[]).map(label).filter(Boolean).slice(0,30)});
  fail(code,'item',(nodes||[]).map(label).filter(Boolean).slice(0,12).join('|'));
 }
 // Varied thumb scroll; direction 1 reads further down.
 async scroll(nodes,direction=1){
  const {width,height}=viewport(nodes),x=width*this.between(.32,.68),low=height*this.between(.66,.82),high=height*this.between(.24,.40);
  const [y0,y1]=direction>0?[low,high]:[high,low];
  this.guard();await this.adb.shell('input','swipe',...[x,y0,x+this.between(-45,45),y1].map(Math.round),String(Math.round(this.between(260,650))));
  return this.pause(350,900);
 }
 async swipeAcross(node){
  const r=rect(node),row=(r[1]+r[3])/2+this.between(-60,60),w=r[2]-r[0];
  this.guard();await this.adb.shell('input','swipe',...[r[0]+w*this.between(.70,.85),row,r[0]+w*this.between(.15,.30),row+this.between(-25,25)].map(Math.round),String(Math.round(this.between(220,480))));
 }
 async returnHome(){
  // A playing video cannot be dumped (UI_DUMP_UNAVAILABLE): leave it with
  // Back, as a person would, and read the screen again (12-02 22:34, warm-up
  // left the Redmi on a video note right before the post).
  let nodes;
  try{nodes=await this.ui();}
  catch(error){if(error?.code!=='UI_DUMP_UNAVAILABLE')throw error;await this.back();nodes=await this.ui();}
  // At most two steps back (a person does not press Back again and again);
  // anything deeper is closed and reopened once.
  for(let depth=0;depth<2&&!isHome(nodes);depth++){
   const home=nodes.find(n=>label(n)==='首页'&&n['content-desc']==='首页'&&clickable(n));
   if(home&&tabBar(nodes))await this.tap(home,400,1000);else await this.back();
   nodes=await this.ui();
  }
  if(!isHome(nodes)){
   // A deep page stack: close and reopen XHS once, as a person would.
   this.guard();await this.adb.shell('am','force-stop',XHS);await this.pause(900,1800);await this.launch();
   nodes=await this.waitFor(isHome,'HOME_UNCONFIRMED',{tries:6,min:800,max:1600});
  }
  return nodes;
 }
 // Paste `text` through the phone clipboard into the input `find` returns.
 async paste(text,find,{toEnd=false}={}){
  this.guard();await this.writeClipboard(this.adb,text,{port:this.clipboardPort});
  await this.launch();
  // XHS can take a moment to redraw the page it left for the clipboard helper.
  const nodes=await this.waitFor(n=>!!find(n),'TEXT_INPUT_LOST',{tries:4,min:600,max:1400});const input=find(nodes);
  // Appending keeps the cursor where the last paste left it. Never move it
  // with DPAD keys: they walk focus out of the field onto buttons (发笔记),
  // where a later key press clicks them (this published two test notes).
  if(toEnd){if(input.focused!=='true')fail('TEXT_CURSOR_UNCONFIRMED');}
  else await this.tap(input,300,800);
  await this.keysInto(find,[279]);await this.pause(400,1000);
  return this.ui();
 }

 // ---- shared: search -> user -> profile -----------------------------------
 // The user is told apart from namesakes by the 用户 tab: exactly one row
 // with this nickname, or, when this user_id's 小红书号 is known, the one row
 // showing it, which the profile must show again before anything is tapped there.
 // Without a 小红书号, namesakes are told apart by the follower count we know:
 // the one row within 15% of it (12-04: 憨堡爱好者, 40.9万 fans, had namesakes).
 async openProfile(nickname,{redId=null,followers=null,userId=null}={}){
  // A phone that searches through XHS's own search link gets there from any
  // screen; only the typed search starts from home.
  if(this.searchInput==='clipboard')await this.returnHome();
  await this.pause(600,2200);
  await this.nav.search(nickname);
  let nodes=await this.waitFor(n=>!!searchTabs(n).users,'SEARCH_RESULTS_UNOBSERVED',{tries:6});
  await this.pause(900,2600);nodes=await this.ui();
  const {users}=searchTabs(nodes);
  if(users.selected!=='true')await this.tap(enclosing(nodes,users)||users,800,1800);
  nodes=await this.waitFor(n=>searchTabs(n).users?.selected==='true'&&(searchUserRows(n,nickname).length>0||n.some(x=>/无更多用户|没有找到|暂无|No more users|No results/i.test(label(x)))),'USER_RESULTS_UNOBSERVED',{tries:5});
  const named=searchUserRows(nodes,nickname);
  let rows=redId?named.filter(r=>r.redId===redId):named;
  if(!redId&&rows.length>1&&followers>0){
   const close=rows.filter(r=>r.fans!=null&&Math.abs(r.fans-followers)<=followers*.15);
   if(close.length===1)rows=close;
  }
  if(!rows.length)fail(redId&&named.length?'USER_IDENTITY_UNMATCHED':'USER_NOT_FOUND','item',nickname);
  if(rows.length>1){
   // When search namesakes cannot be disambiguated by redId/followers, fall back to
   // the verified 24-hex user_id profile link (e.g. 梁一口echo) and confirm nickname/redId on arrival.
   if(userId&&/^[a-f0-9]{24}$/i.test(String(userId))&&this.nav?.openProfile){
    this.trace.push('user_deeplink_fallback');
    await this.nav.openProfile(String(userId).toLowerCase());
    await this.pause(900,2000);
    nodes=await this.waitFor(n=>isProfile(n)&&profileName(n,nickname),'PROFILE_UNCONFIRMED',{tries:6});
    const shown=profileRedId(nodes);
    if(redId&&shown&&shown!==redId)fail('PROFILE_IDENTITY_MISMATCH','item',nickname);
    this.trace.push('profile');
    return nodes;
   }
   fail('USER_AMBIGUOUS','item',nickname);
  }
  this.trace.push('user_result');
  await this.tap(rows[0].node,900,2000);
  nodes=await this.waitFor(n=>isProfile(n)&&profileName(n,nickname),'PROFILE_UNCONFIRMED',{tries:6});
  // A profile without an ID line (verified) was reached from the row that
  // carried the ID; one that shows another ID is the wrong account.
  const shown=profileRedId(nodes);
  if(redId&&shown&&shown!==redId)fail('PROFILE_IDENTITY_MISMATCH','item',nickname);
  this.trace.push('profile');
  return nodes;
 }
 async backToProfile(nickname){
  for(let attempt=0;attempt<3;attempt++){
   await this.back();
   const nodes=await this.ui();
   if(onProfile(nodes,nickname))return nodes;
  }
  fail('PROFILE_RESTORE_UNCONFIRMED');
 }
 // Opens one image note from the grid, reads it 15-60 s, returns to profile.
 async readNote(nickname,opened){
  let nodes=await this.ui();
  for(let look=0;look<4;look++){
   const fresh=noteCards(nodes).filter(c=>!opened.has(c.title));
   if(fresh.length&&(look>0||this.random()<.7)){
    const card=fresh[Math.floor(this.random()*fresh.length)];
    opened.add(card.title);
    await this.tap(card.node,1000,2200);
    nodes=await this.waitFor(isNote,'NOTE_DETAIL_UNCONFIRMED',{tries:5});
    this.trace.push('note');
    const total=this.between(15000,60000);let spent=0;
    spent+=await this.pause(2500,7000);
    const images=imageCount(nodes);
    if(images.count>1&&images.node&&this.random()<.75){
     const swipes=1+Math.floor(this.random()*Math.min(4,images.count-1));
     for(let i=0;i<swipes&&spent<total;i++){await this.swipeAcross(images.node);spent+=await this.pause(1200,4200);}
    }
    while(spent<total-1500){
     nodes=await this.ui();
     if(!isNote(nodes))fail('NOTE_DETAIL_LOST');
     spent+=await this.scroll(nodes,this.random()<.12?-1:1);
     spent+=await this.pause(Math.min(2000,total-spent),Math.min(8000,Math.max(2000,total-spent)));
    }
    return this.backToProfile(nickname);
   }
   await this.scroll(nodes,1);await this.pause(800,2400);nodes=await this.ui();
   if(!onProfile(nodes,nickname))fail('PROFILE_GRID_LOST');
  }
  return null;
 }
 // Bring the header (follow/message buttons) back into view.
 async profileTop(nickname){
  // Scroll until the whole header shows: half-way up, the button row sits
  // under the collapsed title bar, which has a 关注 button of its own.
  const top=n=>isProfile(n)&&profileName(n,nickname)&&!!profileControls(n).message;
  let nodes=await this.ui();
  for(let i=0;i<6&&!top(nodes);i++){await this.scroll(nodes,-1);nodes=await this.ui();}
  if(!top(nodes))fail('PROFILE_UNCONFIRMED');
  return nodes;
 }

 // ---- routes -----------------------------------------------------------------
 async follow({nickname,user_id,read_notes=3,followers=null}){
  const identity=user_id?this.identify(user_id):null;
  let nodes=await this.openProfile(nickname,{redId:identity?.redId||null,followers:followers||identity?.followers||null});
  let state=followState(nodes);
  if(state?.state==='followed')return {state:'already',notes_read:0};
  this.targetRestricted(nodes);
  await this.pause(1500,5000);
  const opened=new Set();let read=0;
  for(let i=0;i<read_notes;i++){
   if(i>0)await this.pause(800,3500);
   const after=await this.readNote(nickname,opened);
   if(!after)break;read++;
  }
  if(read===0&&read_notes>0){
   // Creator grid may be video-only (skipped by uiautomator); still browse the grid naturally before tapping Follow.
   nodes=await this.ui();
   await this.scroll(nodes,1);await this.pause(2500,6000);
  }
  await this.profileTop(nickname);
  await this.pause(700,2600);
  // Read again right before the tap: what is on screen now is not its answer.
  nodes=await this.profileTop(nickname);state=followState(nodes);
  if(!state)fail('FOLLOW_CONTROL_UNAVAILABLE');
  if(state.state==='followed')return {state:'already',notes_read:read};
  this.targetRestricted(nodes);
  const preTapLabels=riskLabels(nodes);
  await this.tap(state.node,900,1800);
  this.trace.push('follow_tap');
  // The App may show something else for a moment after the tap (seen on the
  // Redmi: the follow had gone through, the profile was not shown for ~12 s).
  // Look a while longer, never tap again, and keep what was on screen.
  let visionTried=false;
  for(let attempt=0;attempt<6;attempt++){
   nodes=await this.ui();this.actionRisk(nodes,preTapLabels);
   // The 小红书号 seen here is kept with the follow: the DM to this creator
   // finds the same account among namesakes by it.
   if(isProfile(nodes)&&followState(nodes)?.state==='followed'){await this.pause(1500,4500);const red=profileRedId(nodes);return {state:'followed',notes_read:read,...(red?{red_id:red}:{})};}
   if(attempt===2&&!visionTried&&this.nav?.tryVisionDismiss){
    visionTried=true;
    let cleared=null;
    try{cleared=await this.nav.tryVisionDismiss('FOLLOW_UNCONFIRMED',nodes);}
    catch(err){if(err?.code==='VERIFICATION_REQUIRED')fail('VERIFICATION_REQUIRED','platform','PHONE_VISION_CAPTCHA');throw err;}
    if(cleared){
     nodes=await this.ui();this.actionRisk(nodes,preTapLabels);
     if(isProfile(nodes)&&followState(nodes)?.state==='followed'){await this.pause(1500,4500);const red=profileRedId(nodes);return {state:'followed',notes_read:read,...(red?{red_id:red}:{})};}
    }
   }
   await this.pause(...(attempt<3?[600,1400]:[2500,4500]));
  }
  fail('FOLLOW_UNCONFIRMED','item',nodes.map(label).filter(Boolean).slice(0,20).join('|'));
 }
 // toSend: a message will go out (reading a thread is fine with a muted creator).
 async openChat(nickname,{redId=null,followers=null,userId=null,toSend=false}={}){
  let nodes=await this.openProfile(nickname,{redId,followers,userId});
  if(toSend)this.targetRestricted(nodes);
  await this.pause(2000,7000);
  if(this.random()<.5){await this.scroll(nodes,1);await this.pause(1500,5000);nodes=await this.profileTop(nickname);}
  const {message}=profileControls(nodes);
  if(!message)fail('MESSAGE_CONTROL_UNAVAILABLE');
  await this.tap(message,900,2000);
  nodes=await this.waitFor(n=>isChat(n,nickname),'CHAT_UNCONFIRMED',{tries:6});
  this.trace.push('chat');
  return nodes;
 }
 async dm({nickname,message,dry_run=false,user_id,red_id,followers=null}){
  if(!this.textInput)fail('PHONE_TEXT_INPUT_UNSUPPORTED');
  // The same namesake check as a follow (12-04: DM #38 failed USER_AMBIGUOUS
  // although this user_id's 小红书号 was known): use follow identity + followers + user_id fallback.
  const ident=user_id?this.identify(user_id):null;
  const redId=red_id||ident?.redId||null;
  const knownFans=followers||ident?.followers||null;
  let nodes=await this.openChat(nickname,{redId,followers:knownFans,userId:user_id||null,toSend:true});
  const wanted=normalizeText(message);
  // A retry after an uncertain send must not send twice.
  if(inChat(nodes,wanted))return {state:'already'};
  await this.pause(1500,4500);
  nodes=await this.paste(message,chatInput);
  const typed=chatInput(nodes);
  if(!typed||normalizeText(typed.text)!==wanted){
   // Leave nothing half-typed behind.
   if(typed)await this.keysInto(chatInput,[123,...Array(Math.min(600,[...String(typed.text||'')].length+5)).fill(67)]);
   fail('DM_TEXT_MISMATCH');
  }
  await this.pause(1200,4000);
  nodes=await this.ui();const send=sendButton(nodes);
  if(!send){
   // Leave nothing half-typed behind: 84/85 left their text in the chat box.
   try{await this.keysInto(chatInput,[123,...Array(Math.min(600,[...String(chatInput(nodes)?.text||'')].length+5)).fill(67)]);}catch{}
   fail('DM_SEND_CONTROL_UNAVAILABLE');
  }
  if(dry_run){
   // Smoke runs stop here: clear the text and leave without sending.
   await this.keysInto(chatInput,[123,...Array(Math.min(600,[...String(chatInput(nodes)?.text||'')].length+5)).fill(67)]);
   nodes=await this.ui();
   if(normalizeText(chatInput(nodes)?.text)===wanted)fail('DM_DRY_RUN_CLEAR_FAILED');
   this.trace.push('dry_run_ready');await this.back();await this.back();
   return {state:'ready'};
  }
  const preTapLabels=riskLabels(nodes);
  await this.tap(send,1200,2600);
  this.trace.push('send_tap');
  for(let attempt=0;attempt<4;attempt++){
   nodes=await this.ui();this.actionRisk(nodes,preTapLabels);
   const refused=nodes.find(n=>DM_REFUSED.test(label(n)));
   if(refused)fail('DM_SEND_REFUSED','item',label(refused));
   const input=chatInput(nodes);
   if(inChat(nodes,wanted)&&normalizeText(input?.text)!==wanted){
    await this.pause(2000,6000);await this.back();
    return {state:'sent'};
   }
   await this.pause(700,1500);
  }
  fail('DM_SEND_UNCONFIRMED');
 }
 async openInbox(){
  const nodes=await this.returnHome();
  await this.pause(500,2000);
  // The bottom bar's tab ("消息", "Messages", "MessagesUnread"), never a profile's Message button.
  const {height}=viewport(nodes);
  const tab=nodes.find(n=>INBOX_TAB.test(n['content-desc']||'')&&clickable(n)&&rect(n)[1]>=height*.85);
  if(!tab)fail('INBOX_TAB_UNAVAILABLE');
  await this.tap(tab,900,2000);
  return this.waitFor(isInbox,'INBOX_UNCONFIRMED',{tries:5});
 }
 async inbox({max_scrolls}={}){
  let nodes=await this.openInbox();
  const now=this.now(),found=new Map();
  const scrolls=max_scrolls??Math.floor(this.random()*2);
  for(let i=0;;i++){
   for(const t of inboxThreads(nodes,now)){const {_row,...v}=t;const key=v.nickname+'\0'+(v.at_text||'');if(!found.has(key))found.set(key,v);}
   if(i>=scrolls||nodes.some(n=>INBOX_END.includes(label(n))))break;
   await this.scroll(nodes,1);await this.pause(900,2500);nodes=await this.ui();
  }
  await this.pause(1000,3000);
  return {threads:[...found.values()]};
 }
 async thread({nickname}){
  let nodes=await this.openInbox();
  const now=this.now();
  const row=inboxThreads(nodes,now).filter(t=>sameName(t.nickname,nickname));
  if(row.length>1)fail('THREAD_AMBIGUOUS','item',nickname);
  await this.pause(800,2500);
  if(row.length){
   await this.tap(row[0]._row,900,2000);
   nodes=await this.waitFor(n=>isChat(n,nickname),'CHAT_UNCONFIRMED',{tries:6});
  }else nodes=await this.openChat(nickname);
  await this.pause(2500,8000);
  nodes=await this.ui();
  const messages=chatMessages(nodes,this.now());
  await this.back();
  return {messages};
 }

 // ---- publish ------------------------------------------------------------------
 // Images go into the camera folder with descending mtimes, so the album shows
 // them newest-first in the requested order (verified against MediaStore).
 async pushImages(images){
  const stamp=new Date(this.now()+TZ).toISOString().replace(/[-:T]/g,'').slice(0,14);
  const base=Math.floor(this.now()/1000);
  const remote=images.map((file,i)=>`/sdcard/DCIM/Camera/IMG_${stamp.slice(0,8)}_${stamp.slice(8)}_${i+1}${path.extname(file).toLowerCase()}`);
  let offset=0;const offsets=images.map(()=>offset+=2+Math.floor(this.random()*20));
  // Last image first, a second apart: MIUI (Redmi) leaves date_modified empty
  // and orders by date_added, so the first image must be added last; phones
  // that keep date_modified get the descending mtimes as before.
  for(let i=images.length-1;i>=0;i--){
   if(i<images.length-1)await this.pause(1100,1800);
   this.guard();await this.adb.command(['push',images[i],remote[i]]);
   await this.adb.shell('touch','-m','-d','@'+(base-offsets[i]),remote[i]);
   await this.adb.shell('am','broadcast','-a','android.intent.action.MEDIA_SCANNER_SCAN_FILE','-d','file://'+remote[i]);
  }
  for(let attempt=0;attempt<5;attempt++){
   await this.pause(700,1500);
   const rows=String(await this.adb.shell('content','query','--uri','content://media/external/images/media','--projection','_data:date_modified:date_added'))
    .split('\n').map(line=>({file:(line.match(/_data=(.*?), date_modified=/)||[])[1],
     at:+((line.match(/date_modified=(\d+)/)||[])[1]||(line.match(/date_added=(\d+)/)||[])[1]||0)})).filter(r=>r.file);
   const newest=rows.sort((a,b)=>b.at-a.at).slice(0,remote.length).map(r=>r.file.replace(/^\/storage\/emulated\/0\//,'/sdcard/'));
   if(newest.join('\n')===remote.join('\n'))return remote;
  }
  await this.removeImages(remote).catch(()=>{});
  fail('PUBLISH_MEDIA_ORDER_UNCONFIRMED');
 }
 async removeImages(remote){
  for(const target of remote){
   await this.adb.shell('rm','-f',target);
   await this.adb.shell('am','broadcast','-a','android.intent.action.MEDIA_SCANNER_SCAN_FILE','-d','file://'+target);
  }
 }
 async pickImages(count){
  let nodes=await this.returnHome();
  await this.pause(800,2500);
  const plus=nodes.find(n=>PLUS_DESC.test(n['content-desc']||'')&&clickable(n));
  if(!plus)fail('PUBLISH_ENTRY_UNAVAILABLE');
  await this.tap(plus,900,1800);
  nodes=await this.waitFor(isPublishSheet,'PUBLISH_SHEET_UNCONFIRMED');
  await this.tap(nodes.find(n=>ALBUM_ENTRY.test(label(n))),1000,2200);
  nodes=await this.waitFor(isPicker,'ALBUM_UNCONFIRMED',{tries:6});
  const photos=nodes.find(n=>PHOTOS_TAB.test(label(n))&&rect(n)[1]<600);
  if(photos&&photos.selected!=='true'){await this.tap(enclosing(nodes,photos)||photos,800,1600);nodes=await this.waitFor(n=>isPicker(n)&&n.some(x=>PHOTOS_TAB.test(label(x))&&x.selected==='true'),'ALBUM_UNCONFIRMED');}
  let tiles=pickerTiles(nodes);
  if(tiles.some(t=>t.order!==null))fail('ALBUM_ALREADY_SELECTED');
  if(tiles.length<count||tiles.slice(0,count).some(t=>!t.circle))fail('ALBUM_TILES_UNAVAILABLE');
  await this.pause(1000,3000);
  for(let i=0;i<count;i++){
   await this.tap(tiles[i].circle,600,1500);
   nodes=await this.ui();tiles=pickerTiles(nodes);
   if(tiles[i]?.order!==i+1)fail('ALBUM_SELECTION_UNCONFIRMED');
  }
  const next=nodes.find(n=>clickable(n)&&nextWith(count).test(label(n)));
  if(!next)fail('ALBUM_SELECTION_UNCONFIRMED');
  this.trace.push('album_selected');
  await this.tap(next,1500,3000);
  nodes=await this.waitFor(isImageEdit,'IMAGE_EDIT_UNCONFIRMED',{tries:8,min:800,max:1800});
  await this.pause(1500,5000);
  await this.tap(nodes.find(n=>NEXT.test(label(n))&&clickable(n)),1500,3000);
  return this.waitFor(isEditor,'EDITOR_UNCONFIRMED',{tries:8,min:800,max:1800});
 }
 async fillEditor({title,content,tags=[]}){
  let nodes=await this.paste(title,n=>editorFields(n).title);
  if(editorText(editorFields(nodes).title,TITLE_HINTS)!==title)fail('PUBLISH_TITLE_MISMATCH');
  this.trace.push('title');
  await this.pause(1500,5000);
  nodes=await this.paste(content,n=>editorFields(n).content);
  const want=noteText(content),got=noteText(editorText(editorFields(nodes).content,CONTENT_HINTS));
  if(!got.startsWith(want))fail('PUBLISH_CONTENT_MISMATCH','item',textDiff(want,got));
  for(const [i,tag] of tags.entries()){
   await this.pause(1200,3500);
   // Tags go on a new line below the text; a picked topic ends with a space.
   nodes=await this.paste((i===0?(this.random()<.6?'\n':'\n\n'):'')+'#'+tag,n=>editorFields(n).content,{toEnd:true});
   await this.pause(600,1500);nodes=await this.ui();
   // Pick the exact topic suggestion when XHS offers it; otherwise a space
   // ends the tag as plain text.
   const exact=nodes.filter(n=>label(n)===tag&&/TextView$/.test(n.class||'')).map(n=>enclosing(nodes,n)).filter(r=>r&&textsIn(nodes,rect(r)).some(t=>topicViews(label(t))!==null));
   if(exact.length)await this.tap(exact[0],600,1400);
   else{
    // A space only into the focused text field, never onto a focused button.
    await this.keysInto(n=>editorFields(n).content,[62],'PUBLISH_FOCUS_LOST');
   }
  }
  nodes=await this.ui();
  const text=editorText(editorFields(nodes).content,CONTENT_HINTS);
  if(tags.some(t=>!text.includes('#'+t)))fail('PUBLISH_TAGS_MISMATCH');
  if(editorText(editorFields(nodes).title,TITLE_HINTS)!==title)fail('PUBLISH_TITLE_MISMATCH');
  return nodes;
 }
 // Leave the editor without publishing (dry run or failure): never saves.
 async discard(){
  for(let i=0;i<8;i++){
   const nodes=await this.ui();
   if(tabBar(nodes))return;
   const exit=nodes.find(n=>/^(?:退出|不保存|放弃|丢弃|Discard)$/.test(label(n))&&clickable(n));
   if(exit&&nodes.some(n=>/确定退出|保存|放弃|want to quit|Discard/i.test(label(n))))await this.tap(exit);
   else if(isPicker(nodes))await this.tap(nodes.find(n=>CLOSE_DESC.test(n['content-desc']||'')&&clickable(n)));
   else await this.back();
  }
  await this.returnHome();
 }
 // Is the note on our own 我 tab? null when that page could not be read.
 async noteOnMe(title,nodes){
  const me=nodes.find(n=>/^(?:我|Me)$/.test(n['content-desc']||'')&&clickable(n));
  if(me)await this.tap(me,1200,2500);
  const hasTitle=ns=>ns.some(n=>{const t=discoveryTitle(n);return label(n)!==t&&(t===title||(t.includes('…')&&title.startsWith(t.split('…')[0])&&t.split('…')[0].length>=4));});
  const mine=await this.ui();
  if(hasTitle(mine))return true;
  // Profile header widgets (e.g. 浏览记录/钱包 on Chinese OPPO builds) can push the note grid below the first viewport.
  if(isProfile(mine)&&!noteCards(mine).length){
   await this.scroll(mine,1);
   const scrolled=await this.ui();
   if(hasTitle(scrolled))return true;
   return isProfile(scrolled)||noteCards(scrolled).length>0?false:null;
  }
  return isProfile(mine)?false:null;
 }
 // What the screen showed, kept for the next diagnosis (P75 left none).
 publishMiss(code,nodes){this.adb.logIncident?.({kind:'activity_ui_miss',code,labels:(nodes||[]).map(label).filter(Boolean).slice(0,30)});}
 // After the one tap on 发笔记: 'published' (the note is on the 我 tab, or the App
 // said "Posted."), 'editor' (the last look still showed the editor) or
 // 'unknown'. Never taps again.
 async confirmPublished(title,preTapLabels){
  let nodes,posted=false;
  for(let attempt=0;attempt<8;attempt++){
   await this.pause(2500,6000);
   nodes=await this.ui();this.actionRisk(nodes,preTapLabels);
   if(isEditor(nodes))continue;
   if(!tabBar(nodes)){
    if(nodes.some(n=>POSTED.test(label(n)))){posted=true;this.trace.push('app_said_posted');}
    else this.publishMiss('PUBLISH_SCREEN_UNKNOWN',nodes);
    await this.back();continue;
   }
   if(await this.noteOnMe(title,nodes)||posted)return 'published';
  }
  if(posted)return 'published';
  const editor=isEditor(nodes);
  this.publishMiss(editor?'PUBLISH_NOT_SENT':'PUBLISH_UNCONFIRMED',nodes);
  return editor?'editor':'unknown';
 }
 async publish({title,content,tags=[],images,dry_run=false}){
  if(!this.textInput)fail('PHONE_TEXT_INPUT_UNSUPPORTED');
  const remote=await this.pushImages(images);
  this.trace.push('images_pushed');
  let published=false;
  try{
   await this.pickImages(images.length);
   await this.pause(2000,6000);
   await this.fillEditor({title,content,tags});
   await this.pause(2500,8000);
   // Read again right before the tap: when the keyboard closes, 存草稿 takes the
   // place of the small 发笔记. A dry run goes exactly this far.
   const nodes=await this.ui(),button=publishButton(nodes);
   if(!isEditor(nodes)||!button)fail('PUBLISH_CONTROL_UNAVAILABLE');
   if(editorText(editorFields(nodes).title,TITLE_HINTS)!==title)fail('PUBLISH_TITLE_MISMATCH');
   if(dry_run){this.trace.push('dry_run_ready');return {state:'ready'};}
   const preTapLabels=riskLabels(nodes);
   await this.tap(button,2000,4000);
   published=true;this.trace.push('publish_tap');
   const seen=await this.confirmPublished(title,preTapLabels);
   if(seen==='published')return {state:'published'};
   if(seen==='editor'){
    // The editor never closed, so the tap did nothing. Leave it without saving
    // (the next activity ran on top of P75's editor) and look at our own notes.
    await this.discard();
    const mine=await this.noteOnMe(title,await this.ui());
    if(mine)return {state:'published'};
    if(mine===false){published=false;fail('PUBLISH_NOT_SENT','item','the editor stayed open after the publish tap; nothing was published and the editor was closed');}
   }
   fail('PUBLISH_UNCONFIRMED','item','the note may have been published; do not retry blindly');
  }finally{
   if(!published){await this.discard().catch(()=>{});await this.removeImages(remote).catch(()=>{});}
  }
 }
 // Read topic suggestions and their view counts in the note editor, then
 // leave without saving: nothing is ever published from here.
 async topics({seeds,image}){
  if(!this.textInput)fail('PHONE_TEXT_INPUT_UNSUPPORTED');
  const remote=await this.pushImages([image]);
  const found=new Map(),content=n=>editorFields(n).content;
  try{
   await this.pickImages(1);
   await this.pause(2000,6000);
   for(const [i,seed] of seeds.entries()){
    await this.pause(1500,4500);
    const text='#'+seed;
    await this.paste(text,content,{toEnd:i>0});
    await this.pause(900,2000);
    let nodes=await this.ui(),seen=0;
    // The list shows ~4 rows; scroll it (inside the list only) up to twice.
    for(let page=0;page<3;page++){
     const rows=topicRows(nodes);let fresh=0;
     for(const {box,...r} of rows)if(!found.has(r.tag)){found.set(r.tag,{...r,seed});fresh++;}
     seen+=rows.length;
     if(page===2||rows.length<3||!fresh)break;
     const top=Math.min(...rows.map(x=>x.box[1])),bottom=Math.max(...rows.map(x=>x.box[3])),x=Math.round(rows[0].box[0]+this.between(60,260));
     this.guard();await this.adb.shell('input','swipe',...[x,bottom-this.between(30,60),x+this.between(-20,20),top+this.between(20,50)].map(Math.round),String(Math.round(this.between(300,600))));
     await this.pause(700,1500);nodes=await this.ui();
    }
    this.trace.push('topics:'+seen);
    await this.pause(800,2500);
    // Delete only what was typed, one character at a time, inside the field.
    await this.keysInto(content,Array([...text].length).fill(67),'TOPICS_FOCUS_LOST');
   }
  }finally{await this.discard().catch(()=>{});await this.removeImages(remote).catch(()=>{});}
  return {tags:[...found.values()]};
 }
 async run(route,body){
  validate(route,body);
  await wakeScreen(this.adb);
  if(route==='/topics')return this.topics(body);
  if(route==='/follow')return this.follow(body);
  if(route==='/dm')return this.dm(body);
  if(route==='/inbox')return this.inbox(body);
  if(route==='/thread')return this.thread(body);
  return this.publish(body);
 }
}

// ---- errors and lease -------------------------------------------------------
const PLATFORM=/^(?:ACCOUNT_REQUIRED|LOGIN_OR_VERIFICATION_REQUIRED|LOGIN_REQUIRED|VERIFICATION_REQUIRED|XHS_ACCESS_RESTRICTED|XHS_ACCOUNT_RESTRICTED|APP_VERSION_MISMATCH)$/;
const DEVICE=new Set(['DEVICE_UNAVAILABLE','DEVICE_REQUIRED','ADB_MISSING','INPUT_PERMISSION_REQUIRED','CLIPBOARD_REQUIRED','CLIPBOARD_PORT_BUSY','DEVICE_IDENTITY_MISMATCH','LEASE_LOST','DEVICE_CONTROL_LOST','UI_BLOCKED_BY_OVERLAY','APP_WARNING_DISMISS_FAILED','APP_WARNING_CANCEL_UNAVAILABLE']);
function normalize(error){
 const code=/^[A-Z][A-Z0-9_]+$/.test(error?.code||'')?error.code:'ACTIVITY_FAILED';
 const scope=PLATFORM.test(code)?'platform':error?.scope&&['platform','device','item'].includes(error.scope)?error.scope:DEVICE.has(code)?'device':'item';
 const e=Object.assign(Error(code),{code,scope});
 const detail=error?.detail||(error?.pause&&error.message!==code?error.message:null);
 if(typeof detail==='string')e.detail=detail.slice(0,300);
 return e;
}
// One activity under a lease: the caller's (as WebActivity holds one) or an
// external lease taken and released here.
async function runPhoneActivity({store,gateway,deviceId,transportFactory,searchInput='clipboard',textInput=searchInput==='clipboard',socialFactory},route,body,{guard=()=>{},signal,lease:given,random=Math.random,sleep}={}){
 try{validate(route,body);}catch(error){throw normalize(error);}
 let lease=given,heartbeat;const internal=new AbortController();
 if(!lease){
  try{lease=store.externalLease(deviceId,OWNER);}catch(error){throw Object.assign(Error('DEVICE_BUSY'),{code:'DEVICE_BUSY',scope:'item',detail:String(error.code||'')});}
  heartbeat=setInterval(()=>{try{store.heartbeat(lease);}catch(error){internal.abort(error);}},Math.max(10,Math.floor(store.leaseMs/3)));heartbeat.unref?.();
 }
 const merged=signal?AbortSignal.any([signal,internal.signal]):internal.signal;
 const context={signal:merged,random,guard:()=>{
  if(merged.aborted)throw typeof merged.reason?.code==='string'?merged.reason:Object.assign(Error('STOP_REQUESTED'),{code:'STOP_REQUESTED',scope:'item'});
  guard();store.assertLease(lease,{externalOnly:true});
 }};
 try{
  const adb=transportFactory({gateway,store,claim:{device_id:deviceId,lease},context});
  const social=(socialFactory||((a,o)=>new XhsSocial(a,o)))(adb,{guard:context.guard,random,signal:merged,sleep,searchInput,textInput,clipboardPort:adb.clipboardPort,identify:userId=>knownIdentity(store,userId)});
  const data=await social.run(route,body);
  context.guard();
  return data;
 }catch(error){throw normalize(error);}
 finally{
  // A caller lease stays the caller's, but no phone command may outlive this call.
  if(!heartbeat)try{await gateway.drain?.(lease);}catch{}
  if(heartbeat){
   clearInterval(heartbeat);
   try{await gateway.retire(lease);store.releaseExternal(lease);gateway.forgetReleased(lease);}
   catch{try{store.quarantine(deviceId,'ACTIVITY_CLEANUP_FAILED');}catch{}}
  }
 }
}
module.exports={XhsSocial,runPhoneActivity,validate,normalize,ROUTES,OWNER,
 parsers:{textDiff,noteText,publishButton,topicRows,topicViews,onProfile,profileName,userRows,profileControls,followState,noteCards,inboxThreads,chatMessages,inChat,sendButton,pickerTiles,editorFields,parseXhsTime,isProfile,isNote,isInbox,isChat,isEditor,isPicker,isHome}};
