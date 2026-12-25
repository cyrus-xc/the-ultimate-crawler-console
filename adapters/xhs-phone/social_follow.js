'use strict';
// Part of XhsSocial: find a creator, read a few notes the way a person does, and follow.
const {label,searchUserRows}=require('./navigation');
const {fail,enclosing,isProfile,profileName,profileRedId,isNote,searchTabs,noteCards,onProfile,imageCount,profileControls,followState,riskLabels}=require('./social_screen');
const withFollow=Base=>class SocialFollow extends Base {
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
};

module.exports={withFollow};
