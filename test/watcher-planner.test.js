'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Planner}=require('../tools/watcher/planner');

const HOUR=3600000,OFFSET=8*HOUR;
const day=Date.parse('2026-11-20T00:00:00+08:00');
function fixture(t,{approver=null,draft='{"title":"上海一人食小馆","content":"今天去了…","tags":["上海美食"]}',templates=null,plan={devices:{}}}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'planner-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const decide=path.join(root,'analysis','runtime','kol-runs','food-run','artifacts','decide');fs.mkdirSync(decide,{recursive:true});
 const rows=Array.from({length:9},(_,i)=>({uid:String(i).repeat(24).slice(0,24).replace(/[^0-9]/g,'a'),nickname:'k'+i,followers:[30000,2e6,80000,60000,120000,70000,90000,55000,65000][i],city_mentioned:i%2===0,
  profile_url:'https://www.xiaohongshu.com/user/profile/x'+i,recent_notes:[{title:'别的'+i,food:false},{title:'好吃的面'+i,food:true}]}));
 const tfile=path.join(root,'dm_templates.json');if(templates)fs.writeFileSync(tfile,JSON.stringify(templates));
 fs.writeFileSync(path.join(decide,'list_food.json'),JSON.stringify(rows));
 const set=path.join(root,'posts','inbox','2026-11-20-noodles');fs.mkdirSync(set,{recursive:true});
 fs.writeFileSync(path.join(set,'a.jpg'),'x');fs.writeFileSync(path.join(set,'note.txt'),'静安一家面馆');
 let now=day+10*HOUR,id=0;const posted=[],sent=[],decided=[];let messages=[],waiting=[],acts=[];
 const fetchImpl=async(url,opts={})=>{
  const ok=v=>({ok:true,status:200,json:async()=>v});
  if(url.includes('/v1/activities/')){const [,aid,action]=url.match(/activities\/(\d+)\/(\w+)/);decided.push([aid,action]);return ok({id:Number(aid),state:action==='approve'?'approved':'rejected'});}
  if(url.includes('/v1/activities?state=')&&(!opts.method||opts.method==='GET'))return ok({activities:waiting});
  if(url.includes('/v1/activities?kind=')&&(!opts.method||opts.method==='GET'))return ok({activities:acts});
  if(url.endsWith('/v1/activities')){const b=JSON.parse(opts.body);posted.push(b);id++;return ok({id,kind:b.kind,device_id:b.device_id,state:'proposed',created:now,auto_at:now+2*HOUR,payload:b.payload});}
  if(url.includes('/im/v1/messages?container_id_type'))return ok({code:0,data:{items:messages}});
  throw new Error('unexpected '+url);
 };
 const w={state:{},analysisRoot:path.join(root,'analysis'),fetchImpl,now:()=>now,service:()=>({url:'http://svc',token:'t'}),
  ask:async()=>draft,feishu:async text=>{sent.push(text);return true;},feishuToken:async()=>'tok',journal:()=>{},
  env:()=>({FEISHU_CHAT_ID:'c',...(approver?{FEISHU_APPROVER_OPEN_ID:approver}:{})})};
 const planner=new Planner(w,{publishRoot:path.join(root,'posts'),templatesFile:tfile,plan});
 return {planner,posted,sent,decided,setNow:v=>{now=v;},setMessages:m=>{messages=m;},setWaiting:w=>{waiting=w;},setActs:a=>{acts=a;}};
}

test('the daily plan spreads 50k+ creators over the three accounts, Shanghai first, plus one post draft, reported once',async t=>{
 const f=fixture(t);
 f.setNow(day+9*HOUR);
 assert.equal(await f.planner.daily(day+9*HOUR),null,'not before 09:30');
 const r=await f.planner.daily(day+10*HOUR);
 assert.equal(r.drafts,1);assert.equal(r.follows,8,'every 50k+ creator proposed once');
 const follows=f.posted.filter(p=>p.kind==='follow');
 assert.ok(follows.every(p=>p.payload.followers>=50000));
 assert.equal(new Set(follows.map(p=>p.payload.user_id)).size,follows.length,'one account per creator');
 assert.equal(new Set(follows.map(p=>p.device_id)).size,3,'all three accounts get creators');
 assert.ok(follows.filter(p=>p.device_id!=='web:xhs:default').slice(0,3).every(p=>['k2','k4','k6','k8'].includes(p.payload.nickname)),'Shanghai creators first');
 assert.deepEqual(follows.filter(p=>p.device_id==='web:xhs:default').map(p=>p.payload.nickname),['k1'],'the web account (no DMs) follows only 1M+ creators');
 const draft=f.posted.find(p=>p.kind==='post');
 assert.equal(draft.payload.title,'上海一人食小馆');
 assert.match(f.sent[0],/^Crawler activity plan/);
 assert.match(f.sent[0],/- F\d+ \[(web|Redmi|OPPO)\] k4 /);assert.match(f.sent[0],/reject F<id>/);
 assert.equal(await f.planner.daily(day+11*HOUR),null,'once a day');
 assert.equal(f.planner.photoSets().length,0,'a drafted set is not drafted again');
});

