'use strict';
// Reply flow: reading a creator's reply (local model, rules fallback), the
// Feishu card buttons (send the one fixed line / save WeChat ID / skip),
// reminders, and the service's no_response stop.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const flow=require('../tools/feishu-bridge/reply_flow');
const cards=require('../tools/feishu-bridge/cards');
const {Bridge}=require('../tools/feishu-bridge/bridge');
const {Store}=require('../service/store');
const {WebActivity,NO_RESPONSE_MS}=require('../service/web_activity');

const MIN=60000,HOUR=60*MIN,DAY=24*HOUR,T0=Date.parse('2026-12-02T02:00:00Z');
const APPROVER='ou_approver000000000000000000000001';
const UID='5a1b2c3d4e5f60718293a4b5',DEV='android:7e9c701e',KEY=DEV+'|'+UID;
const tmp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'reply-flow-'));

// ---------- WeChat ID extraction ----------
test('WeChat IDs written indirectly are found; ordinary words are not',()=>{
 const cases=[
  ['可以呀 v: abc123','abc123'],['V：Abc_1234','Abc_1234'],['绿泡泡 abc123x','abc123x'],['绿泡泡abc123x','abc123x'],
  ['vx abc_123','abc_123'],['wx：lily-2024','lily-2024'],['加v miaomiao88','miaomiao88'],['薇 tasty_food','tasty_food'],
  ['微信号是 foodie2025','foodie2025'],['我的v是 hello_kitty','hello_kitty'],['➕v chihuo666','chihuo666'],
  ['13812345678 这个就是','13812345678'],['电话同v 15900001111','15900001111'],
  ['very good 谢谢','null'],['好的呀，期待','null'],['vx abc','null'],['价格多少 12345678901234','null'],['review123 很好','null'],
 ];
 for(const [text,want] of cases)assert.equal(String(flow.extractWechat(text)),want,text);
});

test('the reading is about the creator words since our last message',()=>{
 const m=[{dir:'out',text:'你好'},{dir:'in',text:'旧的'},{dir:'out',text:'谢谢'},{dir:'in',text:'可以'},{dir:'in',text:'v: abc123'}];
 assert.equal(flow.latestInbound(m),'可以\nv: abc123');
});

// ---------- model answer parsing ----------
test('model answers are parsed: JSON, fenced JSON, bare word; invented IDs are dropped',()=>{
 const text='可以的 有兴趣';
 assert.deepEqual(flow.parseAnswer('{"class":"interested","wechat":null}',text),{class:'interested',wechat:null,by:'model'});
 assert.deepEqual(flow.parseAnswer('```json\n{"class":"question","wechat":null}\n```',text),{class:'question',wechat:null,by:'model'});
 assert.equal(flow.parseAnswer('declined',text).class,'declined');
 assert.equal(flow.parseAnswer('I cannot tell',text).class,'other');
 // The model invents an ID that is not in the text: ignored.
 assert.equal(flow.parseAnswer('{"class":"interested","wechat":"made_up99"}',text).wechat,null);
 // The model finds a real one: kept, and the class becomes gave_contact.
 assert.deepEqual(flow.parseAnswer('{"class":"interested","wechat":"tasty_food"}','好呀 薇 tasty_food'),{class:'gave_contact',wechat:'tasty_food',by:'model'});
 // The model misses an ID the rules see.
 assert.equal(flow.parseAnswer('{"class":"other","wechat":null}','v: abc123').wechat,'abc123');
 // Declined stays declined even with digits around.
 assert.equal(flow.parseAnswer('{"class":"declined","wechat":null}','不用了 13812345678').class,'declined');
 // No model: rules only.
 assert.deepEqual(flow.parseAnswer(null,'绿泡泡 abc123x'),{class:'gave_contact',wechat:'abc123x',by:'rules'});
 assert.deepEqual(flow.parseAnswer(null,'好的'),{class:'unclassified',wechat:null,by:'rules'});
});

