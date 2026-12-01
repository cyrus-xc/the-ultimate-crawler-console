'use strict';
// A creator's nickname and 小红书号 (rednote ID) as its own profile showed
// them, from the latest phone profile read of that user_id; null when unknown.
function knownIdentity(store,userId){
 try{
  const row=store.db.prepare(`SELECT json_extract(payload,'$.data.raw.native_profile_ref') ref FROM results
   WHERE item_key LIKE 'profile.get:%' AND json_extract(payload,'$.data.raw.profile_user_id')=? ORDER BY seq DESC LIMIT 1`).get(userId);
  if(!row?.ref)return null;
  const data=store.rawEvidence.readJson(JSON.parse(row.ref)),profile=data?.user||data?.user_info||data;
  const id=String(profile?.userid||profile?.user_id||userId),nickname=String(profile?.nickname||'').trim(),redId=String(profile?.red_id||'').trim();
  return id===userId&&nickname&&redId?{nickname,redId}:null;
 }catch{return null;}
}
module.exports={knownIdentity};
