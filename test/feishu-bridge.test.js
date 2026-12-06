'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Bridge,fromEnv}=require('../tools/feishu-bridge/bridge');
const {Feishu}=require('../tools/feishu-bridge/feishu');
const cards=require('../tools/feishu-bridge/cards');

const MIN=60000,T0=Date.parse('2026-12-01T02:00:00Z');
const APPROVER='ou_approver000000000000000000000001',OTHER='ou_someone';
const tmp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'feishu-bridge-'));

// Fake crawler service: activities, decisions, DM threads, reply relay.
function fakeService({activities=[],threads=[],legacy=false}={}){
 const s={activities,threads,calls:[]};
 s.fetchImpl=async(url,opts={})=>{
  const u=new URL(url),body=opts.body?JSON.parse(opts.body):null;
  s.calls.push({method:opts.method,path:u.pathname+u.search,body,auth:opts.headers?.Authorization});
  const json=(status,v)=>({ok:status<400,status,json:async()=>v});
  if(u.pathname==='/v1/activities'&&opts.method==='GET')return json(200,{activities:s.activities});
  const decide=(id,approved,by)=>{
   const a=s.activities.find(x=>x.id===id);if(!a)return json(404,{error:{code:'ACTIVITY_NOT_FOUND'}});
   if(a.state!=='proposed')return json(409,{error:{code:'ACTIVITY_ALREADY_DECIDED'}});
   Object.assign(a,{state:approved?'approved':'rejected',decided:T0+5*MIN,decided_by:by});return json(200,a);
  };
  if(u.pathname==='/v1/activities/decide'&&!legacy)return decide(body.id,body.approved,body.by);
  const old=u.pathname.match(/^\/v1\/activities\/(\d+)\/(approve|reject)$/);
  if(old)return decide(Number(old[1]),old[2]==='approve',body.by);
  if(u.pathname==='/v1/dm/threads')return json(200,{threads:s.threads});
  if(u.pathname==='/v1/dm/reply')return json(201,{id:99,kind:'dm',state:'approved',payload:{message:body.text}});
  return json(404,{error:{code:'NOT_FOUND'}});
 };
 return s;
}
// Fake Feishu: records every message, card and reply.
function fakeFeishu(){
 let n=0;const f={sent:[],updates:[],texts:[],replies:[],uploads:[],fail:false,appId:'cli_0123456789abcdef',appSecret:'s'};
 f.sendCard=async(chat,card)=>{if(f.fail)throw Object.assign(Error('down'),{code:'FEISHU_500'});const id='om_'+(++n);f.sent.push({id,chat,card});return id;};
 f.replyCard=async(parent,card)=>{const id='om_'+(++n);f.replies.push({id,parent,card});return id;};
 f.updateCard=async(msg,card)=>{f.updates.push({msg,card});};
 f.replyText=async(msg,text)=>{f.texts.push({msg,text});return 'om_t'+(++n);};
 f.uploadImage=async p=>{f.uploads.push(p);return 'img_'+path.basename(p);};
 return f;
}
function setup(opts={}){
 const runtime=opts.runtime||tmp(),svc=fakeService(opts),feishu=opts.feishu||fakeFeishu();let now=opts.now||T0;
 const make=()=>new Bridge({runtime,feishu,service:{url:'http://svc',token:'tok',fetchImpl:svc.fetchImpl},chatId:'oc_test',approvers:[APPROVER],now:()=>now});
 return {runtime,svc,feishu,bridge:make(),make,tick:ms=>{now+=ms;}};
}
const dm=(id,extra={})=>({id,kind:'dm',device_id:'android:7e9c701e',state:'proposed',created:T0-10*MIN,
 payload:{user_id:'5a1b2c3d4e5f60718293a4b5',nickname:'吃货小王',followers:83000,profile_url:'https://www.xiaohongshu.com/user/profile/5a1b2c3d4e5f60718293a4b5',
  message:'你好，很喜欢你的探店笔记！我们最近在做餐厅的用餐体验邀请，想问问你有没有兴趣来试吃？',template_id:'t1',followed_activity_id:3},...extra});
const follow=(id,created=T0-10*MIN)=>({id,kind:'follow',device_id:'web:xhs:default',state:'proposed',created,auto_at:created+2*60*MIN,
 payload:{user_id:'60a1b2c3d4e5f60718293a4'+String(id).padStart(2,'0'),nickname:'KOL'+id,followers:120000}});
