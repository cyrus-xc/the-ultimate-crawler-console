'use strict';
// A discovery conversation owns one physical device across its two HTTP rounds.
// It never submits work behind its own external lease.
const {randomUUID}=require('node:crypto');
const {problem}=require('./contract');
const {persistResult}=require('./result_evidence');
const {OWNER:WARMUP_OWNER}=require('./phone_warmup');
const ID=/^[a-f0-9]{24}$/i;
const fail=(code,status=409)=>problem(code,status);
function timestamp(value){
 if(value===null||value===undefined||value===''||typeof value==='boolean')return null;
 if(typeof value==='number'||/^\d+$/.test(String(value))){const n=Number(value);return n>0&&Number.isFinite(n)?(n<1e12?n*1000:n):null;}
 const n=Date.parse(value);return Number.isFinite(n)?n:null;
}
function dateInput(value){if(typeof value!=='string'||!/(?:Z|[+-]\d\d:\d\d)$/.test(value)||timestamp(value)===null)throw fail('INVALID_DISCOVERY_DATE',400);return timestamp(value);}
function normalize(input,now){
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['schema_version','platform','user_id','routing','mode','count','startdate','enddate','timeout_seconds','exclude_pinned','profile_end_policy'].includes(k)))throw fail('INVALID_DISCOVERY_REQUEST',400);
 if(input.schema_version!=='crawler.discovery.v1'||input.platform!=='xiaohongshu'||!ID.test(input.user_id||''))throw fail('INVALID_DISCOVERY_REQUEST',400);
 const q={...input,routing:{kinds:['web','android'],device_ids:[],...input.routing},timeout_seconds:input.timeout_seconds??7200};
 if(!Number.isInteger(q.timeout_seconds)||q.timeout_seconds<30||q.timeout_seconds>86400)throw fail('INVALID_DISCOVERY_TIMEOUT',400);
 if(Object.keys(q.routing).some(k=>!['kinds','device_ids'].includes(k))||!Array.isArray(q.routing.kinds)||!q.routing.kinds.length||q.routing.kinds.some(x=>!['web','android'].includes(x))||!Array.isArray(q.routing.device_ids)||q.routing.device_ids.some(x=>typeof x!=='string'||!x))throw fail('INVALID_ROUTING',400);
 if(q.exclude_pinned!==undefined&&(typeof q.exclude_pinned!=='boolean'||q.mode!=='count'))throw fail('INVALID_DISCOVERY_MODE',400);
 if(q.profile_end_policy!==undefined&&(q.profile_end_policy!=='observed_terminal_v1'||q.mode!=='count'))throw fail('INVALID_PROFILE_END_POLICY',400);
 if(q.mode==='count'){if(!Number.isInteger(q.count)||q.count<1||q.count>1000||q.startdate!==undefined||q.enddate!==undefined)throw fail('INVALID_DISCOVERY_MODE',400);}
 else if(q.mode==='date'){if(q.count!==undefined)throw fail('INVALID_DISCOVERY_MODE',400);q.start=dateInput(q.startdate);q.end=q.enddate===undefined?now:dateInput(q.enddate);if(q.start>q.end)throw fail('INVALID_TIME_RANGE',400);}
 else throw fail('INVALID_DISCOVERY_MODE',400);
 return q;
}
function booleanEvidence(value){if(value===true||value===1||value==='1')return true;if(value===false||value===0||value==='0')return false;return null;}
function imageUrl(value){
 if(typeof value==='string')return /^https?:\/\//.test(value)?value:null;
 if(!value||typeof value!=='object')return null;
 for(const key of ['urlDefault','url_default','url','url_size_large','urlSizeLarge','urlPre','url_pre'])if(typeof value[key]==='string'&&/^https?:\/\//.test(value[key]))return value[key];
 for(const item of value.infoList||value.info_list||[]){const url=imageUrl(item);if(url)return url;}
 return null;
}
function observedCount(value){if(!['number','string'].includes(typeof value)||typeof value==='string'&&!/^\d+$/.test(value.trim()))return null;const n=Number(value);return Number.isSafeInteger(n)&&n>=0?n:null;}
function card(raw,index){
 const r=raw.noteCard||raw.note_card||raw,n=r._native_original||{};
 const id=String(raw.id||raw.noteId||raw.note_id||r.noteId||r.note_id||'');if(!ID.test(id))return null;
 const sticky=r.interactInfo?.sticky??r.interact_info?.sticky??r.is_pinned??r.is_top??n.is_top??n.is_pinned??n.sticky;
 const t=timestamp(r.time??r.create_time??r.timestamp??n.time??n.create_time??n.timestamp);
 const bodyRecord=r._native_original||r;const excerpt=['desc','description','body','content'].map(key=>bodyRecord[key]).find(value=>typeof value==='string'&&value.trim());
 const images=[r.cover,n.cover,...(Array.isArray(r.imageList)?r.imageList:[]),...(Array.isArray(n.images_list)?n.images_list:[]),...(Array.isArray(n.image_list)?n.image_list:[])];
 return {note_id:id,like_count:observedCount(r.interactInfo?.likedCount??r.interact_info?.liked_count??r.liked_count??n.interact_info?.liked_count??n.liked_count??n.likes),note_type:r.type??r.note_type??n.type??n.note_type??null,title:r.displayTitle||r.display_title||r.title||'',body:excerpt??null,body_observed:excerpt!==undefined,body_source:excerpt===undefined?null:'profile_excerpt',cover_url:images.map(imageUrl).find(Boolean)||null,published_at:t===null?null:new Date(t).toISOString(),is_pinned:booleanEvidence(sticky),observed_url:null,index,_raw:raw};
}
function detailNote(data,id){const raw=data?.raw||{},map=raw.noteDetailMap||{};return raw.note||raw[id]?.note||map[id]?.note||raw[id]||raw;}
class DiscoverySessions {
 constructor({store,adapters,gateway=null,pacer=null,yieldWarmup=null,now=()=>Date.now(),heartbeatMs}={}){this.store=store;this.adapters=adapters;this.gateway=gateway;this.pacer=pacer;this.yieldWarmup=yieldWarmup;this.now=now;this.sessions=new Map();this.heartbeatMs=heartbeatMs||Math.max(10,Math.floor(store.leaseMs/3));}
 guard(s){if(s.controller.signal.aborted)throw s.controller.signal.reason;if(this.now()>=s.deadline)throw fail('DISCOVERY_SESSION_EXPIRED');this.store.assertLease(s.lease,{externalOnly:true});if(this.store.devices().find(d=>d.id===s.device_id)?.quarantined)throw fail('DEVICE_QUARANTINED');}
 async run(s,operation,target,params={},maxPages=100,seconds=null){
  this.guard(s);
  // On a phone the time for comments is a budget, asked after each page. As a deadline it cut the running adb command, which
  // quarantines the phone (11-20 18:41), and left no time for the way back to the profile.
  const until=seconds===null?s.deadline:Math.min(s.deadline,this.now()+seconds*1000),budget=seconds!==null&&s.kind==='android',operationDeadline=budget?s.deadline:until;
  const operationSignal=seconds===null||budget?s.controller.signal:AbortSignal.any([s.controller.signal,AbortSignal.timeout(seconds*1000)]),guard=()=>{this.guard(s);if(this.now()>=operationDeadline||operationSignal.aborted)throw fail('DISCOVERY_OPERATION_EXPIRED');};const values=[],claim={session_id:s.id,device_id:s.device_id,lease:s.lease,target,payload:{platform:'xiaohongshu',operation,params,limits:{max_pages:maxPages,execution_timeout_seconds:Math.max(1,Math.ceil((until-this.now())/1000))},cache:{mode:'refresh'},continuation:{mode:'automatic'}}};
  const context={discovery:s.kind==='web'?undefined:s.navigation,claim,resume:{seen_ids:[],binding:s.id,cursor:null},signal:operationSignal,guard,input:async fn=>{guard();return fn();},commit:page=>{guard();for(const item of page.items||[]){const archived=persistResult(this.store.rawEvidence,claim,item.value);values.push({...item.value,archived_data:archived.data});}},waitForDecision:async()=>{this.guard(s);return budget&&this.now()>=until?'stop':'continue';}};
  this.pacer?.started(s.device_id,operation,this.now());
  try{await s.adapter.execute(context);guard();this.pacer?.finished(s.device_id,null,this.now(),operation);return values;}catch(error){s.navigation.profileOpenedUid=null;this.pacer?.finished(s.device_id,error.code||null,this.now(),operation);if(/^[A-Z][A-Z0-9_]{0,100}$/.test(error.code||''))error.status=error.status||409;
   if(error.diagnostics){const d=error.diagnostics;error.discovery_diagnostics={operation,exception_type:typeof d.exception_type==='string'&&/^[A-Za-z_]+$/.test(d.exception_type)?d.exception_type:null,stage:['configuration','attachment','capture'].includes(d.stage)?d.stage:null,selected_note_type:s.navigation.card?._raw?.noteCard?.type??null,expected_path:d.expected_path??null,expected_method:d.expected_method??null,events:Object.fromEntries(Object.entries(d.events||{}).filter(([k,v])=>/^[a-z_]+$/.test(k)&&Number.isFinite(v))),observed_requests:(d.observed_requests||[]).slice(0,20).map(r=>({path:typeof r.path==='string'?r.path.split('?')[0]:null,host:typeof r.host==='string'&&/^[a-zA-Z0-9.-]+$/.test(r.host)?r.host:null,method:['GET','POST','PUT','HEAD'].includes(r.method)?r.method:null,status:r.status??null,response_shape:r.response_shape??null,target_id_paths:r.target_id_paths??[],query_names:(r.query_names||[]).filter(k=>typeof k==='string'&&/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)),note_id_query_matches:r.note_id_query_matches===true,response_note_identity_matches:r.response_note_identity_matches===true,requested_page_match:r.requested_page_match===true,target_match_without_pagination:r.target_match_without_pagination===true}))};}
   if(s.navigation.trace?.length)error.discovery_diagnostics={...(error.discovery_diagnostics||{operation}),navigation_trace:s.navigation.trace.slice(-20)};
   const d=error.discovery_diagnostics||{};
   const counts=error.diagnostics?.comment_identity;
   this.store.event(null,'discovery.failed',{device_id:s.device_id,session_id:s.id,operation,code:/^[A-Z][A-Z0-9_]{0,100}$/.test(error.code||'')?error.code:'ADAPTER_FAILED',
    selected_index:s.navigation.card?.index??null,diagnostics:{...(counts?{comment_identity:Object.fromEntries(['total','missing','different'].filter(k=>Number.isInteger(counts[k])&&counts[k]>=0).map(k=>[k,counts[k]]))}:{}),stage:d.stage,exception_type:d.exception_type,events:d.events,
     observed_requests:(d.observed_requests||[]).map(r=>({path:r.path,host:r.host,status:r.status,note_id_query_matches:r.note_id_query_matches,response_note_identity_matches:r.response_note_identity_matches,requested_page_match:r.requested_page_match}))}});
   throw error;}
 }
 async probe(s,c){
  if(s.dates.has(c.note_id))return s.dates.get(c.note_id);
  s.navigation.card=c;const values=await this.run(s,'post.detail',{post_id:c.note_id},{native_request:{kind:'detail',id:c.note_id,user_id:s.query.user_id,target:1,seconds:45,comments:false}});
  const value=[...values].reverse().find(v=>v.data?.raw);if(!value)throw fail('DISCOVERY_DETAIL_UNOBSERVED');
  const note=detailNote(value.data,c.note_id),t=timestamp(note.time??note.create_time??note.timestamp);
  if(t===null)throw fail('DISCOVERY_DATE_UNOBSERVED');
  s.dates.set(c.note_id,t);s.probes.set(c.note_id,value.data);c.published_at=new Date(t).toISOString();c.published_at_source='detail';return t;
 }
 async date(s,c){const t=timestamp(c.published_at);return t===null?this.probe(s,c):t;}
 async boundary(s,cards,threshold){let low=0,high=cards.length;while(low<high){const mid=Math.floor((low+high)/2),t=await this.date(s,cards[mid]);if(t>threshold)low=mid+1;else high=mid;}return low;}
 async collect(s){
  let target=s.query.mode==='count'?s.query.count:20,reason='page_limit',complete=false,endObserved=false;
  for(let batch=0;batch<50;batch++){
   const values=await this.run(s,'profile.posts',{user_id:s.query.user_id},{max_items:target,native_request:{...(s.kind==='web'?{kind:'profile',id:s.query.user_id,...(s.query.profile_end_policy?{profile_end_policy:s.query.profile_end_policy}:{})}:{}),target,seconds:90,comments:false}});
   // The phone shows this profile now: the next batch reads on from there instead of sending its link again.
   if(s.kind==='android')s.navigation.profileOpenedUid=s.query.user_id;
   let end=false,newCount=0;
   for(const value of values){const data=value.data||{},raw=data.raw||{},archived=value.archived_data,ref=archived.raw_ref||archived.response_ref;
    if(ref&&!s.raw_refs.some(prior=>prior.observation_id===ref.observation_id&&prior.pointer===ref.pointer))s.raw_refs.push(ref);
    if(raw.profile&&raw.profile_user_id===s.query.user_id){
     const profileRef=archived.raw?.native_profile_ref||(archived.raw_ref?{...archived.raw_ref,pointer:archived.raw_ref.pointer+'/profile'}:null);
     if(profileRef)s.profile={profile_user_id:raw.profile_user_id,profile_ref:profileRef,...(archived.raw_ref?{raw_ref:archived.raw_ref}:{response_ref:archived.response_ref}),...(archived.raw?.native_profile_ref?{native_profile_ref:archived.raw.native_profile_ref}:{}),observed_at:this.store.rawEvidence.observation(profileRef).observed_at};
    }
    for(const row of raw.feeds||[]){const c=card(row,s.cards.size);if(c&&ref)c.raw_ref=archived.raw_ref?{...ref,pointer:ref.pointer+'/feeds/'+raw.feeds.indexOf(row)}:ref;if(c)c.published_at_source=c.published_at?'profile_payload':null;if(c&&c.is_pinned===null&&Array.isArray(raw.dom_cards)){const d=raw.dom_cards.find(d=>String(d.href||'').includes(c.note_id));if(d&&typeof d.sticky==='boolean')c.is_pinned=d.sticky;}if(c){const previous=s.cards.get(c.note_id);if(!previous){s.cards.set(c.note_id,c);newCount++;}else{for(const key of ['is_pinned','published_at','published_at_source','cover_url','like_count'])if(previous[key]===null&&c[key]!==null)previous[key]=c[key];if(!previous.title&&c.title)previous.title=c.title;}}}
    if(value.phase==='result'){reason=data.stop_reason||reason;end ||= data.end_observed===true||reason==='native_end_observed';
     if(s.kind==='web'&&s.query.profile_end_policy)s.profile_end_observation=archived.profile_end_observation??null;}}
   endObserved ||= end;const all=[...s.cards.values()];s.navigation.cards=all;s.navigation.index=Math.max(0,all.length-1);
   if(s.query.mode==='count'){
    if(s.query.exclude_pinned&&all.some(c=>c.is_pinned===null))throw fail('DISCOVERY_PIN_STATE_UNOBSERVED');
    s.returned=s.query.exclude_pinned?all.filter(c=>c.is_pinned===false):all;
    complete=s.returned.length>=s.query.count;
    if(complete){reason='target_loaded';break;}
    if(end){reason='profile_end';break;}
    if(!s.query.exclude_pinned)break;
    if(!newCount||all.length>=1000){reason=!newCount?'no_growth':'card_limit';break;}
    target=Math.min(1000,Math.max(target+20,all.length+s.query.count-s.returned.length));continue;
   }
   // Pinned cards are outside the chronological order, so probe independently.
   // Unknown pin state cannot establish an ordered boundary.
   if(all.some(c=>c.is_pinned===null))throw fail('DISCOVERY_PIN_STATE_UNOBSERVED');
   const ordered=all.filter(c=>!c.is_pinned),last=ordered.at(-1);
   const crossed=last&&(await this.date(s,last))<s.query.start;
   if(crossed||end){
    const first=await this.boundary(s,ordered,s.query.end),after=await this.boundary(s,ordered,s.query.start-1);
    const selected=ordered.slice(first,after);for(const c of all.filter(c=>c.is_pinned)){const t=await this.date(s,c);if(t>=s.query.start&&t<=s.query.end)selected.push(c);}
    s.returned=selected.sort((a,b)=>a.index-b.index);complete=true;reason=crossed?'date_boundary_reached':'profile_end';break;
   }
   if(!newCount||all.length>=1000){s.returned=[];reason=!newCount?'no_growth':'card_limit';break;}
   // Expand only the forward collection boundary; cached indices are used for
   // binary date probes, never represented as random access to unseen pages.
   target=Math.min(1000,Math.max(target+20,all.length+20));
  }
  if(!s.returned)s.returned=[];
  if(!complete&&s.query.mode==='date')throw fail('DISCOVERY_DATE_COVERAGE_INCOMPLETE');
  s.coverage={complete,target_met:s.query.mode==='count'?complete:null,end_observed:endObserved,eligible_count:s.returned.length,excluded_pinned_count:s.query.exclude_pinned?[...s.cards.values()].filter(c=>c.is_pinned===true).length:0,stop_reason:reason,loaded_count:s.cards.size,returned_count:s.returned.length,date_probe_count:s.probes.size,order_assumption:'non_pinned_newest_first'};
 }
 async open(input,scope='pipeline',signal){
  const query=normalize(input,this.now()),payload={platform:'xiaohongshu',operation:'profile.posts',params:{},routing:query.routing};
  const blockedPacerStates=new Set(['brake','sleep','rest','daily_cap','hourly_cap','rate_cap']);
  const pacerOk=d=>!this.pacer||(!blockedPacerStates.has(this.pacer.state(d.id,this.now()).state)&&!this.pacer.excludes(d.id,'profile.posts',this.now()));
  const devices=this.store.devices().filter(d=>(!d.owner||this.yieldWarmup&&d.owner===WARMUP_OWNER)&&this.store.compatible(d,payload)&&this.store.healthy(d,payload)&&this.store.compatible(d,{...payload,operation:'post.detail'})&&this.adapters.get(d.id)&&(!this.store.modes||this.store.modes.takesQueue(d.id))&&pacerOk(d));
  if(!devices.length)throw fail('NO_AVAILABLE_DISCOVERY_DEVICE');
  const id=randomUUID(),device=this.store.preferredDevices(devices,payload)[0];
  if(device.owner)await this.yieldWarmup(device.id);
  if(signal?.aborted)throw fail('CLIENT_DISCONNECTED');
  const lease=this.store.externalLease(device.id,'discovery:'+scope+':'+id);
  const s={id,scope,device_id:device.id,kind:device.kind,adapter:this.adapters.get(device.id),query,lease,deadline:this.now()+query.timeout_seconds*1000,controller:new AbortController(),cards:new Map(),dates:new Map(),probes:new Map(),navigation:{cards:[],index:0},state:'collecting',raw_refs:[]};this.sessions.set(id,s);
  s.timer=setInterval(()=>{try{this.guard(s);this.store.heartbeat(s.lease);}catch(e){this.cancel(id,scope,e).catch(()=>{});}},this.heartbeatMs);s.timer.unref();
  const disconnect=()=>this.cancel(id,scope,fail('CLIENT_DISCONNECTED')).catch(()=>{});signal?.addEventListener('abort',disconnect,{once:true});
  s.work=this.collect(s);if(signal?.aborted)disconnect();
  try{await s.work;this.guard(s);s.state='awaiting_selection';return {schema_version:'crawler.discovery.v1',session_id:id,device_id:s.device_id,state:s.state,profile:s.profile||null,raw_refs:s.raw_refs,cards:s.returned.map(({_raw,...c})=>c),coverage:s.coverage,...(s.kind==='web'&&s.query.profile_end_policy?{profile_end_observation:s.profile_end_observation??null}:{}),expires_at:new Date(s.deadline).toISOString()};}
  catch(error){await this.release(s).catch(()=>{});throw error;}finally{signal?.removeEventListener('abort',disconnect);}
 }
 get(id,scope){const s=this.sessions.get(id);if(!s||s.scope!==scope)throw fail('DISCOVERY_SESSION_NOT_FOUND',404);return s;}
 async complete(id,input,scope='pipeline'){
  const s=this.get(id,scope),ids=input?.selected_ids;
  if(!input||Object.keys(input).some(k=>!['selected_ids','comments','comment_target','comment_seconds','comment_mode','comment_lazy_load_limit','comment_ids','return_partial'].includes(k))||!Array.isArray(ids)||ids.length>10||new Set(ids).size!==ids.length||ids.some(v=>!s.returned?.some(c=>c.note_id===v)))throw fail('INVALID_DISCOVERY_SELECTION',400);
  const comments=input.comments??false,commentPages=input.comment_lazy_load_limit??2,commentTarget=input.comment_target??20,commentSeconds=input.comment_seconds??300,commentMode=input.comment_mode??'limited_lazy_load_on_scroll';
  if(typeof comments!=='boolean'||!Number.isInteger(commentPages)||commentPages<1||commentPages>20||!Number.isInteger(commentTarget)||commentTarget<1||commentTarget>100||!Number.isInteger(commentSeconds)||commentSeconds<1||commentSeconds>3600||!['sample','limited_lazy_load_on_scroll'].includes(commentMode))throw fail('INVALID_DISCOVERY_SELECTION',400);
  const commentIds=input.comment_ids??(comments?ids:[]),returnPartial=input.return_partial??false;
  if(!Array.isArray(commentIds)||new Set(commentIds).size!==commentIds.length||commentIds.some(id=>!comments||!ids.includes(id))||typeof returnPartial!=='boolean')throw fail('INVALID_DISCOVERY_SELECTION',400);
  const selection={ids,commentIds,returnPartial,commentPages,commentTarget,commentSeconds,commentMode};
  if(s.state==='completed'){if(JSON.stringify(selection)!==JSON.stringify(s.selection))throw fail('DISCOVERY_SELECTION_CONFLICT');return s.result;}
  if(s.failure)throw s.failure;
  if(s.state!=='awaiting_selection')throw fail('DISCOVERY_SESSION_BUSY');this.guard(s);s.state='reading_details';s.selection=selection;
  if(commentIds.length&&s.kind==='android'&&!this.store.compatible(this.store.devices().find(d=>d.id===s.device_id),{platform:'xiaohongshu',operation:'post.comments',params:{},routing:s.query.routing})){s.state='awaiting_selection';throw fail('UNSUPPORTED_OPERATION');}
  s.work=(async()=>{
   const details=[],failures=[];
   for(const [index,noteId] of ids.entries()){
    const readComments=commentIds.includes(noteId);
    s.navigation.card=s.cards.get(noteId);
    s.navigation.readComments=readComments&&s.kind==='android';
    s.navigation.openNoteId=null;
    s.navigation.initialComments=null;
    let value;
    try{
     const webComments=readComments&&s.kind==='web';
     const values=await this.run(s,'post.detail',{post_id:noteId},{native_request:{
      kind:'detail',id:noteId,user_id:s.query.user_id,target:readComments?commentTarget:1,
      seconds:readComments?commentSeconds:45,comments:webComments,capture_share:true,
      ...(webComments?{comment_mode:commentMode,comment_lazy_load_limit:commentPages}:{})}},commentPages);
     value=[...values].reverse().find(v=>v.data?.raw);
     if(!value)throw fail('DISCOVERY_DETAIL_UNOBSERVED');
     if(s.navigation.readComments){
      const pages=await this.run(s,'post.comments',{post_id:noteId},{max_items:commentTarget},commentPages,commentSeconds);
      const last=pages.at(-1)?.data;
      const data=value.archived_data;
      Object.assign(data,{detail_stop_reason:data.stop_reason,detail_end_observed:data.end_observed,
       end_observed:last?.end_observed===true,stop_reason:last?.stop_reason||'not_observed',
       comments_requested:true,comments_complete:last?.end_observed===true,comment_target:commentTarget,
       comment_mode:commentMode,comment_lazy_load_limit:commentPages,comment_evidence:pages.map(p=>p.archived_data),
       comments_stop_reason:last?.stop_reason||'not_observed'});
      if(data.raw){
       const normalized=[],seen=new Set();
       for(const page of pages)for(const row of page.archived_data.raw?.comments?.list||[]){
        const key=String(row.id||row.comment_id||'');if(key&&!seen.has(key)){seen.add(key);normalized.push(row);}
       }
       data.raw={...data.raw,comments:{list:normalized}};
      }
     }
     details.push({note_id:noteId,data:value.archived_data,...(s.kind==='android'?{navigation:s.navigation.trace||[]}: {})});
    }catch(error){
     if(!returnPartial||s.controller.signal.aborted)throw error;
     if(value)details.push({note_id:noteId,data:value.archived_data,...(s.kind==='android'?{navigation:s.navigation.trace||[]}: {})});
     const code=/^[A-Z][A-Z0-9_]{0,100}$/.test(error.code||'')?error.code:'DISCOVERY_NOTE_READ_FAILED';
     failures.push({note_id:noteId,code});
     if(error.discoveryProfileRestored&&!error.cleanup_codes)continue;
     failures.push(...ids.slice(index+1).map(note_id=>({note_id,code:'DISCOVERY_STOPPED_AFTER_ERROR'})));
     break;
    }
   }
   return {details,failures};
  })();
  try{const result=await s.work;await this.release(s);s.state='completed';return s.result={session_id:id,state:'completed',details:result.details,...(returnPartial?{failures:result.failures}:{}),released:true};}
  catch(error){s.failure=error;await this.release(s).catch(()=>{});throw error;}
 }
 // One Back off the profile this session read, so that the next link to it opens the page anew instead of finding it open.
 // Not after a failure (run clears the mark then): the screen is unknown, and a warning on it stays for a person to see.
 async leaveProfile(s){
  if(s.kind!=='android'||!s.navigation.profileOpenedUid||typeof this.gateway?.execute!=='function')return;
  const device=this.store.devices().find(d=>d.id===s.device_id);
  if(!device?.serial||device.quarantined||device.health!=='ready')return;
  try{this.store.assertLease(s.lease,{externalOnly:true});await this.gateway.execute(s.lease,{serial:device.serial,args:['shell','input','keyevent','4']});}catch{}
 }
 async release(s){
  if(s.releasing)return s.releasing;
  s.controller.abort(fail('DISCOVERY_SESSION_CLOSED'));s.releasing=(async()=>{clearInterval(s.timer);try{await this.gateway?.drain(s.lease);await this.leaveProfile(s);if(s.kind==='web')await s.adapter.close?.();await this.gateway?.drain(s.lease);this.store.releaseExternal(s.lease);this.gateway?.forgetReleased?.(s.lease);s.state='released';s.cards.clear();s.probes.clear();s.dates.clear();s.navigation={};s.returned=s.returned?.map(({_raw,...c})=>c);const retention=setTimeout(()=>this.sessions.delete(s.id),300000);retention.unref();}
   catch(error){this.store.quarantine(s.device_id,'DISCOVERY_CLEANUP_FAILED');s.state='cleanup_failed';throw error;}})();return s.releasing;
 }
 async cancel(id,scope='pipeline',reason=fail('STOP_REQUESTED')){const s=this.get(id,scope);if(s.state==='completed'||s.state==='released')return {session_id:id,released:true};s.controller.abort(reason);let timer;try{await Promise.race([s.work?.catch(()=>{}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(fail('DISCOVERY_STOP_TIMEOUT')),10000);})]);}catch(error){clearInterval(s.timer);this.store.quarantine(s.device_id,'DISCOVERY_STOP_TIMEOUT');s.state='cleanup_failed';throw error;}finally{clearTimeout(timer);}await this.release(s);return {session_id:id,released:true};}
 async close(){await Promise.allSettled([...this.sessions.values()].filter(s=>!['completed','released'].includes(s.state)).map(s=>this.cancel(s.id,s.scope)));}
}
module.exports={DiscoverySessions,normalize,card,timestamp,detailNote,imageUrl,booleanEvidence};
