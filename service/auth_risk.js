'use strict';
// How this repository recognises that a platform refuses us or wants a person: by the words on a screen and by the name
// of a code. A leaf module, so that the adapters, the service and the watcher all read the same lists. No list here may
// lose a word because of one wrong hit: what is only sometimes wrong belongs in the check that asks (feed cards below).
const {codesOf}=require('./outage_codes');
const any=(...parts)=>new RegExp(parts.map(p=>p.source).join('|'),'i');

// ---- words on a screen ----
// A check or a login where the page should be. The phone transports stop on these at every look.
const ACCOUNT_RESTRICTED_TEXT=/安全限制|Account abnormal|切换账号|Switch account|Security restrictions?/i;
const VERIFICATION_TEXT=/安全验证|验证码|Verification code|보안 인증|인증 코드/i;
const LOGIN_TEXT=/请先登录|登录后|账号(?:已退出登录|下线提示)|Sign in|Log in|로그인/i;
const ACCOUNT_TEXT=any(VERIFICATION_TEXT,LOGIN_TEXT);
// XHS itself refuses us. Follow, DM, publishing and browsing stop on these at every look, also between the notes and
// comments of other people, so the list holds only what XHS says of our own account.
const DENIED_TEXT=/访问已被限制|检测到异常访问|安全验证|验证码|请先登录|账号已退出登录|Access (?:is )?restricted|unusual (?:access|activity)|Security (?:verification|restrictions?)|Account abnormal|Switch account|Verification (?:code|required)|Please log ?in|logged out/i;
// The same and more. With one of these in sight nothing is tapped away, and the phone stops. "该账号…" is about the
// other side.
const FORBIDDEN_SCREEN_RE=any(DENIED_TEXT,/安全限制|滑块|滑动验证|拼图验证|图形验证|短信验证|手机号登录|扫码登录|访问(?:被|受)限制|账号(?:异常|违规|封禁|下线提示)|(?<!该|此|对方)账号(?:存在|已被|被)(?:异常|违规|限制|封禁|冻结)|(?:操作|访问|发送)(?:过于|太)?频繁|频繁操作|请完成验证|slide to verify|security check|captcha|log ?in to|sign ?in to|please sign ?in|account (?:restricted|suspended|banned)|your account (?:is|was|has been) (?:temporarily )?(?:restricted|suspended|banned|abnormal)|보안 인증|인증 코드/);
// Wider lists for one question only: may something on this screen be tapped away without a person? The text may be of any length.
const AUTH_WORDS=/验证|登录|滑块|手机号|密码|Verif|Log ?in|Sign ?in|captcha|password|인증|로그인/i;
const RISK_WORDS=/异常|风险|频繁|违规|违反|禁言|限制|封禁|unusual|frequent|restrict|violat|suspend|abnormal|switch account|비정상|제한/i;
const BARE_AUTH_BTN_RE=/^(?:log ?in|sign ?in|登录|立即登录|登录\/注册|注册\/登录|로그인)$/i;
// The card of somebody's note in a feed or grid. Its title may hold any of these words.
const FEED_CARD_RE=/^(?:笔记|视频|图文|图片|Note|Video|Image|Photo|Post)(?:[,，]|\s{2,})[\s\S]+(?:来自|from )/i;

const nodeLabel=n=>String(n?.text||n?.['content-desc']||'').trim();
const isAccountRestrictedLabel=lbl=>{const s=typeof lbl==='string'?lbl.trim():'';return Boolean(s&&s.length<=120&&!FEED_CARD_RE.test(s)&&ACCOUNT_RESTRICTED_TEXT.test(s));};
const hasAccountRestrictedNode=nodes=>Array.isArray(nodes)&&nodes.some(n=>isAccountRestrictedLabel(nodeLabel(n)));
const deniedIn=nodes=>nodes.some(n=>DENIED_TEXT.test(nodeLabel(n)));
function hasAuthOrRiskNode(nodes){
  if(!Array.isArray(nodes)||!nodes.length)return false;
  for(const n of nodes){
    const lbl=nodeLabel(n);
    if(!lbl)continue;
    // Ignore ordinary feed cards whose titles might mention words like "login" or "异常"
    if(FEED_CARD_RE.test(lbl))continue;
    if(lbl.length<=120&&(FORBIDDEN_SCREEN_RE.test(lbl)||BARE_AUTH_BTN_RE.test(lbl)))return true;
  }
  return false;
}
// Why nothing on this screen may be tapped away: it could not be read, or it shows login, verification or risk wording.
function tapBlock(nodes){
  if(!Array.isArray(nodes)||!nodes.length)return 'screen_unreadable';
  const risky=l=>!FEED_CARD_RE.test(l)&&(AUTH_WORDS.test(l)||RISK_WORDS.test(l));
  return hasAuthOrRiskNode(nodes)||nodes.map(nodeLabel).some(risky)?'auth_or_risk_node':null;
}

// ---- names of codes ----
// The platform's own answer to our account or device: never ours to repair, never a question for a model.
const PLATFORM_SIGNALS=codesOf('verification','restriction','risk');
// The account is out until a person has looked at it.
const ACCOUNT_CODES=codesOf('auth','verification','restriction');
// Also a code that is not on the list but is named like one: the web crawlers make up their own.
const isAuthCode=code=>ACCOUNT_CODES.has(code)||/VERIFICATION|CAPTCHA|LOGIN|RESTRICT|BANNED/i.test(String(code||''));
// What such a code says of the account (accounts.auth_state), or null.
const authStateOf=code=>/VERIFICATION|CAPTCHA/i.test(code)?'verification_required':/LOGIN/i.test(code)?'expired':/RESTRICT|BANNED/i.test(code)?'restricted':null;
// On a phone an unverified App version stops the platform as well, until a person has looked.
const stopsPhonePlatform=code=>ACCOUNT_CODES.has(code)||code==='APP_VERSION_MISMATCH';

module.exports={ACCOUNT_RESTRICTED_TEXT,VERIFICATION_TEXT,LOGIN_TEXT,ACCOUNT_TEXT,DENIED_TEXT,FORBIDDEN_SCREEN_RE,AUTH_WORDS,RISK_WORDS,FEED_CARD_RE,
  nodeLabel,isAccountRestrictedLabel,hasAccountRestrictedNode,deniedIn,hasAuthOrRiskNode,tapBlock,PLATFORM_SIGNALS,ACCOUNT_CODES,isAuthCode,authStateOf,stopsPhonePlatform};