const json=x=>JSON.stringify(x);
const click=(op,id,openId=APPROVER)=>({operator:{open_id:openId},action:{tag:'button',value:{op,id}},context:{open_message_id:'om_1',open_chat_id:'oc_test'}});
const msg=(text,{openId=APPROVER,id='om_in'+Math.random(),parent}={})=>({sender:{sender_type:'user',sender_id:{open_id:openId}},
 message:{message_id:id,message_type:'text',chat_id:'oc_test',content:JSON.stringify({text:'@_user_1 '+text}),...(parent?{parent_id:parent,root_id:parent}:{})}});

test('one DM card per proposed dm, never re-sent, also after a restart',async()=>{
 const t=setup({activities:[dm(12)]});
 await t.bridge.sync();await t.bridge.sync();
 assert.equal(t.feishu.sent.length,1);
 const c=json(t.feishu.sent[0].card);
 assert.equal(t.feishu.sent[0].chat,'oc_test');
 for(const s of ['DM D12','吃货小王','8.3w followers','https://www.xiaohongshu.com/user/profile/5a1b2c3d4e5f60718293a4b5','阿杰','用餐体验邀请','"op":"approve","id":12','"op":"reject","id":12'])assert.ok(c.includes(s),s);
 assert.equal(t.feishu.sent[0].card.config.update_multi,true);
 await t.make().sync();
 assert.equal(t.feishu.sent.length,1,'restart does not re-send');
});

test('a crash between recording and sending never leads to a second card',async()=>{
 const t=setup({activities:[dm(12)]});
 const state=path.join(t.runtime,'feishu-bridge','state.json');
 fs.mkdirSync(path.dirname(state),{recursive:true});
 fs.writeFileSync(state,json({cards:{12:{kind:'dm',state:'proposed',snap:dm(12),msg:null,sending:T0}},groups:{},threads:{},threadMsgs:{},images:{},seen:[],startedAt:T0}));
 await t.make().sync();
 assert.equal(t.feishu.sent.length,0);
});

test('a failed send is retried on the next poll',async()=>{
 const t=setup({activities:[dm(12)]});
 t.feishu.fail=true;await t.bridge.sync();
 t.feishu.fail=false;await t.bridge.sync();
 assert.equal(t.feishu.sent.length,1);
});

test('post card uploads photos once and shows them',async()=>{
 const dir=tmp();const a=path.join(dir,'1.jpg'),b=path.join(dir,'2.jpg');fs.writeFileSync(a,'x');fs.writeFileSync(b,'y');
 const post={id:7,kind:'post',device_id:'android:c7dee0b3',state:'proposed',created:T0,payload:{title:'徐汇宝藏面包店',content:'今天下班绕路去了…',tags:['上海面包','徐汇美食'],images:[a,b,path.join(dir,'missing.jpg')],persona:'小满',theme:'甜品'}};
 const t=setup({activities:[post]});
 await t.bridge.sync();
 assert.deepEqual(t.feishu.uploads,[a,b]);
 const c=json(t.feishu.sent[0].card);
 for(const s of ['Post P7','徐汇宝藏面包店','#上海面包','img_1.jpg','img_2.jpg','bisect','1 photo(s) could not be previewed'])assert.ok(c.includes(s),s);
 post.state='approved';post.decided_by='console';
 await t.bridge.sync();
 assert.equal(t.feishu.uploads.length,2,'cached image keys');
 assert.equal(t.feishu.updates.length,1,'card updated when decided elsewhere');
 assert.ok(json(t.feishu.updates[0].card).includes('Approved'));
});

test('approve button: approver decides with by=feishu:<open_id>, card shows the result',async()=>{
 const t=setup({activities:[dm(12)]});await t.bridge.sync();
 const r=await t.bridge.onCardAction(click('approve',12));
 const call=t.svc.calls.find(c=>c.path==='/v1/activities/decide');
 assert.deepEqual(call.body,{id:12,approved:true,by:'feishu:'+APPROVER});
 assert.equal(call.auth,'Bearer tok');
 assert.equal(r.toast.type,'success');
 assert.equal(r.card.type,'raw');
 const c=json(r.card.data);
 assert.ok(c.includes('Approved'));assert.ok(!c.includes('"op":"approve"'),'buttons gone');
 const again=await t.bridge.onCardAction(click('reject',12));
 assert.equal(again.toast.type,'info');assert.match(again.toast.content,/already approved/);
});

