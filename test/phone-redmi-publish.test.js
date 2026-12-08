'use strict';
// The Redmi's English XHS build, publish / topic-read screens dumped live on
// 12-02 14:30 hpc (nothing was published; the photo was removed again).
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {nodesFromXml}=require('../android/android_adb');
const {XhsSocial,parsers:p}=require('../adapters/xhs-phone/social');
const {validateCommand}=require('../service/device_gateway');

const load=name=>nodesFromXml(fs.readFileSync(path.join(__dirname,'fixtures','xhs-phone-redmi','pub_'+name+'.xml'),'utf8'));
const lbl=n=>String(n.text||n['content-desc']||'').trim();

test('Redmi English build: home, album picker, selection and editor are recognised',()=>{
 assert.equal(p.isHome(load('home')),true,'Home tab with the "release" plus button');
 assert.equal(p.isPicker(load('picker_photos')),true,'Drafts / Photos / closure');
 assert.deepEqual(p.pickerTiles(load('picker_selected')).slice(0,1).map(t=>t.order),[1],'the first photo is selected as 1');
 assert.equal(p.isEditor(load('editor')),true,'Post notes + two text fields');
 const f=p.editorFields(load('editor'));
 assert.deepEqual([f.title.text,f.content.text],['Add a title','Add text']);
});

test('Redmi English build: topic suggestions read "5B views" style counts',()=>{
 const rows=p.topicRows(load('topic_suggest')).map(({box,...r})=>r);
 assert.deepEqual(rows.slice(0,2),[{tag:'food',views:5e9},{tag:'Food',views:24.9e6}]);
 assert.equal(p.topicViews('894.5K views'),894500);
 assert.equal(p.topicViews('63.1亿浏览'),6310000000,'the Chinese build still parses');
});

test('leaving the editor on the English build taps Discard, never Publish',async()=>{
 const screens=[load('exit4'),load('home')];let i=0;const taps=[];
 const adb={serial:'7e9c701e',clipboardPort:38617,
  ui:async()=>screens[Math.min(i,screens.length-1)],
  tap:async n=>{taps.push(lbl(n));i++;},
  shell:async(...a)=>{validateCommand(['shell',...a.map(String)],{clipboard_port:38617});if(a[0]==='input'&&a[1]==='keyevent'&&a[2]==='4')i++;return '';},
  command:async()=>'',wait:async()=>{}};
 const s=new XhsSocial(adb,{random:()=>.3,sleep:async()=>{},now:()=>Date.now()});
 await s.discard();
 assert.deepEqual(taps,['Discard']);
 assert.ok(!taps.includes('Publish'));
});

// 12-02 22:34: warm-up left the Redmi on a playing video; uiautomator printed
// an idle-state error and kept the old Home dump, which was read as Home, and
// the publish button was tapped on the video.
test('a failed uiautomator dump is never read: the old screen in the file is not returned',async()=>{
 const {AndroidAdb}=require('../android/android_adb');
 const homeXml=fs.readFileSync(path.join(__dirname,'fixtures','xhs-phone-redmi','pub_home.xml'),'utf8');
 const run=outcomes=>{let dumps=0;const adb=new AndroidAdb('7e9c701e',{execute:async(bin,args)=>{
  if(args.includes("'dump'"))return {stdout:outcomes[Math.min(dumps++,outcomes.length-1)]};
  if(args.includes("'cat'"))return {stdout:homeXml};
  return {stdout:''};}});adb.wait=async()=>{};return adb;};
 const stuck=run(['ERROR: could not get idle state.']);
 await assert.rejects(stuck.ui(),e=>e.code==='UI_DUMP_UNAVAILABLE'&&e.scope==='item');
 const recovered=run(['ERROR: could not get idle state.','UI hierchary dumped to: /sdcard/handygadgets-ui.xml']);
 assert.equal(p.isHome(await recovered.ui()),true,'a later good dump is used');
});

test('returning Home from an undumpable video presses Back once, then reads Home',async()=>{
 const keys=[];let video=true;
 const adb={serial:'7e9c701e',clipboardPort:38617,
  ui:async()=>{if(video)throw Object.assign(Error('video'),{code:'UI_DUMP_UNAVAILABLE',scope:'item',pause:true});return load('home');},
  tap:async()=>{},
  shell:async(...a)=>{validateCommand(['shell',...a.map(String)],{clipboard_port:38617});if(a[0]==='input'&&a[1]==='keyevent'){keys.push(a[2]);video=false;}return '';},
  command:async()=>'',wait:async()=>{}};
 const s=new XhsSocial(adb,{random:()=>.3,sleep:async()=>{},now:()=>Date.now()});
 const nodes=await s.returnHome();
 assert.equal(p.isHome(nodes),true);
 assert.deepEqual(keys,['4']);
});