test('classify sends our last message and the reply to the model',async()=>{
 const seen=[];
 const r=await flow.classify({messages:[{dir:'out',text:'想邀请你来试吃'},{dir:'in',text:'在哪里呀？'}]},{ask:async(s,u)=>{seen.push(JSON.parse(u));return '{"class":"question","wechat":null}';}});
 assert.equal(r.class,'question');
 assert.deepEqual(seen[0],{our_last_message:'想邀请你来试吃',creator_reply:'在哪里呀？'});
});

test('localAsk only talks to a local provider; a metered source is never called',async()=>{
 const root=tmp();fs.mkdirSync(path.join(root,'runtime'));fs.mkdirSync(path.join(root,'core','llm'),{recursive:true});
 const write=(agent,catalog)=>{fs.writeFileSync(path.join(root,'runtime','llm-settings.json'),JSON.stringify({agent}));fs.writeFileSync(path.join(root,'core','llm','sources.json'),JSON.stringify(catalog));};
 const calls=[],bodies=[];const fetchImpl=async(url,o)=>{calls.push(url);bodies.push(JSON.parse(o.body));return {ok:true,json:async()=>({choices:[{message:{content:'{"class":"interested"}'}}]})};};
 write('paid',{paid:{provider:'deepseek',base_url:'https://api.deepseek.com',model:'deepseek-chat'}});
 assert.equal(await flow.localAsk({analysisRoot:root,fetchImpl})('s','u'),null);
 write('local',{local:{provider:'local',base_url:'https://api.example.com',model:'x'}});
 assert.equal(await flow.localAsk({analysisRoot:root,fetchImpl})('s','u'),null,'a "local" label on a remote URL is refused');
 assert.equal(calls.length,0);
 write('local',{local:{provider:'local',base_url:'http://127.0.0.1:18199',model:'DeepSeek'}});
 const ask=flow.localAsk({analysisRoot:root,fetchImpl,perHour:2});
 assert.equal(await ask('s','u'),'{"class":"interested"}');
 await ask('s','u');assert.equal(await ask('s','u'),null,'hourly cap');
 assert.deepEqual(calls,['http://127.0.0.1:18199/v1/chat/completions','http://127.0.0.1:18199/v1/chat/completions']);
 assert.ok(bodies[0].max_tokens>=600,'room for the model to reason before answering');
 assert.equal(bodies[0].reasoning_effort,'none','no reasoning unless sources.json sets it');
 write('local',{local:{provider:'local',base_url:'http://127.0.0.1:18199',model:'q',reasoning_effort:'low'}});
 await flow.localAsk({analysisRoot:root,fetchImpl})('s','u');
 assert.equal(bodies.at(-1).reasoning_effort,'low');
});

test('the fixed follow-up passes every DM gate (phone, bridge relay)',()=>{
 const src=fs.readFileSync(path.join(__dirname,'..','adapters','xhs-phone','social.js'),'utf8');
 const literal=src.match(/const CONTACT=(\/.*\/[a-z]*);/)[1];
 const phoneGate=eval(literal);
 assert.equal(flow.FOLLOW_UP,'那怎么联系你比较方便呀？');
 assert.equal(phoneGate.test(flow.FOLLOW_UP),false);
 assert.equal(cards.CONTACT.test(flow.FOLLOW_UP),false);
});

test('contact saver: pending while the helper is missing, then runs it',async()=>{
 const root=tmp(),runs=[];
 let reply={uid:UID,saved:true};
 const run=(cmd,args,opts,cb)=>{runs.push(args.slice(1));cb(null,JSON.stringify(reply,null,1),'');};
 const saver=flow.contactSaver({analysisRoot:root,run});
 assert.equal(saver.available(),false);
 assert.deepEqual(await saver.save(UID,'abc123'),{pending:true});
 fs.mkdirSync(path.join(root,'tools'));fs.writeFileSync(path.join(root,'tools','rockhouse_contact.py'),'');
 assert.equal((await saver.save(UID,'abc123')).ok,true);
 assert.deepEqual(runs,[['save-wechat',UID,'abc123']]);
 assert.equal((await saver.save(UID,'x y')).code,'INVALID_INPUT');
 reply={uid:UID,saved:false,reason:'already_has_wechat'};
 assert.deepEqual(await saver.save(UID,'abc123'),{ok:true,already:true},'an existing wx_id is never overwritten: done');
 reply={uid:UID,saved:false,reason:'creator_not_in_catalog'};
 assert.deepEqual(await saver.save(UID,'abc123'),{ok:false,code:'creator_not_in_catalog'});
 const failing=flow.contactSaver({analysisRoot:root,run:(c,a,o,cb)=>cb(Object.assign(Error('x'),{code:1}),'','Traceback\nNo kol_users row for uid')});
 assert.deepEqual(await failing.save(UID,'abc123'),{ok:false,code:'No kol_users row for uid'});
});