test('waiting follows are topped up per account, never piled up',async t=>{
 const f=fixture(t);
 f.setWaiting(Array.from({length:6},()=>({kind:'follow',device_id:'web:xhs:default'})));
 await f.planner.daily(day+10*HOUR);
 assert.equal(f.posted.filter(p=>p.kind==='follow'&&p.device_id==='web:xhs:default').length,1);
});

test('a creator followed recently gets one opening-message draft mentioning a food note, on the same account',async t=>{
 const f=fixture(t,{templates:[{id:'t01',text:'你好呀～看到你的《{title}》好喜欢！想请你来吃饭，有兴趣吗？'},{id:'t02',text:'嗨～《{title}》太棒了，我们请客试吃，来吗？'}]});
 const uid='2'.repeat(24);
 f.setActs([{id:40,kind:'follow',device_id:'android:c7dee0b3',state:'done',done_at:day+10*HOUR-20*HOUR,note:'food-run',payload:{user_id:uid,nickname:'k2'}}]);
 const r=await f.planner.daily(day+10*HOUR);
 assert.equal(r.dms,1);
 const dm=f.posted.find(p=>p.kind==='dm');
 assert.equal(dm.device_id,'android:c7dee0b3');
 assert.match(dm.payload.message,/《好吃的面2》/);
 assert.ok(!dm.payload.message.includes('{title}'));
 assert.equal(dm.payload.followed_activity_id,40);
 assert.match(f.sent[0],/approve D<id>/);
});

test('a model answer that is not a draft creates no post',async t=>{
 const f=fixture(t,{draft:'sorry'});
 await f.planner.daily(day+10*HOUR);
 assert.equal(f.posted.filter(p=>p.kind==='publish').length,0);
 assert.match(f.sent[0],/DRAFT_UNAVAILABLE/);
});

test('Feishu approvals come only from the approver and only after the first look',async t=>{
 const none=fixture(t);
 assert.equal(await none.planner.approvals(),0,'no approver configured');
 const f=fixture(t,{approver:'ou_me'});
 const msg=(time,sender,text)=>({create_time:String(time),msg_type:'text',sender:{sender_type:'user',id:sender},body:{content:JSON.stringify({text})}});
 f.setMessages([msg(day+HOUR,'ou_me','approve P3')]);
 assert.equal(await f.planner.approvals(),0,'old messages are not acted on');
 f.setNow(day+11*HOUR);
 f.setMessages([msg(day+HOUR,'ou_me','approve P3'),msg(day+12*HOUR,'ou_partner','approve P4'),msg(day+12*HOUR+1,'ou_me','reject F7'),msg(day+12*HOUR+2,'ou_me','approve everything')]);
 assert.equal(await f.planner.approvals(),1);
 assert.deepEqual(f.decided,[['7','reject']]);
 assert.equal(await f.planner.approvals(),0,'a message is handled once');
});

test('with the Feishu bridge on, the plan is journaled only and chat replies are not polled',async t=>{
 const f=fixture(t,{approver:'ou_a'});
 const env=f.planner.w.env;f.planner.w.env=()=>({...env(),FEISHU_BRIDGE:'1'});
 await f.planner.daily(day+10*HOUR);
 assert.equal(f.sent.length,0);
 assert.equal(await f.planner.approvals(),0);
});

test('general templates need no note title and never carry a book-title mark',async t=>{
 const f=fixture(t,{templates:[{id:'g01',text:'嗨，看了你主页，整体调性跟我们想找的探店内容很合拍。我们在上海做餐厅邀请，想请你免费来吃一顿，有兴趣聊聊吗？'}]});
 const uid='3'.repeat(24);
 f.setActs([{id:41,kind:'follow',device_id:'android:7e9c701e',state:'done',done_at:day+10*HOUR-20*HOUR,payload:{user_id:uid,nickname:'k3'}}]);
 const r=await f.planner.daily(day+10*HOUR);
 assert.equal(r.dms,1);
 const dm=f.posted.find(p=>p.kind==='dm');
 assert.equal(dm.payload.template_id,'g01');assert.ok(!dm.payload.message.includes('《'));
});

test('a creator the web account followed gets no DM draft: only phones can message',async t=>{
 const f=fixture(t,{templates:[{id:'g01',text:'嗨，看了你主页，很合拍，有兴趣聊聊吗？'}]});
 f.setActs([{id:42,kind:'follow',device_id:'web:xhs:default',state:'done',done_at:day+10*HOUR-20*HOUR,payload:{user_id:'4'.repeat(24),nickname:'k4'}}]);
 const r=await f.planner.daily(day+10*HOUR);
 assert.equal(r.dms,0);assert.equal(f.posted.filter(p=>p.kind==='dm').length,0);
});