test('only the approver may decide',async()=>{
 const t=setup({activities:[dm(12)]});await t.bridge.sync();
 const r=await t.bridge.onCardAction(click('approve',12,OTHER));
 assert.equal(r.toast.type,'error');
 assert.ok(!t.svc.calls.some(c=>c.path.includes('decide')));
 const m=await t.bridge.onMessage(msg('ok D12',{openId:OTHER}));
 assert.equal(m.refused,'approver');
 assert.ok(!t.svc.calls.some(c=>c.method==='POST'));
});

test('nobody decides when no approver is configured',async()=>{
 const runtime=tmp(),svc=fakeService({activities:[dm(12)]}),feishu=fakeFeishu();
 const b=new Bridge({runtime,feishu,service:{url:'http://svc',token:'t',fetchImpl:svc.fetchImpl},chatId:'oc',approvers:[],now:()=>T0});
 assert.equal((await b.onCardAction(click('approve',12))).toast.type,'error');
});

test('@bot text commands: ok / reject with D, P, F ids',async()=>{
 const t=setup({activities:[dm(12),dm(13)]});await t.bridge.sync();
 await t.bridge.onMessage(msg('ok D12'));
 await t.bridge.onMessage(msg('reject  d13'));
 const decides=t.svc.calls.filter(c=>c.path==='/v1/activities/decide').map(c=>c.body);
 assert.deepEqual(decides,[{id:12,approved:true,by:'feishu:'+APPROVER},{id:13,approved:false,by:'feishu:'+APPROVER}]);
 assert.equal(t.feishu.updates.length,2,'both cards updated');
 assert.match(t.feishu.texts[0].text,/D12 approved/);assert.match(t.feishu.texts[1].text,/D13 rejected/);
 const wrong=await t.bridge.onMessage(msg('ok P12'));
 assert.equal(wrong.refused,'kind');
});

test('a duplicated event is handled once',async()=>{
 const t=setup({activities:[dm(12)]});await t.bridge.sync();
 const m=msg('ok D12',{id:'om_same'});
 await t.bridge.onMessage(m);assert.equal((await t.bridge.onMessage(m)).ignored,'duplicate');
 assert.equal(t.svc.calls.filter(c=>c.path==='/v1/activities/decide').length,1);
});

test('"ok" as a reply to the activity card decides it',async()=>{
 const t=setup({activities:[dm(12)]});await t.bridge.sync();
 await t.bridge.onMessage(msg('ok',{parent:t.feishu.sent[0].id}));
 assert.equal(t.svc.calls.find(c=>c.path==='/v1/activities/decide').body.id,12);
});

test('a DM that asks for contact details cannot be approved',async()=>{
 const bad=dm(14);bad.payload.message='你好！方便加个微信聊聊合作吗？';
 const t=setup({activities:[bad]});await t.bridge.sync();
 const c=json(t.feishu.sent[0].card);
 assert.ok(c.includes('Blocked'));assert.ok(!c.includes('"op":"approve"'));
 const r=await t.bridge.onCardAction(click('approve',14));
 assert.equal(r.toast.type,'error');
 await t.bridge.onMessage(msg('ok D14'));
 assert.ok(!t.svc.calls.some(c=>c.path.includes('decide')));
 await t.bridge.onCardAction(click('reject',14));
 assert.equal(t.svc.calls.find(c=>c.path==='/v1/activities/decide').body.approved,false);
});

test('follows: one plan card per settled batch, per-row buttons',async()=>{
 const t=setup({activities:[follow(21,T0-MIN),follow(22,T0-MIN)]});
 await t.bridge.sync();
 assert.equal(t.feishu.sent.length,0,'batch not settled yet');
 t.tick(2*MIN);await t.bridge.sync();await t.bridge.sync();
 assert.equal(t.feishu.sent.length,1);
 const c=json(t.feishu.sent[0].card);
 for(const s of ['Follow plan','F21','F22','KOL21','"op":"reject","id":22','Auto-approves after'])assert.ok(c.includes(s),s);
 const r=await t.bridge.onCardAction(click('reject',22));
 const after=json(r.card.data);
 assert.ok(after.includes('"op":"reject","id":21'),'F21 still open');
 assert.ok(!after.includes('"op":"reject","id":22'),'F22 decided');
 assert.ok(after.includes('Rejected'));
});