// ---------- bridge: card, actions, reminders ----------
function fakeService(threads){
 const s={threads,calls:[],annotations:[]};
 s.fetchImpl=async(url,opts={})=>{
  const u=new URL(url),body=opts.body?JSON.parse(opts.body):null;
  s.calls.push({method:opts.method,path:u.pathname,body});
  const json=(status,v)=>({ok:status<400,status,json:async()=>v});
  if(u.pathname==='/v1/activities')return json(200,{activities:[]});
  if(u.pathname==='/v1/dm/threads')return json(200,{threads:s.threads});
  if(u.pathname==='/v1/dm/annotate'){s.annotations.push(body.fields);return json(200,{});}
  if(u.pathname==='/v1/dm/reply')return json(201,{id:77,kind:'dm',state:'approved',payload:{message:body.text}});
  return json(404,{error:{code:'NOT_FOUND'}});
 };
 return s;
}
function fakeFeishu(){
 let n=0;const f={sent:[],updates:[],texts:[],replies:[]};
 f.sendCard=async(chat,card)=>{const id='om_'+(++n);f.sent.push({id,card});return id;};
 f.replyCard=async(parent,card)=>{const id='om_'+(++n);f.replies.push({id,parent,card});return id;};
 f.updateCard=async(msg,card)=>{f.updates.push({msg,card});};
 f.replyText=async(msg,text)=>{f.texts.push({msg,text});return 'om_t'+(++n);};
 return f;
}
const thread=(text,at=T0-MIN)=>({device_id:DEV,user_id:UID,nickname:'吃货小王',profile_url:null,last_in_at:at,
 messages:[{dir:'out',text:'你好，想邀请你来试吃',at:at-DAY},{dir:'in',text,at}]});
function setup({text='有兴趣呀',answer='{"class":"interested","wechat":null}',contacts=null}={}){
 let now=T0;const svc=fakeService([thread(text)]),feishu=fakeFeishu(),asks=[];
 const bridge=new Bridge({runtime:tmp(),feishu,service:{url:'http://svc',token:'t',fetchImpl:svc.fetchImpl},chatId:'oc',approvers:[APPROVER],
  now:()=>now,ask:async(s,u)=>{asks.push(u);return answer;},contacts});
 return {bridge,svc,feishu,asks,tick:ms=>{now+=ms;},now:()=>now};
}
const flat=card=>JSON.stringify(card);
const press=(op,{forAt=T0-MIN,form}={})=>({operator:{open_id:APPROVER},action:{tag:'button',value:{op,key:KEY,for:forAt},...(form?{form_value:form}:{})}});

test('a new reply is read, stored on the thread, and the card offers the fixed line and Skip',async()=>{
 const t=setup();
 const r=await t.bridge.sync();
 assert.equal(r.threads,1);assert.equal(t.asks.length,1);
 assert.deepEqual(t.svc.annotations[0],{reply_class:'interested',reply_wechat:null,reply_for:T0-MIN,reply_action:null});
 const card=flat(t.feishu.sent[0].card);
 assert.match(card,/Interested/);assert.match(card,/dm_send/);assert.match(card,/dm_skip/);
 assert.match(card,/那怎么联系你比较方便呀？/);
 assert.doesNotMatch(card,/dm_save/,'no ID found: no save form');
 await t.bridge.sync();assert.equal(t.feishu.sent.length,1,'never re-sent');assert.equal(t.asks.length,1,'read once');
});

