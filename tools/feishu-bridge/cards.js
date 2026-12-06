'use strict';
// Feishu interactive cards (JSON 2.0) for the bridge. Pure builders: no I/O.
// Every card is in English (a partner reads them); Chinese content from XHS is
// shown as-is. Buttons carry {op, id} in their callback value.
const OFFSET=8*3600000;
const {FOLLOW_UP,SEND_FOR}=require('./reply_flow');
const hhmm=ms=>ms?new Date(ms+OFFSET).toISOString().slice(5,16).replace('T',' '):'';
const PERSONAS={'web:xhs:default':'林夏 (web)','android:7e9c701e':'阿杰 (phone)','android:c7dee0b3':'小满 (phone)'};
const account=id=>PERSONAS[id]?`${PERSONAS[id]} · ${id}`:id;
const LETTER={dm:'D',post:'P',publish:'P',follow:'F'};
const tag=a=>(LETTER[a.kind]||'A')+a.id;
// Markdown in a card: keep user text from breaking the layout or making links
// (Feishu card markdown takes HTML entities for its special characters).
const md=s=>String(s??'').replace(/[*_~`\[\]<>]/g,c=>'&#'+c.charCodeAt(0)+';');
const fans=n=>n==null?'?':n>=10000?(n/10000).toFixed(n>=100000?0:1)+'w':String(n);
const profileUrl=p=>p.profile_url||(p.user_id?`https://www.xiaohongshu.com/user/profile/${p.user_id}`:'');

// Asking for off-platform contact gets XHS accounts restricted. System texts
// (DM proposals) are blocked on any contact ask; a person's relayed reply on
// explicit WeChat/phone/QQ/links. "怎么联系您比较方便" stays allowed for people.
const CONTACT=/(微信|薇信|威信|徽信|v信|加v|vx|wx|weixin|wechat|电话|手机号|qq|扣扣|二维码|https?:\/\/|www\.)/i;
const SYSTEM_CONTACT=new RegExp(CONTACT.source+'|联系方式|联系你|联系您|私聊|加我','i');

const STATE_VIEW={
 proposed:['Waiting for approval','orange'],approved:['Approved','green'],rejected:['Rejected','grey'],
 done:['Done','green'],failed:['Failed','red'],expired:['Expired','grey'],
};
const header=(title,template,subtitle)=>({title:{tag:'plain_text',content:title},template,...(subtitle?{subtitle:{tag:'plain_text',content:subtitle}}:{})});
const text=content=>({tag:'markdown',content});
const hr={tag:'hr'};
const button=(label,type,value)=>({tag:'button',text:{tag:'plain_text',content:label},type,width:'default',behaviors:[{type:'callback',value}]});
// A button that asks first (Feishu shows Confirm / Cancel before the callback).
const confirmButton=(label,type,value,title,body)=>({...button(label,type,value),confirm:{title:{tag:'plain_text',content:title},text:{tag:'plain_text',content:body}}});
const card=(head,elements,summary)=>({schema:'2.0',config:{update_multi:true,summary:{content:summary}},header:head,body:{elements}});

function decisionLine(a){
 const [label]=STATE_VIEW[a.state]||[a.state];
 const who=a.decided_by?` by ${String(a.decided_by).replace(/^feishu:/,'Feishu ')}`:'';
 const when=a.decided?` at ${hhmm(a.decided)}`:'';
 const result=a.result?.code?` — ${a.result.code}`:'';
 return `**${label}**${who}${when}${result}`;
}
// all: the callback value of an "Approve all" button for this kind of card
// (DM cards only; posts are always decided one by one).
function actions(a,blocked,all=null){
 if(a.state!=='proposed')return [text(decisionLine(a))];
 const out=[];
 if(blocked)out.push(text(`⚠️ **Blocked:** ${blocked}. Approve is disabled; reject it and fix the template.`));
 out.push({tag:'column_set',horizontal_spacing:'8px',columns:[
  ...(blocked?[]:[{tag:'column',width:'auto',elements:[button('Approve','primary_filled',{op:'approve',id:a.id})]}]),
  {tag:'column',width:'auto',elements:[button('Reject','danger',{op:'reject',id:a.id})]},
  ...(all&&!blocked?[{tag:'column',width:'auto',elements:[confirmButton('Approve all DMs','primary',all,'Approve all waiting DMs?',
   'Every DM card still waiting here is approved; each is sent from its own account in its next active block. DMs that ask for contact details are skipped.')]}]:[]),
 ]});
 out.push(text(`<font color='grey'>Or @bot: \`ok ${tag(a)}\` / \`reject ${tag(a)}\`${all?' / `ok all` (every waiting DM and follow)':''}</font>`));
 return out;
}
function dmBlocked(a){return SYSTEM_CONTACT.test(a.payload?.message||'')?'the message asks for contact details off XHS':null;}

function dmCard(a){
 const p=a.payload||{},[label,color]=STATE_VIEW[a.state]||[a.state,'blue'],url=profileUrl(p);
 return card(header(`DM ${tag(a)} · ${p.nickname||p.user_id}`,color,`${label} · ${account(a.device_id)}`),[
  text(`**KOL:** ${md(p.nickname||'?')} · ${fans(p.followers)} followers\n**Profile:** ${url?`[${md(url)}](${url})`:'?'}\n**From our account:** ${md(account(a.device_id))}`),
  hr,
  text(`**Message**\n${md(p.message||'')}`),
  ...(a.note?[text(`<font color='grey'>${md(a.note)}</font>`)]:[]),
  hr,
  ...actions(a,dmBlocked(a),{op:'approve_all',kind:'dm',id:a.id}),
 ],`DM ${tag(a)} to ${p.nickname||''}`);
}

function images(keys){
 const list=keys.filter(Boolean).slice(0,9);
 if(!list.length)return [];
 if(list.length===1)return [{tag:'img',img_key:list[0],alt:{tag:'plain_text',content:'photo'},scale_type:'fit_horizontal'}];
 return [{tag:'img_combination',combination_mode:list.length===2?'bisect':'trisect',img_list:list.map(img_key=>({img_key}))}];
}
function postCard(a,imageKeys=[]){
 const p=a.payload||{},[label,color]=STATE_VIEW[a.state]||[a.state,'blue'];
 const missing=(p.images||[]).length-imageKeys.filter(Boolean).length;
 return card(header(`Post ${tag(a)} · ${p.title||''}`,color,`${label} · ${account(a.device_id)}`),[
  text(`**Title:** ${md(p.title)}\n**Account:** ${md(account(a.device_id))}${p.persona?` · persona ${md(p.persona)}`:''}${p.theme?` · ${md(p.theme)}`:''}`),
  hr,
  text(md(p.content||'')),
  text(`**Tags:** ${(p.tags||[]).map(t=>'#'+md(t)).join(' ')||'-'}`),
  ...images(imageKeys),
  ...(missing>0?[text(`<font color='grey'>${missing} photo(s) could not be previewed</font>`)]:[]),
  hr,
  ...actions(a,null),
 ],`Post ${tag(a)}: ${p.title||''}`);
}

// One card for a batch of proposed follows; each row has its own buttons.
function followPlanCard(list,{day,group=null}={}){
 const open=list.filter(a=>a.state==='proposed').length;
 const rows=list.flatMap(a=>{
  const p=a.payload||{},url=profileUrl(p);
  const who=`**${tag(a)}** [${md(p.nickname||p.user_id)}](${url}) · ${fans(p.followers)} · ${md(account(a.device_id))}`;
  if(a.state!=='proposed')return [text(`${who}\n${decisionLine(a)}`)];
  return [{tag:'column_set',horizontal_spacing:'8px',columns:[
   {tag:'column',width:'weighted',weight:4,vertical_align:'center',elements:[text(`${who}\nAuto-approves after ${hhmm(a.auto_at)} unless rejected`)]},
   {tag:'column',width:'auto',vertical_align:'center',elements:[button('Approve','primary',{op:'approve',id:a.id})]},
   {tag:'column',width:'auto',vertical_align:'center',elements:[button('Reject','danger',{op:'reject',id:a.id})]},
  ]}];
 });
 return card(header(`Follow plan${day?' · '+day:''}`,open?'blue':'grey',`${list.length} follow(s), ${open} waiting`),[
  ...rows,hr,
  ...(group&&open>1?[confirmButton(`Approve all (${open})`,'primary_filled',{op:'approve_all',group},'Approve all waiting follows?',
   `The ${open} follows still waiting on this card are approved.`)]:[]),
  text(`<font color='grey'>Or @bot: \`reject F<id>\` / \`ok F<id>\` / \`ok all F\`</font>`),
 ],`Follow plan: ${list.length} creators`);
}

// The reply flow block: the local model's reading, then the three buttons
// (Send the one fixed follow-up / Save the WeChat ID, editable / Skip), or
// what a person already did.
const CLASS_LABEL={interested:'Interested',question:'Asks a question',declined:'Declined',gave_contact:'Gave a contact',other:'Other',unclassified:'Not classified (local model unavailable)'};
function flowElements(t,flow){
 if(!flow)return [];
 const out=[hr];
 const by=flow.by==='model'?'local DeepSeek':'rules only, local model unavailable';
 out.push(text(`**Reading:** ${CLASS_LABEL[flow.class]||md(flow.class)} <font color='grey'>(${by})</font>
**WeChat ID found:** ${flow.wechat?'`'+md(flow.wechat)+'`':'none'}`));
 const who=flow.actionBy?` by ${String(flow.actionBy).replace(/^feishu:/,'Feishu ')}`:'',when=flow.actionAt?` at ${hhmm(flow.actionAt)}`:'';
 if(flow.action==='sent')return [...out,text(`**Follow-up queued**${flow.activityId?` as D${flow.activityId}`:''}${who}${when}: ${md(flow.sentText||FOLLOW_UP)}`)];
 if(flow.action==='saved')return [...out,text(flow.already?`**Not saved** \`${md(flow.saved)}\`${who}${when}: the creator already has a WeChat ID in ROCK-HOUSE (never overwritten).`:
  `**WeChat ID saved** \`${md(flow.saved)}\`${who}${when}: the creator is now contactable in ROCK-HOUSE.`)];
 if(flow.action==='pending')return [...out,text(`**WeChat ID kept** \`${md(flow.saved)}\`${who}${when}: `+(flow.error?`<font color='red'>${md(flow.error)}</font>; retried every hour.`:'written to ROCK-HOUSE as soon as the save helper is available.'))];
 if(flow.action==='skipped')return [...out,text(`**Skipped**${who}${when}.`)];
 if(flow.action==='superseded')return [...out,text(`<font color='grey'>A newer reply came in: see the card below.</font>`)];
 const value=op=>({op,key:t.device_id+'|'+t.user_id,for:flow.for});
 const row=[];
 if(SEND_FOR.has(flow.class))row.push({tag:'column',width:'auto',elements:[button(`Send "${FOLLOW_UP}"`,'primary_filled',value('dm_send'))]});
 row.push({tag:'column',width:'auto',elements:[button('Skip','default',value('dm_skip'))]});
 if(SEND_FOR.has(flow.class))out.push(text(`Suggested follow-up (the one fixed line): **${FOLLOW_UP}**`));
 if(flow.error)out.push(text(`<font color='red'>${md(flow.error)}</font>`));
 out.push({tag:'column_set',horizontal_spacing:'8px',columns:row});
 if(flow.wechat)out.push({tag:'form',name:'wechat_form',elements:[
  {tag:'input',name:'wechat',default_value:flow.wechat,placeholder:{tag:'plain_text',content:'WeChat ID'},width:'fill',max_length:30},
  {tag:'button',name:'save_wechat',text:{tag:'plain_text',content:'Save WeChat ID'},type:'primary',width:'default',form_action_type:'submit',
   behaviors:[{type:'callback',value:value('dm_save')}]},
 ]});
 return out;
}

// A KOL replied: the whole thread, so a person can answer from Feishu.
function threadCard(t,{activityId=null,flow=null}={}){
 const url=profileUrl(t),me=(PERSONAS[t.device_id]||t.device_id).replace(/ \(.*\)$/,'');
 const lines=(t.messages||[]).slice(-30).map(m=>`${m.dir==='in'?'🟢 **'+md(t.nickname||'KOL')+'**':'⚪ **'+md(me)+' (us)**'}${m.at?` <font color='grey'>${hhmm(m.at)}</font>`:''}\n${md(m.text)}`);
 return card(header(`KOL replied · ${t.nickname||t.user_id}`,'turquoise',account(t.device_id)),[
  text(`**KOL:** ${md(t.nickname||'?')}\n**Profile:** ${url?`[${md(url)}](${url})`:'?'}\n**On our account:** ${md(account(t.device_id))}`),
  hr,
  text(lines.join('\n\n')||'(no messages)'),
  hr,
  text(`To answer, **reply to this card** and @bot with the text. It is sent from ${md(me)} in its next active block.\n<font color='grey'>Never ask for WeChat, phone numbers or links in XHS DMs: the account gets restricted.</font>`),
  ...(activityId?[text(`<font color='grey'>Last relayed reply: D${activityId}</font>`)]:[]),
  ...flowElements(t,flow),
 ],`${t.nickname||''} replied`);
}

module.exports={CLASS_LABEL,dmCard,postCard,followPlanCard,threadCard,tag,CONTACT,SYSTEM_CONTACT,PERSONAS,dmBlocked,profileUrl,hhmm};
