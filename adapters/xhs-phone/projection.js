'use strict';
// Field aliases mirror native_phone_evidence_v4. Null is unknown, never zero.
const first=(o,...keys)=>{for(const k of keys)if(o?.[k]!==undefined&&o[k]!==null&&o[k]!=='')return o[k];return null;};
const redact=(x,key='')=>Array.isArray(x)?x.map(v=>redact(v)):x&&typeof x==='object'?Object.fromEntries(Object.entries(x).map(([k,v])=>[k,/token|cookie|authorization|session|shield|password|credential|secret|signature|^sign$|^sid$/i.test(k)?'[REDACTED]':redact(v,k)])):x;
const MIN_VALID_EPOCH_S=946684800; // 2000-01-01T00:00:00Z — never emit 1970 dates
const MAX_FUTURE_SKEW_MS=48*3600*1000;
function normalizeEpochMs(v,nowMs=Date.now()){
 if(v===null||v===undefined||typeof v==='boolean')return null;
 let ms=null;
 if(typeof v==='number'&&Number.isFinite(v)){
  const n=v;
  if(n>=MIN_VALID_EPOCH_S&&n<1e11)ms=Math.round(n*1000);
  else if(n>=1e11&&n<1e14)ms=Math.round(n);
  else if(n>=1e14)ms=Math.round(n/1000);
  else return null;
 }else{
  const s=String(v).trim();
  if(!s)return null;
  if(/^\d+(?:\.\d+)?$/.test(s))return normalizeEpochMs(Number(s),nowMs);
  const parsed=Date.parse(s);
  if(!Number.isFinite(parsed))return null;
  ms=Math.round(parsed);
 }
 if(!Number.isFinite(ms)||ms<MIN_VALID_EPOCH_S*1000||ms>nowMs+MAX_FUTURE_SKEW_MS)return null;
 return ms;
}
function note(raw){
 const r=raw.note||raw.note_card||raw,m=r.interact_info||r.interactInfo||r,u=r.user||r.user_info||r.author||{};
 const sticky=first(r,'is_top','is_pinned','sticky')??first(m,'sticky','is_top'),tags=r.hash_tag||r.tag_info||r.tag_list||[];
 return {noteId:String(first(r,'id','note_id','noteId')||''),type:first(r,'type','note_type'),title:first(r,'title','display_title')||'',displayTitle:first(r,'title','display_title')||'',desc:first(r,'desc','description')||'',time:normalizeEpochMs(first(r,'time','create_time','timestamp')),lastUpdateTime:normalizeEpochMs(first(r,'last_update_time','update_time')),user:{userId:String(first(u,'userid','user_id','userId','id')||''),nickname:first(u,'nickname','nick_name','name')||'',avatar:first(u,'images','image','avatar')||''},ipLocation:first(r,'ip_location','ipLocation'),interactInfo:{likedCount:first(m,'liked_count','likes','likedCount'),collectedCount:first(m,'collected_count','collectedCount','collect_count'),commentCount:first(m,'comments_count','comment_count','commentCount'),shareCount:first(m,'shared_count','share_count','shareCount'),sticky},imageList:r.images_list||r.image_list||r.images||r.imageList||[],video:r.video_info_v2||r.video||{},tagList:(Array.isArray(tags)?tags:[]).filter(t=>t&&typeof t==='object').map(t=>({name:t.name??null})),poi:r.poi||r.poi_info||{},_native_original:redact(r)};
}
const count=v=>v===null||v===undefined||typeof v==='boolean'||String(v).trim()===''?null:Number.isSafeInteger(Number(v))&&Number(v)>=0?Number(v):null;
function listObservation(record,provenance){
 const n=note(record),m=n.interactInfo;
 const ms=normalizeEpochMs(n.time);
 const time=ms!==null?ms/1000:null;
 return {source_type:'xhs_native_app_user_posted',note_id:n.noteId,user_id:n.user.userId||null,author_user_id:n.user.userId||null,create_time:time,liked_count:count(m.likedCount),collected_count:count(m.collectedCount),comment_count:count(m.commentCount),shared_count:count(m.shareCount),collected_at:provenance.observed_at,is_pinned:typeof m.sticky==='boolean'?m.sticky:null,native_evidence:[provenance]};
}
function card(r){const n=note(r);return {id:n.noteId,modelType:'note',noteCard:n};}
function comment(r,path=[],nonCommentPaths=new Set()){const u=r.user||r.user_info||{};return {id:first(r,'id','comment_id'),content:first(r,'content','text')||'',userInfo:{userId:first(u,'userid','user_id','id'),nickname:u.nickname??null},likeCount:first(r,'like_count','liked_count'),createTime:first(r,'time','create_time'),ipLocation:r.ip_location??null,subCommentCount:first(r,'sub_comment_count','sub_comments_count'),subComments:(r.sub_comments||[]).flatMap((x,index)=>{const childPath=[...path,'sub_comments',index];return x&&typeof x==='object'&&!nonCommentPaths.has(JSON.stringify(childPath))?[comment(x,childPath,nonCommentPaths)]:[];}),_native_original:redact(r)};}
function items(payload,...keys){
 if(Array.isArray(payload))return payload.flatMap(r=>!r||typeof r!=='object'?[]:keys.some(k=>Array.isArray(r[k]))?items(r[keys.find(k=>Array.isArray(r[k]))],...keys):[r]);
 for(const k of keys)if(Array.isArray(payload?.[k]))return payload[k].filter(x=>x&&typeof x==='object');return [];
}
function envelope(result,operation,target){
 const p=result.response?.data||{},observed_at=new Date(result.captured_at_ms).toISOString();
 const evidence={operation:result.response_operation||result.operation,observed_at,trigger:'ui',transport_evidence:result.transport_evidence,request:redact(result.request)};
 if(Number.isInteger(result.ignored_comment_payloads))evidence.ignored_comment_payloads=result.ignored_comment_payloads;
 const nonCommentRows=result.verified_identity?.non_comment_rows||[];
 if(nonCommentRows.length){evidence.non_comment_count=nonCommentRows.length;evidence.non_comment_rows=nonCommentRows;}
 const data={raw:{},native_evidence:[evidence],observed_at,end_observed:p.has_more===false,stop_reason:p.has_more===false?'native_end_observed':'native_page_limit',native_operation:result.response_operation||result.operation,response:result.response,request:result.request};
 if(operation==='post.detail'){
  const found=items(p,'note_list','notes','items').filter(r=>note(r).noteId===target.post_id);if(found.length!==1)throw Object.assign(Error('NATIVE_NOTE_IDENTITY_MISMATCH'),{code:'NATIVE_NOTE_IDENTITY_MISMATCH',scope:'item'});
  const raw=found[0];if(!('desc'in raw||'description'in raw))throw Object.assign(Error('NATIVE_DETAIL_BODY_UNOBSERVED'),{code:'NATIVE_DETAIL_BODY_UNOBSERVED',scope:'item'});
  data.raw={note:note(raw),comments:{list:[]}};data.comments_complete=false;data.end_observed=false;data.stop_reason='not_requested';data.share_status='unavailable';
  const link=raw.share_info?.link;try{const u=new URL(link);if(['www.xiaohongshu.com','xiaohongshu.com'].includes(u.hostname)&&u.protocol==='https:'&&new RegExp('/(?:explore|discovery/item)/'+target.post_id+'/?$').test(u.pathname)&&u.searchParams.get('xsec_token')&&!/REDACTED/i.test(u.searchParams.get('xsec_token'))){data.share_url=link;data.share_status='observed';}}catch{}
 }else if(operation==='profile.get'){
  const profile=p.user||p.user_info||p,id=String(first(profile,'userid','user_id','id')||'');if(id!==target.user_id)throw Object.assign(Error('NATIVE_USER_IDENTITY_MISMATCH'),{code:'NATIVE_USER_IDENTITY_MISMATCH',scope:'item'});
  data.raw={profile_user_id:id,native_profile:profile,profile:{basicInfo:{nickname:first(profile,'nickname','name')||'',desc:profile.desc||''},interactions:[]},feeds:[]};data.end_observed=true;
 }else if(operation==='post.comments'){
  const excluded=new Set(nonCommentRows.map(row=>JSON.stringify(row.path)));
  data.raw={comments:{list:items(p,'comments','comment_list','items').flatMap((row,index)=>{const rowPath=['data','comments',index];return excluded.has(JSON.stringify(rowPath))?[]:[comment(row,rowPath,excluded)];})}};
  data.non_comment_count=nonCommentRows.length;
 }
 else {
  const records=items(p,'items','notes','note_list');data.raw={feeds:records.map(card)};
  if(operation==='profile.posts'){
   data.raw.profile_user_id=target.user_id;data.native_list_observations=Object.fromEntries(records.map(r=>[note(r).noteId,listObservation(r,evidence)]));data.unread_notes=[];
  }
 }
 // Restore only normalized, detached image fields. Evidence remains redacted.
 const projected=[data.raw.note,...(data.raw.feeds||[]).map(f=>f.noteCard)].filter(Boolean);
 for(const n of projected){
  n.imageList=structuredClone(n.imageList);
  for(const media of result.private_media||[]){
   if(media.note_id!==n.noteId)continue;
   const [field,...path]=media.path;
   let value;
   if(field==='cover'){n.cover??=structuredClone(n._native_original.cover);value=n.cover;}
   else if(['images_list','image_list','images','imageList'].includes(field))value=n.imageList;
   else continue;
   for(const key of path.slice(0,-1))value=value?.[key];
   if(value&&Object.hasOwn(value,path.at(-1)))value[path.at(-1)]=media.url;
  }
 }
 return {success:true,provider:'native_phone',transport:'native_phone',observed_at,data};
}
// Lists in which up to 8 of ~20 notes carry another id than everywhere else: zeros in
// the middle of the real one, 00000002 in these. The Redmi got them 12-03 23:27-23:55,
// the OPPO in 25 of its 112 profile lists since 12-06 (after its 12-01 verification);
// neither before, nor the web. A paid scraper's data had them from June on. Taken for a
// platform signal (XHS does not say so); nothing here turns them back into the real ids.
const alteredNoteIds=feeds=>(feeds||[]).map(f=>String(f?.id||'')).filter(id=>/^[0-9a-f]{8}0000000[1-9a-f][0-9a-f]{8}$/.test(id));
module.exports={normalizeEpochMs,first,note,card,comment,items,envelope,redact,listObservation,alteredNoteIds};