test('a declined reply offers Skip only; a found ID offers an editable save form',async()=>{
 const d=setup({text:'不用了谢谢',answer:'{"class":"declined","wechat":null}'});await d.bridge.sync();
 const c1=flat(d.feishu.sent[0].card);assert.doesNotMatch(c1,/dm_send/);assert.match(c1,/dm_skip/);
 const g=setup({text:'可以呀 绿泡泡 abc123x',answer:'{"class":"gave_contact","wechat":"abc123x"}'});await g.bridge.sync();
 const c2=g.feishu.sent[0].card,form=c2.body.elements.find(e=>e.tag==='form');
 assert.ok(form,'save form present');
 assert.equal(form.elements[0].default_value,'abc123x');
 assert.equal(form.elements[1].form_action_type,'submit');
 assert.doesNotMatch(flat(c2),/dm_send/,'gave_contact: no follow-up needed');
});

test('Send queues exactly the fixed line through reply(), once',async()=>{
 const t=setup();await t.bridge.sync();
 const out=await t.bridge.onCardAction(press('dm_send'));
 assert.equal(out.toast.type,'success');
 const reply=t.svc.calls.find(c=>c.path==='/v1/dm/reply');
 assert.deepEqual(reply.body,{device_id:DEV,user_id:UID,text:'那怎么联系你比较方便呀？',by:'feishu:'+APPROVER});
 assert.deepEqual(t.svc.annotations.at(-1),{reply_action:'sent',reply_action_by:'feishu:'+APPROVER});
 assert.match(flat(out.card.data),/Follow-up queued/);assert.doesNotMatch(flat(out.card.data),/dm_send/);
 const again=await t.bridge.onCardAction(press('dm_send'));
 assert.equal(again.toast.type,'info');
 assert.equal(t.svc.calls.filter(c=>c.path==='/v1/dm/reply').length,1);
 const stale=await t.bridge.onCardAction(press('dm_skip',{forAt:T0-HOUR}));
 assert.match(stale.toast.content,/older reply/);
 const other=await t.bridge.onCardAction({operator:{open_id:'ou_x'},action:{value:{op:'dm_send',key:KEY,for:T0-MIN}}});
 assert.equal(other.toast.type,'error');
});

test('Save uses the edited ID; pending without the helper, written once it lands',async()=>{
 let available=false;const saves=[];
 const contacts={available:()=>available,save:async(uid,w)=>{if(!available)return {pending:true};saves.push([uid,w]);return {ok:true};}};
 const t=setup({text:'v: abc123',answer:'{"class":"gave_contact","wechat":"abc123"}',contacts});await t.bridge.sync();
 const bad=await t.bridge.onCardAction(press('dm_save',{form:{wechat:'a b'}}));
 assert.equal(bad.toast.type,'error');
 const out=await t.bridge.onCardAction(press('dm_save',{form:{wechat:'abc1234'}}));
 assert.equal(out.toast.type,'success');assert.match(out.toast.content,/once the helper/);
 assert.deepEqual(t.svc.annotations.at(-1),{reply_action:'saved',reply_action_by:'feishu:'+APPROVER,wechat_saved:'abc1234',wechat_pending:1,status:'wechat_saved_pending'});
 assert.match(flat(out.card.data),/WeChat ID kept/);
 available=true;await t.bridge.sync();
 assert.deepEqual(saves,[[UID,'abc1234']]);
 assert.deepEqual(t.svc.annotations.at(-1),{wechat_pending:0,status:'wechat_saved'});
 assert.match(flat(t.feishu.updates.at(-1).card),/WeChat ID saved/);
 await t.bridge.sync();assert.equal(saves.length,1,'saved once');
});