const press=(value,openId=APPROVER)=>({operator:{open_id:openId},action:{tag:'button',value},context:{open_message_id:'om_1',open_chat_id:'oc_test'}});
const post=id=>({id,kind:'post',device_id:'android:7e9c701e',state:'proposed',created:T0-10*MIN,payload:{title:'t',content:'c',tags:[],images:[]}});

test('Approve all on a DM card approves every DM shown and waiting, skips blocked ones, never posts',async()=>{
 const bad=dm(14);bad.payload.message='你好！方便加个微信聊聊合作吗？';
 const t=setup({activities:[dm(12),dm(13),bad,post(30)]});await t.bridge.sync();
 const card12=t.feishu.sent.find(s=>json(s.card).includes('DM D12')).card,c=json(card12);
 assert.ok(c.includes('"op":"approve_all","kind":"dm","id":12'),'button on the DM card');
 assert.ok(c.includes('"confirm"'),'asks before approving all');
 assert.ok(!json(t.feishu.sent.find(s=>json(s.card).includes('DM D14')).card).includes('approve_all'),'not on a blocked card');
 t.svc.activities.push(dm(15));   // proposed after the cards: has no card yet, so it waits
 const r=await t.bridge.onCardAction(press({op:'approve_all',kind:'dm',id:12}));
 assert.deepEqual(t.svc.calls.filter(x=>x.path==='/v1/activities/decide').map(x=>[x.body.id,x.body.approved,x.body.by]),
  [[12,true,'feishu:'+APPROVER],[13,true,'feishu:'+APPROVER]]);
 assert.equal(r.toast.type,'success');assert.match(r.toast.content,/Approved 2 DMs; 1 blocked/);
 assert.equal(r.card.type,'raw');assert.ok(json(r.card.data).includes('Approved'));
 assert.ok(t.feishu.updates.some(u=>json(u.card).includes('DM D13')&&json(u.card).includes('Approved')),'the other DM card is updated');
 assert.ok(!t.feishu.updates.some(u=>json(u.card).includes('DM D12')),'the pressed card is answered in the callback');
 assert.equal(t.svc.activities.find(a=>a.id===30).state,'proposed','posts are never approved in bulk');
 const again=await t.bridge.onCardAction(press({op:'approve_all',kind:'dm',id:12}));
 assert.equal(again.toast.type,'info');assert.match(again.toast.content,/Nothing waiting/);
 const other=await t.bridge.onCardAction(press({op:'approve_all',kind:'dm',id:13},OTHER));
 assert.equal(other.toast.type,'error');
});

test('Approve all on a follow plan approves the waiting follows of that plan only',async()=>{
 const t=setup({activities:[follow(21,T0-MIN),follow(22,T0-MIN),follow(23,T0-MIN)]});
 t.tick(2*MIN);await t.bridge.sync();
 assert.ok(json(t.feishu.sent[0].card).includes('Approve all (3)'));
 await t.bridge.onCardAction(click('reject',22));
 const gid=Object.keys(t.bridge.state.groups)[0];
 const r=await t.bridge.onCardAction(press({op:'approve_all',group:gid}));
 assert.deepEqual(t.svc.calls.filter(x=>x.path==='/v1/activities/decide').map(x=>[x.body.id,x.body.approved]),[[22,false],[21,true],[23,true]]);
 assert.match(r.toast.content,/Approved 2 follows/);
 const after=json(r.card.data);
 assert.ok(!after.includes('"op":"approve"'),'no open rows left');
 assert.ok(!after.includes('Approve all'),'the button goes once nothing waits');
});

test('@bot "ok all" approves every waiting DM and follow, "ok all F" only follows; never posts',async()=>{
 const t=setup({activities:[dm(12),follow(21,T0-5*MIN),post(30)]});await t.bridge.sync();
 assert.equal((await t.bridge.onMessage(msg('ok all',{openId:OTHER}))).refused,'approver');
 assert.ok(!t.svc.calls.some(x=>x.path.includes('decide')));
 const f=await t.bridge.onMessage(msg('ok all F'));
 assert.deepEqual(t.svc.calls.filter(x=>x.path==='/v1/activities/decide').map(x=>x.body.id),[21]);
 assert.match(f.decided.message,/Approved 1 follow\./);
 await t.bridge.onMessage(msg('approve all'));
 assert.deepEqual(t.svc.calls.filter(x=>x.path==='/v1/activities/decide').map(x=>x.body.id),[21,12]);
 assert.match(t.feishu.texts.at(-1).text,/Approved 1 DM\./);
 assert.ok(t.feishu.updates.some(u=>json(u.card).includes('DM D12')&&json(u.card).includes('Approved')));
 assert.equal(t.svc.activities.find(a=>a.id===30).state,'proposed');
 await t.bridge.onMessage(msg('ok all'));
 assert.match(t.feishu.texts.at(-1).text,/Nothing waiting/);
});