test('a content mismatch says where the field differs, emoji joiners and newlines as code points',()=>{
 const want='发了个表情包。\u{1f62e}‍\u{1f4a8}\n\n第二天';
 assert.equal(p.textDiff(want,'发了个表情包。\u{1f62e}\u{1f4a8}\n第二天'),
  'at 8/15 (field 13): want "个表情包。<1f62e><200d><1f4a8><a><a>第二天" got "个表情包。<1f62e><1f4a8><a>第二天"');
 assert.match(p.textDiff('abc','abX'),/^at 2\/3 \(field 3\): want "abc" got "abX"$/);
});

test('the note editor shows paragraph breaks as one newline: pasted text still matches (P73, 12-03)',()=>{
 const pasted='大家都怕先开口显得矫情。\n\n周三晚上开完最后一个会。\n\n第二天有人回了个“在”。';
 const shown='大家都怕先开口显得矫情。\n周三晚上开完最后一个会。\n第二天有人回了个“在”。';
 assert.ok(p.noteText(shown).startsWith(p.noteText(pasted)));
 assert.ok(!p.noteText('大家都怕先开口。\n周三').startsWith(p.noteText('大家都怕先开口显得矫情。\n\n周三')),'a real difference still fails');
});

// P75 (12-03 21:05): the tap went to [731,2179], inside the big button, with the
// keyboard over it. Both are on this dump, taken while a tag was being typed.
test('Redmi: while typing, the publish button is the one in the title bar',()=>{
 assert.equal(p.publishButton(load('topic_suggest')).bounds,'[797,127][1036,204]');
 assert.equal(p.publishButton(load('editor')).bounds,'[557,2112][1036,2222]','without the keyboard there is only the big one');
});

// P112 (12-08 22:04): the note went up, the App said "Posted. Complete your
// profile.", and our own page showed it as the English card below. It was
// recorded as PUBLISH_UNCONFIRMED. pub_me_posted.json is that page.
const TITLE='老朋友的群，安静得像下班后的工位';
const mePage=()=>JSON.parse(fs.readFileSync(path.join(__dirname,'fixtures','xhs-phone-redmi','pub_me_posted.json'),'utf8'));
function afterPublish({posted=true,listed=true}={}){
 const at=(text,y)=>({text,'content-desc':'',class:'android.widget.TextView',clickable:'false',bounds:`[60,${y}][1020,${y+80}]`,center:[540,y+40],width:960,height:80});
 const screens={posted:[posted?'Posted. Complete your profile.':'Something else','Add a name to get more views on your notes','0/24','Save'].map((x,i)=>at(x,400+i*120)),
  home:load('home'),me:mePage().filter(n=>listed||!lbl(n).startsWith('Note, '))};
 let on='posted';const taps=[],keys=[],misses=[];
 const adb={serial:'7e9c701e',clipboardPort:38617,ui:async()=>screens[on],
  tap:async n=>{taps.push(lbl(n));if(lbl(n)==='Me')on='me';},
  shell:async(...a)=>{validateCommand(['shell',...a.map(String)],{clipboard_port:38617});if(a[0]==='input'&&a[1]==='keyevent'){keys.push(a[2]);if(on==='posted')on='home';}return '';},
  command:async()=>'',wait:async()=>{},logIncident:e=>misses.push(e.code)};
 return {s:new XhsSocial(adb,{random:()=>.3,sleep:async()=>{},now:()=>Date.now()}),taps,keys,misses};
}
test('Redmi: a published note is found on our own page by its English card (P112)',async()=>{
 const f=afterPublish({posted:false});
 assert.equal(await f.s.confirmPublished(TITLE),'published');
 assert.deepEqual([f.taps,f.keys],[['Me'],['4']],'one look, one Back');
 const other=afterPublish({posted:false});
 assert.equal(await other.s.confirmPublished('另一篇笔记'),'unknown','another note on the page proves nothing');
 const none=afterPublish({posted:false,listed:false});
 assert.equal(await none.s.confirmPublished(TITLE),'unknown');
});
test('Redmi: "Posted. Complete your profile." is the App saying it is up (P112)',async()=>{
 const f=afterPublish({listed:false});
 assert.equal(await f.s.confirmPublished(TITLE),'published','even when our page does not list it yet');
 assert.deepEqual([f.taps,f.keys,f.misses],[['Me'],['4'],[]],'nothing on that screen is tapped, and it is no unknown screen');
});
test('card titles: the English cards of the Redmi and the Chinese ones',()=>{
 const {discoveryTitle}=require('../adapters/xhs-phone/navigation'),t=x=>discoveryTitle({'content-desc':x});
 assert.equal(t('Note, 老朋友的群，安静得像下班后的工位, from 小红薯6AFF255D, 0 likes, 0 views'),TITLE);
 assert.equal(t('Video, 茶饮圈卷到飞起 乐乐茶到底在干嘛？！, from 小鬼饿了, 612 likes'),'茶饮圈卷到飞起 乐乐茶到底在干嘛？！');
 assert.equal(t('Note, A day, from dusk to dawn, from someone, 1 like, 1.2K views'),'A day, from dusk to dawn');
 assert.equal(t('笔记,周末的甜品小记,来自小红薯6AFF255D,0赞，'),'周末的甜品小记');
 assert.equal(t('Note, no author here'),'Note, no author here','anything else stays as it is');
});
