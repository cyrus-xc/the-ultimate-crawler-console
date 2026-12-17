'use strict';
// A creator's nickname, 小红书号 (rednote ID), and followers as observed in
// phone profile reads or prior follow activities for that user_id; null when unknown.
function knownIdentity(store,userId){
 let nickname=null,redId=null,followers=null;
 try{
  const row=store.db.prepare(`SELECT json_extract(payload,'$.data.raw.native_profile_ref') ref FROM results
   WHERE item_key LIKE 'profile.get:%' AND json_extract(payload,'$.data.raw.profile_user_id')=? ORDER BY seq DESC LIMIT 1`).get(userId);
  if(row?.ref){
   const data=store.rawEvidence.readJson(JSON.parse(row.ref)),profile=data?.user||data?.user_info||data;
   const id=String(profile?.userid||profile?.user_id||userId);
   if(id===userId){
    nickname=String(profile?.nickname||'').trim()||null;
    redId=String(profile?.red_id||'').trim()||null;
    const rawFans=Number(profile?.fans??profile?.followers);
    if(Number.isFinite(rawFans)&&rawFans>0)followers=rawFans;
   }
  }
 }catch{}
 try{
  const act=store.db.prepare(`SELECT payload,result FROM activities
   WHERE kind='follow' AND json_extract(payload,'$.user_id')=? AND state IN ('done','approved','failed')
   ORDER BY CASE state WHEN 'done' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, id DESC LIMIT 1`).get(userId);
  if(act){
   const p=JSON.parse(act.payload||'{}'),r=JSON.parse(act.result||'{}');
   if(!nickname&&p.nickname)nickname=String(p.nickname).trim();
   if(!redId&&r.red_id)redId=String(r.red_id).trim();
   const f=Number(p.followers);
   if(!followers&&Number.isFinite(f)&&f>0)followers=f;
  }
 }catch{}
 if(nickname&&redId)return {nickname,redId,...(followers?{followers}:{})};
 if(followers||redId)return {nickname,redId,followers};
 return null;
}
module.exports={knownIdentity};