test('decide falls back to the legacy approve/reject route',async()=>{
 const runtime=tmp(),svc=fakeService({activities:[dm(12)],legacy:true}),feishu=fakeFeishu();
 const b=new Bridge({runtime,feishu,service:{url:'http://svc',token:'t',fetchImpl:svc.fetchImpl},chatId:'oc',approvers:[APPROVER],now:()=>T0});
 await b.sync();
 const r=await b.onCardAction(click('reject',12));
 assert.equal(r.toast.type,'success');
 assert.deepEqual(svc.calls.find(c=>c.path==='/v1/activities/12/reject').body,{by:'feishu:'+APPROVER});
});

const thread=(msgs,extra={})=>({device_id:'android:c7dee0b3',user_id:'5a1b2c3d4e5f60718293a4b5',nickname:'吃货小王',
 profile_url:'https://www.xiaohongshu.com/user/profile/5a1b2c3d4e5f60718293a4b5',messages:msgs,last_in_at:Math.max(0,...msgs.filter(m=>m.dir==='in').map(m=>m.at)),...extra});

test('KOL reply: whole thread card once, later replies go under it',async()=>{
 const t=setup();
 t.svc.threads=[thread([{dir:'out',text:'你好，想邀请你来试吃',at:T0-60*MIN},{dir:'in',text:'可以呀，什么店？',at:T0-5*MIN}])];
 await t.bridge.sync();await t.bridge.sync();
 assert.equal(t.feishu.sent.length,1);
 const c=json(t.feishu.sent[0].card);
 for(const s of ['KOL replied','吃货小王','https://www.xiaohongshu.com/user/profile/5a1b2c3d4e5f60718293a4b5','小满','android:c7dee0b3','想邀请你来试吃','可以呀，什么店？','reply to this card'])assert.ok(c.includes(s),s);
 t.svc.threads=[thread([...t.svc.threads[0].messages,{dir:'in',text:'在哪个区？',at:T0+MIN}])];
 t.tick(2*MIN);await t.bridge.sync();
 assert.equal(t.feishu.replies.length,1);assert.equal(t.feishu.replies[0].parent,t.feishu.sent[0].id);
 assert.ok(json(t.feishu.replies[0].card).includes('在哪个区？'));
 assert.ok(t.svc.calls.some(c=>c.path.startsWith('/v1/dm/threads?since=')));
});

test('old replies from before the bridge started are not announced',async()=>{
 const t=setup();
 t.svc.threads=[thread([{dir:'in',text:'old',at:T0-3*24*60*MIN}])];
 await t.bridge.sync();
 assert.equal(t.feishu.sent.length,0);
});

test('a person answers by replying to the thread card; contact asks are refused',async()=>{
 const t=setup();
 t.svc.threads=[thread([{dir:'in',text:'可以呀',at:T0-MIN}])];
 await t.bridge.sync();
 const card=t.feishu.sent[0].id;
 const r=await t.bridge.onMessage(msg('太好了！周六中午方便吗？',{parent:card}));
 assert.equal(r.relayed.id,99);
 assert.deepEqual(t.svc.calls.find(c=>c.path==='/v1/dm/reply').body,{device_id:'android:c7dee0b3',user_id:'5a1b2c3d4e5f60718293a4b5',text:'太好了！周六中午方便吗？'});
 assert.match(t.feishu.texts.at(-1).text,/Queued as D99: 小满 sends it to 吃货小王/);
 for(const bad of ['加我微信 abc123','我的vx是abc','电话 13800000000','看这个 https://x.cn']){
  assert.equal((await t.bridge.onMessage(msg(bad,{parent:card}))).refused,'contact',bad);
 }
 assert.equal(t.svc.calls.filter(c=>c.path==='/v1/dm/reply').length,1);
 assert.equal((await t.bridge.onMessage(msg('想问下怎么联系您比较方便？',{parent:card}))).relayed.id,99,'asking how to stay in touch is allowed for people');
 assert.equal((await t.bridge.onMessage(msg('好的',{parent:card,openId:OTHER}))).refused,'approver');
});