test('monthly topic read: proposed on a phone with a photo we have, and a finished read becomes latest.json (1M+, top 30)',async t=>{
 const f=fixture(t);
 const seeds=path.join(f.planner.w.analysisRoot,'..','seeds.json');fs.writeFileSync(seeds,JSON.stringify(['上海美食','上海咖啡']));f.planner.seedsFile=seeds;
 f.planner.w.feishu=async()=>true;
 await f.planner.topics(day+10*HOUR);
 const prop=f.posted.find(p=>p.kind==='topics');
 assert.equal(prop.device_id,'android:7e9c701e');assert.deepEqual(prop.payload.seeds,['上海美食','上海咖啡']);assert.match(prop.payload.image,/\.jpg$/);
 const tags=[...Array.from({length:35},(_,i)=>({tag:'t'+i,views:2e6+i*1e6,seed:'上海美食'})),{tag:'small',views:5e5,seed:'上海咖啡'}];
 f.setActs([{id:9,kind:'topics',device_id:'android:7e9c701e',state:'done',done_at:day+11*HOUR,result:{tags}}]);
 f.posted.length=0;
 await f.planner.topics(day+12*HOUR);
 const file=JSON.parse(fs.readFileSync(path.join(f.planner.w.analysisRoot,'runtime','topic-tags','latest.json'),'utf8'));
 assert.equal(file.tags.length,30);assert.equal(file.tags[0].tag,'t34');assert.ok(file.tags.every(x=>x.views>=1e6));
 assert.equal(f.posted.filter(p=>p.kind==='topics').length,0,'not again within 30 days');
});

test('follow candidates come from the ROCK-HOUSE catalog first (best engagement), then the run lists',async t=>{
 const f=fixture(t);
 const uid='c'.repeat(24);
 f.planner.topKols=async()=>[{uid,nickname:'catalogKol',followers:150000,engagement_rate:.12}];
 await f.planner.daily(day+10*HOUR);
 const follows=f.posted.filter(p=>p.kind==='follow');
 assert.equal(follows.find(p=>p.device_id!=='web:xhs:default').payload.nickname,'catalogKol','a phone gets the catalog creator first');
 assert.equal(follows.filter(p=>p.payload.user_id===uid).length,1);
});

test('our outreach state goes to ROCK-HOUSE once a day after the plan time',async t=>{
 const f=fixture(t);let calls=0;
 f.planner.syncContact=async()=>{calls++;return {creators:3};};
 assert.equal(await f.planner.syncOutreach(day+9*HOUR),null,'not before 09:30');
 assert.deepEqual(await f.planner.syncOutreach(day+10*HOUR),{creators:3});
 assert.equal(await f.planner.syncOutreach(day+15*HOUR),null,'once a day');
 assert.equal(calls,1);
});

// D27, D34, D35: approved 12-01 for the Redmi while only the web account had followed.
test('an approved DM whose own account never followed gets that follow first; a waiting, rejected or thrice failed one does not',async t=>{
 const f=fixture(t),redmi='android:7e9c701e',u=n=>n.repeat(24);
 const dm=(id,n)=>({id,kind:'dm',device_id:redmi,state:'approved',payload:{user_id:u(n),nickname:'n'+n,message:'hi'}});
 const follow=(id,n,state,device_id=redmi)=>({id,kind:'follow',device_id,state,done_at:0,payload:{user_id:u(n)}});
 f.setActs([dm(27,'a'),{...follow(14,'a','done','web:xhs:default'),payload:{user_id:u('a'),followers:417140}},follow(45,'a','failed'),dm(28,'b'),follow(50,'b','done'),
  dm(29,'c'),follow(51,'c','rejected'),dm(30,'d'),follow(52,'d','failed'),follow(53,'d','failed'),follow(54,'d','failed')]);
 await f.planner.daily(day+10*HOUR);
 const first=f.posted[0];
 assert.deepEqual([first.kind,first.device_id,first.payload.user_id,first.payload.followers,first.note],['follow',redmi,u('a'),417140,'before D27']);
 assert.equal(f.posted.filter(p=>/^before D/.test(p.note||'')).length,1);
 assert.ok(f.posted.filter(p=>p.kind==='follow'&&p.device_id===redmi).length<=5,'inside the usual number of waiting follows');
 assert.match(f.sent[0],/DM_FOLLOW_FAILED D30/);
});

test('a phone that may not message yet follows only large creators and gets no DM drafts',async t=>{
 const oppo='android:c7dee0b3',f=fixture(t,{templates:[{id:'g',text:'你好'}],plan:{devices:{[oppo]:{kinds:['follow'],fan_follow_min:100000}}}});
 f.setActs([{id:1,kind:'follow',device_id:oppo,state:'done',done_at:day+9*HOUR,payload:{user_id:'a'.repeat(24),nickname:'x'}}]);
 await f.planner.daily(day+10*HOUR);
 const mine=f.posted.filter(p=>p.device_id===oppo);
 assert.ok(mine.length&&mine.every(p=>p.kind==='follow'&&p.payload.followers>=100000),JSON.stringify(mine));
});
