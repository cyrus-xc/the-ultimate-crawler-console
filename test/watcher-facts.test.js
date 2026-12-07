'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {incidentFacts,prompt,parseAnswer,fallback}=require('../tools/watcher/facts');

const MIN=60000,at=Date.UTC(2026,11,5,10,38);
// The 12-05 18:38 Redmi record: a result list that stopped loading after
// searches in quick succession, no overlay.
const stalled={code:'UI_BLOCKED',op:'search.posts',overlay:null,labels:['5:18','上海的皮皮虾确实好吃','Top','Latest','Nearby']};
const stalledSeq={items:[
 {t:-366,op:'search.posts',secs:161,state:'succeeded',code:null},{t:-201,op:'search.posts',secs:156,state:'succeeded',code:null},
 {t:-32,op:'search.posts',secs:32,state:'failed',code:'SEARCH_NEXT_PAGE_UNAVAILABLE'},{t:8,op:'search.posts',secs:34,state:'failed',code:'SEARCH_NEXT_PAGE_UNAVAILABLE'},
 {t:47,op:'profile.posts',secs:24,state:'succeeded',code:null}],gaps_s:[4,13,8,4],pacing:{count_today:60}};
const swipes=n=>Array.from({length:n},(_,i)=>({at:at-20*MIN+i*4000,device_id:'android:r',kind:'swipe'}));

test('a stalled result list with close searches yields stalled pages and a search burst, low confidence',()=>{
 const r=incidentFacts(stalled,stalledSeq,swipes(20),{searchGapMin:4,dailyCap:200,countToday:60});
 assert.equal(r.facts.platform_signal,false);assert.equal(r.facts.screen_is_result_list,true);
 assert.equal(r.facts.searches_30min,4);assert.equal(r.facts.stalled_pages_30min,2);
 assert.deepEqual(r.candidates.map(c=>c.id).sort(),['search_burst','stalled_pages'],'15 swipes a minute is a feed read, not fast gestures');
 assert.match(r.candidates.find(c=>c.id==='stalled_pages').evidence,/no overlay/);
 assert.equal(r.confidence,'low','several causes compete');
 assert.equal(require('../tools/watcher/facts').codeScreen(r.facts),'the ordinary search result list, no overlay');
 const fast=incidentFacts(stalled,stalledSeq,Array.from({length:40},(_,i)=>({at:at-5*MIN+i*1500,device_id:'android:r',kind:'swipe'})),{searchGapMin:4});
 assert.ok(fast.candidates.some(c=>c.id==='fast_gestures'),'40 swipes 1.5 s apart are fast');
});

test('our own filter sheet left open over the results is our miss, not a stalled list',()=>{
 const r=incidentFacts({...stalled,panel:true},{items:[{t:-43,op:'search.posts',secs:43,state:'failed',code:'SEARCH_NEXT_PAGE_UNAVAILABLE'}],gaps_s:[]},swipes(3),{searchGapMin:4});
 assert.deepEqual(r.candidates.map(c=>c.id),['our_ui_miss']);assert.equal(r.candidates[0].review,null);assert.equal(r.confidence,'high');
 assert.equal(require('../tools/watcher/facts').codeScreen(r.facts),'the search filter sheet, open over the results');
});

test('notices, session expiry and our own UI misses are named as such, with no value to change',()=>{
 for(const [code,id] of [['XHS_NOTICE','notice_only'],['LOGIN_REQUIRED','session_expiry'],['QUICK_FILTER_RESET_UNAVAILABLE','our_ui_miss']]){
  const r=incidentFacts({code},{items:[{t:-60,op:'profile.posts',state:'succeeded'}],gaps_s:[]},[],{});
  assert.equal(r.candidates[0].id,id,code);assert.equal(r.candidates[0].review,null);assert.equal(r.confidence,'high',code);
 }
});

test('a verification with nothing unusual before it is "unknown", never a guessed cause',()=>{
 const r=incidentFacts({code:'VERIFICATION_REQUIRED',op:'post.detail'},{items:[{t:-30,op:'post.detail',state:'failed'}],gaps_s:[]},swipes(2),{searchGapMin:4});
 assert.deepEqual(r.candidates,[]);assert.equal(r.confidence,'low');
 assert.deepEqual(fallback(r),{screen:'',cause:'unknown',why:'no rule in the evidence explains it',by:'code'});
 const p=prompt({code:'VERIFICATION_REQUIRED'},r,[{reviewed_cause:'unknown'}]);
 assert.match(p.system,/\["unknown"\]/);assert.match(p.user,/past_reviewed_cases/);
});

test('only JSON naming a listed candidate is accepted from the model',()=>{
 const r=incidentFacts(stalled,stalledSeq,[],{searchGapMin:4});
 assert.equal(parseAnswer('rapid swipes caused it',r),null);
 assert.equal(parseAnswer('{"cause":"rapid_swipes","why":"x"}',r),null);
 assert.deepEqual(parseAnswer('```json\n{"screen":"result list","cause":"stalled_pages","why":"2 stalled pages"}\n```',r),{screen:'result list',cause:'stalled_pages',why:'2 stalled pages'});
 assert.equal(parseAnswer('{"cause":"unknown","why":"nothing fits"}',r).cause,'unknown');
});