test('card markdown escapes KOL text',()=>{
 const a=dm(5);a.payload.nickname='**[x](http://evil)**';
 const card=cards.dmCard(a),body=json(card.body);   // the header is plain_text, safe as-is
 assert.ok(!body.includes('[x](http://evil)'));assert.ok(!body.includes('**[x]'));
 assert.equal(card.header.title.tag,'plain_text');
});

test('long connection registers both handlers and answers card callbacks',async()=>{
 const t=setup({activities:[dm(12)]});await t.bridge.sync();
 const seen={};
 const lark={LoggerLevel:{warn:2},
  WSClient:class{constructor(o){seen.opts=o;}async start({eventDispatcher}){seen.dispatcher=eventDispatcher;}},
  EventDispatcher:class{constructor(){this.h={};}register(h){Object.assign(this.h,h);return this;}}};
 await t.bridge.connect(lark);
 assert.equal(seen.opts.appId,'cli_0123456789abcdef');
 assert.deepEqual(Object.keys(seen.dispatcher.h).sort(),['card.action.trigger','im.message.receive_v1']);
 const resp=await seen.dispatcher.h['card.action.trigger'](click('approve',12));
 assert.equal(resp.toast.type,'success');
 assert.equal(seen.dispatcher.h['im.message.receive_v1'](msg('reject D12')),undefined,'acknowledged at once');
});

test('Feishu client: token cache, card send, image upload',async()=>{
 const calls=[];const dir=tmp(),img=path.join(dir,'a.png');fs.writeFileSync(img,'png');
 const fetchImpl=async(url,o)=>{calls.push({url,o});
  if(url.endsWith('/tenant_access_token/internal'))return {json:async()=>({code:0,tenant_access_token:'t-1',expire:7200})};
  if(url.includes('/im/v1/images'))return {json:async()=>({code:0,data:{image_key:'img_k'}})};
  return {json:async()=>({code:0,data:{message_id:'om_x'}})};};
 const f=new Feishu({appId:'cli_x',appSecret:'s',fetchImpl,now:()=>T0});
 assert.equal(await f.sendCard('oc_1',{schema:'2.0'}),'om_x');
 assert.equal(await f.uploadImage(img),'img_k');
 await f.updateCard('om_x',{schema:'2.0'});
 assert.equal(calls.filter(c=>c.url.includes('tenant_access_token')).length,1);
 const send=calls.find(c=>c.url.includes('/im/v1/messages?receive_id_type=chat_id'));
 assert.equal(JSON.parse(send.o.body).msg_type,'interactive');
 assert.equal(send.o.headers.Authorization,'Bearer t-1');
 assert.ok(calls.find(c=>c.url.includes('/im/v1/images')).o.body instanceof FormData);
 assert.equal(calls.find(c=>c.o.method==='PATCH').url,'https://open.feishu.cn/open-apis/im/v1/messages/om_x');
});

test('fromEnv: test chat override, dry run never builds a real client',()=>{
 const root=tmp(),runtime=tmp();
 fs.writeFileSync(path.join(root,'.env'),'FEISHU_APP_ID=cli_0123456789abcdef\nFEISHU_APP_SECRET=sec\nFEISHU_CHAT_ID=oc_real\nFEISHU_APPROVER_OPEN_ID=ou_a, ou_b\n');
 const {bridge,dry}=fromEnv({analysisRoot:root,runtime,env:{FEISHU_BRIDGE_CHAT_ID:'oc_test',FEISHU_BRIDGE_DRY_RUN:'1'},log:()=>{}});
 assert.equal(dry,true);assert.equal(bridge.chatId,'oc_test');
 assert.deepEqual([...bridge.approvers],['ou_a','ou_b']);
 assert.ok(bridge.file.endsWith('state.dry-run.json'));
 assert.throws(()=>fromEnv({analysisRoot:tmp(),runtime,env:{},log:()=>{}}),/required/);
});

test('systemd unit runs the bridge and is not installed by the repo',()=>{
 const unit=fs.readFileSync(path.join(__dirname,'..','deploy','systemd','crawler-feishu-bridge.service'),'utf8');
 assert.match(unit,/ExecStart=\/usr\/bin\/node .*tools\/feishu-bridge\/main\.js/);
 assert.match(unit,/WantedBy=default.target/);
});