test('a failed ROCK-HOUSE write stays pending and is retried hourly',async()=>{
 let result={ok:false,code:'creator_not_in_catalog'};const saves=[];
 const contacts={available:()=>true,save:async(uid,w)=>{saves.push(w);return result;}};
 const t=setup({text:'v: abc123',answer:'{"class":"gave_contact","wechat":"abc123"}',contacts});await t.bridge.sync();
 const out=await t.bridge.onCardAction(press('dm_save'));
 assert.equal(out.toast.type,'error');assert.match(out.toast.content,/creator_not_in_catalog/);
 assert.equal(t.svc.annotations.at(-1).status,'wechat_saved_pending');
 assert.match(flat(out.card.data),/retried every hour/);
 t.tick(10*MIN);await t.bridge.sync();assert.equal(saves.length,1,'not before an hour');
 result={ok:true};t.tick(HOUR);await t.bridge.sync();
 assert.equal(saves.length,2);assert.equal(t.svc.annotations.at(-1).status,'wechat_saved');
 assert.match(flat(t.feishu.updates.at(-1).card),/WeChat ID saved/);
 t.tick(7*HOUR);await t.bridge.sync();assert.equal(t.feishu.texts.length,0,'decided: no reminders');
});

test('Skip closes the card; no reminders afterwards',async()=>{
 const t=setup();await t.bridge.sync();
 await t.bridge.onCardAction(press('dm_skip'));
 assert.deepEqual(t.svc.annotations.at(-1),{reply_action:'skipped',reply_action_by:'feishu:'+APPROVER});
 t.tick(30*HOUR);await t.bridge.sync();
 assert.equal(t.feishu.texts.length,0);
});

test('untouched card: one reminder at 6 h, one closing notice 24 h after the reply',async()=>{
 const t=setup();await t.bridge.sync();
 t.tick(6*HOUR-2*MIN);await t.bridge.sync();assert.equal(t.feishu.texts.length,0,'not yet');
 t.tick(3*MIN);await t.bridge.sync();
 assert.equal(t.feishu.texts.length,1);assert.match(t.feishu.texts[0].text,/^Reminder: 吃货小王's reply has waited 6 h/);
 assert.equal(t.feishu.texts[0].msg,'om_1','under the card');
 t.tick(HOUR);await t.bridge.sync();assert.equal(t.feishu.texts.length,1,'reminded once');
 t.tick(17*HOUR);await t.bridge.sync();
 assert.equal(t.feishu.texts.length,2);assert.match(t.feishu.texts[1].text,/^Reply window closing/);
 t.tick(DAY);await t.bridge.sync();assert.equal(t.feishu.texts.length,2,'closing notice once');
});

test('a typed @bot answer counts as our reply (no reminder)',async()=>{
 const t=setup();await t.bridge.sync();
 const msg={sender:{sender_type:'user',sender_id:{open_id:APPROVER}},message:{message_id:'om_in1',message_type:'text',parent_id:'om_1',root_id:'om_1',content:JSON.stringify({text:'@_user_1 周末可以吗'})}};
 await t.bridge.onMessage(msg);
 assert.deepEqual(t.svc.annotations.at(-1),{reply_action:'sent',reply_action_by:'feishu:relay'});
 t.tick(7*HOUR);await t.bridge.sync();
 assert.equal(t.feishu.texts.filter(x=>/Reminder/.test(x.text)).length,0);
});

test('model down: the card still comes, read by rules only',async()=>{
 const t=setup({text:'vx: abc_123',answer:null});await t.bridge.sync();
 const c=flat(t.feishu.sent[0].card);
 assert.match(c,/rules only/);assert.match(c,/abc_123/);assert.match(c,/dm_save/);
});

// ---------- service: annotate, no_response ----------
function service(t){
 let now=T0;
 const store=new Store(':memory:',{now:()=>now});
 store.register({id:DEV,kind:'android',serial:'fake',capabilities:[{platform:'xiaohongshu',operation:'profile.posts'}]});
 const activity=new WebActivity(store,new Map([[DEV,{activity:async()=>({}),textInput:true}]]),{phoneActivity:true,plan:{devices:{}}});
 t.after(async()=>{await activity.close();store.close();});
 const out=(at)=>store.db.prepare(`INSERT INTO dm_threads(device_id,user_id,nickname,messages,checked_at) VALUES (?,?,?,?,?)
  ON CONFLICT(device_id,user_id) DO UPDATE SET messages=excluded.messages`).run(DEV,UID,'吃货小王',JSON.stringify([{dir:'out',text:'你好',at}]),at);
 return {store,activity,out,tick:ms=>{now+=ms;},now:()=>now};
}

test('annotate stores the reading on the thread and refuses unknown fields or classes',t=>{
 const s=service(t);s.out(T0);
 const row=s.activity.annotate(DEV,UID,{reply_class:'interested',reply_wechat:'abc123',reply_for:T0});
 assert.equal(row.reply_class,'interested');assert.equal(row.reply_wechat,'abc123');
 const done=s.activity.annotate(DEV,UID,{reply_action:'saved',wechat_saved:'abc123',wechat_pending:1});
 assert.equal(done.reply_action_at,T0);assert.equal(done.wechat_pending,1);
 assert.throws(()=>s.activity.annotate(DEV,UID,{reply_class:'maybe'}),/ACTIVITY_PAYLOAD_INVALID/);
 assert.throws(()=>s.activity.annotate(DEV,UID,{status:'no_response'}),/ACTIVITY_PAYLOAD_INVALID/,'only the service sets no_response');
 assert.equal(s.activity.annotate(DEV,UID,{status:'wechat_saved'}).status_at,T0);
 s.tick(10*24*HOUR);assert.deepEqual(s.activity.markSilent(),[],'a saved WeChat ID is never turned into no_response');
 assert.throws(()=>s.activity.annotate(DEV,'ffffffffffffffffffffffff',{}),/DM_THREAD_NOT_FOUND/);
});

test('creator silent 3 days after our last message: no_response, nothing more is sent',t=>{
 const s=service(t);s.out(T0);
 const pending=s.activity.propose('dm',DEV,{user_id:UID,nickname:'吃货小王',message:'再问一下',reply:true});
 s.activity.decide(pending.id,true);
 s.tick(NO_RESPONSE_MS-MIN);
 assert.deepEqual(s.activity.markSilent(),[],'not yet');
 s.tick(2*MIN);
 assert.equal(s.activity.threads({since:0})[0].status,'no_response','threads() marks too and shows it');
 const row=s.store.db.prepare('SELECT status FROM dm_threads WHERE user_id=?').get(UID);
 assert.equal(row.status,'no_response');
 assert.equal(s.activity.get(pending.id).state,'rejected','a waiting DM is withdrawn');
 assert.equal(s.activity.get(pending.id).decided_by,'no_response');
 assert.throws(()=>s.activity.propose('dm',DEV,{user_id:UID,message:'你好'}),/DM_NO_RESPONSE/);
 assert.throws(()=>s.activity.reply(DEV,UID,'那怎么联系你比较方便呀？'),/DM_NO_RESPONSE/);
 assert.equal(s.activity.due(DEV,s.now(),{phone:true})?.kind==='dm',false,'due never picks it');
 assert.ok(s.store.db.prepare("SELECT 1 FROM events WHERE type='dm.no_response'").get());
 // The creator writes again: back in the flow.
 s.activity.saveThread(DEV,{user_id:UID,nickname:'吃货小王',messages:[{dir:'out',text:'你好',at:T0},{dir:'in',text:'不好意思才看到'}]});
 assert.equal(s.store.db.prepare('SELECT status FROM dm_threads WHERE user_id=?').get(UID).status,null);
 assert.equal(s.activity.reply(DEV,UID,'那怎么联系你比较方便呀？').state,'approved');
});

test('a thread whose last message is the creator never becomes no_response',t=>{
 const s=service(t);
 s.activity.saveThread(DEV,{user_id:UID,nickname:'x',messages:[{dir:'out',text:'你好',at:T0},{dir:'in',text:'嗯'}]});
 s.tick(10*DAY);
 assert.deepEqual(s.activity.markSilent(),[]);
});
