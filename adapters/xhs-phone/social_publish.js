'use strict';
// Part of XhsSocial: publish a note from pictures on this computer, and read topic suggestions in the same editor.
const path=require('node:path');
const {label,discoveryTitle}=require('./navigation');
const {fail,rect,inside,clickable,enclosing,textsIn,viewport,riskLabels,tabBar,isProfile,noteCards,ALBUM_ENTRY,PLUS_DESC,PHOTOS_TAB,CLOSE_DESC,NEXT,nextWith,PUBLISH_BUTTON,POSTED,TITLE_HINTS,CONTENT_HINTS,
 isPublishSheet,isPicker,isImageEdit,isEditor,TZ,normalizeText}=require('./social_screen');

// ---- publish ----------------------------------------------------------------
function pickerTiles(nodes){
 const {width}=viewport(nodes);
 const tiles=nodes.filter(n=>clickable(n)&&/ImageView$/.test(n.class||'')&&rect(n)[2]-rect(n)[0]>=width*.25&&Math.abs((rect(n)[2]-rect(n)[0])-(rect(n)[3]-rect(n)[1]))<=8)
  .sort((a,b)=>rect(a)[1]-rect(b)[1]||rect(a)[0]-rect(b)[0]);
 return tiles.map(tile=>{const t=rect(tile);
  const circle=nodes.find(n=>clickable(n)&&n!==tile&&/FrameLayout$/.test(n.class||'')&&n.center[0]>(t[0]+t[2])/2&&n.center[1]<(t[1]+t[3])/2&&n.center[0]<t[2]&&n.center[1]>t[1]);
  const mark=circle&&nodes.find(n=>n.selected==='true'&&/^\d+$/.test(label(n))&&inside(rect(n),rect(circle)));
  return {tile,circle,order:mark?+label(mark):null};});
}
// Topic suggestions under the editor while a #tag is typed: "上海美食" + "12.3亿浏览".
const topicViews=t=>{const m=String(t||'').replace(/\s/g,'').match(/^([\d.]+)(亿|万|w|W|k|K|M|B)?次?(?:浏览|views?)$/i);if(!m)return null;return Math.round(Number(m[1])*({亿:1e8,万:1e4,w:1e4,W:1e4,k:1e3,K:1e3,M:1e6,B:1e9}[m[2]]||1));};
// Rows are plain TextViews (real dump, 12-01): the name on the left, the
// count on the right, the name's box spanning the count's line.
function topicRows(nodes){
 const out=[];
 for(const v of nodes.filter(n=>topicViews(label(n))!==null)){
  const rv=rect(v),cy=(rv[1]+rv[3])/2;
  const name=nodes.find(n=>/TextView$/.test(n.class||'')&&n!==v&&label(n)&&topicViews(label(n))===null&&rect(n)&&rect(n)[2]<=rv[0]&&rect(n)[1]<=cy&&rect(n)[3]>=cy);
  if(name)out.push({tag:label(name).replace(/^#/,'').trim(),views:topicViews(label(v)),box:[rect(name)[0],rect(name)[1],rv[2],rect(name)[3]]});
 }
 return out;
}
// While a text field has the keyboard, the editor shows a second, small 发笔记 in
// its title bar, and the big one at the bottom lies under the keyboard: P75
// (12-03) tapped the big one, typed a key instead and published nothing. The
// topmost one is never covered.
const publishButton=nodes=>nodes.filter(n=>PUBLISH_BUTTON.test(label(n))&&clickable(n)&&rect(n)).sort((a,b)=>rect(a)[1]-rect(b)[1])[0]||null;
const editorFields=nodes=>{const edits=nodes.filter(n=>/EditText$/.test(n.class||'')).sort((a,b)=>rect(a)[1]-rect(b)[1]);return {title:edits[0]||null,content:edits[1]||null};};
const editorText=(node,hint)=>{const v=String(node?.text||'');return (Array.isArray(hint)?hint:[hint]).includes(v)?'':v;};
// The note editor keeps no blank lines: a pasted "\n\n" between paragraphs
// shows as one "\n" (Redmi dry run 12-03 16:27 hpc: P73's 261 characters
// showed as 258, one per paragraph break). Post text is compared that way.
const noteText=s=>normalizeText(s).replace(/\n{2,}/g,'\n');
// Where pasted text first differs from what the field shows, for the result
// detail (12-03: P73 failed PUBLISH_CONTENT_MISMATCH with no clue). Control,
// joiner/space, variation-selector and non-BMP characters are written as hex
// code points so newlines and emoji sequences can be compared.
const textDiff=(want,got)=>{
 const a=[...want],b=[...got];let i=0;while(i<a.length&&a[i]===b[i])i++;
 const show=c=>c.slice(Math.max(0,i-6),i+10).map(ch=>{const n=ch.codePointAt(0);return n<0x20||(n>=0x2000&&n<=0x206f)||(n>=0xfe00&&n<=0xfe0f)||n>0xffff?'<'+n.toString(16)+'>':ch;}).join('');
 return `at ${i}/${a.length} (field ${b.length}): want "${show(a)}" got "${show(b)}"`;
};

const withPublish=Base=>class SocialPublish extends Base {
 // ---- publish ------------------------------------------------------------------
 // Images go into the camera folder with descending mtimes, so the album shows
 // them newest-first in the requested order (verified against MediaStore).
 async pushImages(images){
  const stamp=new Date(this.now()+TZ).toISOString().replace(/[-:T]/g,'').slice(0,14);
  const base=Math.floor(this.now()/1000);
  const remote=images.map((file,i)=>`/sdcard/DCIM/Camera/IMG_${stamp.slice(0,8)}_${stamp.slice(8)}_${i+1}${path.extname(file).toLowerCase()}`);
  let offset=0;const offsets=images.map(()=>offset+=2+Math.floor(this.random()*20));
  // Last image first, a second apart: MIUI (Redmi) leaves date_modified empty
  // and orders by date_added, so the first image must be added last; phones
  // that keep date_modified get the descending mtimes as before.
  for(let i=images.length-1;i>=0;i--){
   if(i<images.length-1)await this.pause(1100,1800);
   this.guard();await this.adb.command(['push',images[i],remote[i]]);
   await this.adb.shell('touch','-m','-d','@'+(base-offsets[i]),remote[i]);
   await this.adb.shell('am','broadcast','-a','android.intent.action.MEDIA_SCANNER_SCAN_FILE','-d','file://'+remote[i]);
  }
  for(let attempt=0;attempt<5;attempt++){
   await this.pause(700,1500);
   const rows=String(await this.adb.shell('content','query','--uri','content://media/external/images/media','--projection','_data:date_modified:date_added'))
    .split('\n').map(line=>({file:(line.match(/_data=(.*?), date_modified=/)||[])[1],
     at:+((line.match(/date_modified=(\d+)/)||[])[1]||(line.match(/date_added=(\d+)/)||[])[1]||0)})).filter(r=>r.file);
   const newest=rows.sort((a,b)=>b.at-a.at).slice(0,remote.length).map(r=>r.file.replace(/^\/storage\/emulated\/0\//,'/sdcard/'));
   if(newest.join('\n')===remote.join('\n'))return remote;
  }
  await this.removeImages(remote).catch(()=>{});
  fail('PUBLISH_MEDIA_ORDER_UNCONFIRMED');
 }
 async removeImages(remote){
  for(const target of remote){
   await this.adb.shell('rm','-f',target);
   await this.adb.shell('am','broadcast','-a','android.intent.action.MEDIA_SCANNER_SCAN_FILE','-d','file://'+target);
  }
 }
 async pickImages(count){
  let nodes=await this.returnHome();
  await this.pause(800,2500);
  const plus=nodes.find(n=>PLUS_DESC.test(n['content-desc']||'')&&clickable(n));
  if(!plus)fail('PUBLISH_ENTRY_UNAVAILABLE');
  await this.tap(plus,900,1800);
  nodes=await this.waitFor(isPublishSheet,'PUBLISH_SHEET_UNCONFIRMED');
  await this.tap(nodes.find(n=>ALBUM_ENTRY.test(label(n))),1000,2200);
  nodes=await this.waitFor(isPicker,'ALBUM_UNCONFIRMED',{tries:6});
  const photos=nodes.find(n=>PHOTOS_TAB.test(label(n))&&rect(n)[1]<600);
  if(photos&&photos.selected!=='true'){await this.tap(enclosing(nodes,photos)||photos,800,1600);nodes=await this.waitFor(n=>isPicker(n)&&n.some(x=>PHOTOS_TAB.test(label(x))&&x.selected==='true'),'ALBUM_UNCONFIRMED');}
  let tiles=pickerTiles(nodes);
  if(tiles.some(t=>t.order!==null))fail('ALBUM_ALREADY_SELECTED');
  if(tiles.length<count||tiles.slice(0,count).some(t=>!t.circle))fail('ALBUM_TILES_UNAVAILABLE');
  await this.pause(1000,3000);
  for(let i=0;i<count;i++){
   await this.tap(tiles[i].circle,600,1500);
   nodes=await this.ui();tiles=pickerTiles(nodes);
   if(tiles[i]?.order!==i+1)fail('ALBUM_SELECTION_UNCONFIRMED');
  }
  const next=nodes.find(n=>clickable(n)&&nextWith(count).test(label(n)));
  if(!next)fail('ALBUM_SELECTION_UNCONFIRMED');
  this.trace.push('album_selected');
  await this.tap(next,1500,3000);
  nodes=await this.waitFor(isImageEdit,'IMAGE_EDIT_UNCONFIRMED',{tries:8,min:800,max:1800});
  await this.pause(1500,5000);
  await this.tap(nodes.find(n=>NEXT.test(label(n))&&clickable(n)),1500,3000);
  return this.waitFor(isEditor,'EDITOR_UNCONFIRMED',{tries:8,min:800,max:1800});
 }
 async fillEditor({title,content,tags=[]}){
  let nodes=await this.paste(title,n=>editorFields(n).title);
  if(editorText(editorFields(nodes).title,TITLE_HINTS)!==title)fail('PUBLISH_TITLE_MISMATCH');
  this.trace.push('title');
  await this.pause(1500,5000);
  nodes=await this.paste(content,n=>editorFields(n).content);
  const want=noteText(content),got=noteText(editorText(editorFields(nodes).content,CONTENT_HINTS));
  if(!got.startsWith(want))fail('PUBLISH_CONTENT_MISMATCH','item',textDiff(want,got));
  for(const [i,tag] of tags.entries()){
   await this.pause(1200,3500);
   // Tags go on a new line below the text; a picked topic ends with a space.
   nodes=await this.paste((i===0?(this.random()<.6?'\n':'\n\n'):'')+'#'+tag,n=>editorFields(n).content,{toEnd:true});
   await this.pause(600,1500);nodes=await this.ui();
   // Pick the exact topic suggestion when XHS offers it; otherwise a space
   // ends the tag as plain text.
   const exact=nodes.filter(n=>label(n)===tag&&/TextView$/.test(n.class||'')).map(n=>enclosing(nodes,n)).filter(r=>r&&textsIn(nodes,rect(r)).some(t=>topicViews(label(t))!==null));
   if(exact.length)await this.tap(exact[0],600,1400);
   else{
    // A space only into the focused text field, never onto a focused button.
    await this.keysInto(n=>editorFields(n).content,[62],'PUBLISH_FOCUS_LOST');
   }
  }
  nodes=await this.ui();
  const text=editorText(editorFields(nodes).content,CONTENT_HINTS);
  if(tags.some(t=>!text.includes('#'+t)))fail('PUBLISH_TAGS_MISMATCH');
  if(editorText(editorFields(nodes).title,TITLE_HINTS)!==title)fail('PUBLISH_TITLE_MISMATCH');
  return nodes;
 }
 // Leave the editor without publishing (dry run or failure): never saves.
 async discard(){
  for(let i=0;i<8;i++){
   const nodes=await this.ui();
   if(tabBar(nodes))return;
   const exit=nodes.find(n=>/^(?:退出|不保存|放弃|丢弃|Discard)$/.test(label(n))&&clickable(n));
   if(exit&&nodes.some(n=>/确定退出|保存|放弃|want to quit|Discard/i.test(label(n))))await this.tap(exit);
   else if(isPicker(nodes))await this.tap(nodes.find(n=>CLOSE_DESC.test(n['content-desc']||'')&&clickable(n)));
   else await this.back();
  }
  await this.returnHome();
 }
 // Is the note on our own 我 tab? null when that page could not be read.
 async noteOnMe(title,nodes){
  const me=nodes.find(n=>/^(?:我|Me)$/.test(n['content-desc']||'')&&clickable(n));
  if(me)await this.tap(me,1200,2500);
  const hasTitle=ns=>ns.some(n=>{const t=discoveryTitle(n);return label(n)!==t&&(t===title||(t.includes('…')&&title.startsWith(t.split('…')[0])&&t.split('…')[0].length>=4));});
  const mine=await this.ui();
  if(hasTitle(mine))return true;
  // Profile header widgets (e.g. 浏览记录/钱包 on Chinese OPPO builds) can push the note grid below the first viewport.
  if(isProfile(mine)&&!noteCards(mine).length){
   await this.scroll(mine,1);
   const scrolled=await this.ui();
   if(hasTitle(scrolled))return true;
   return isProfile(scrolled)||noteCards(scrolled).length>0?false:null;
  }
  return isProfile(mine)?false:null;
 }
 // What the screen showed, kept for the next diagnosis (P75 left none).
 publishMiss(code,nodes){this.adb.logIncident?.({kind:'activity_ui_miss',code,labels:(nodes||[]).map(label).filter(Boolean).slice(0,30)});}
 // After the one tap on 发笔记: 'published' (the note is on the 我 tab, or the App
 // said "Posted."), 'editor' (the last look still showed the editor) or
 // 'unknown'. Never taps again.
 async confirmPublished(title,preTapLabels){
  let nodes,posted=false;
  for(let attempt=0;attempt<8;attempt++){
   await this.pause(2500,6000);
   nodes=await this.ui();this.actionRisk(nodes,preTapLabels);
   if(isEditor(nodes))continue;
   if(!tabBar(nodes)){
    if(nodes.some(n=>POSTED.test(label(n)))){posted=true;this.trace.push('app_said_posted');}
    else this.publishMiss('PUBLISH_SCREEN_UNKNOWN',nodes);
    await this.back();continue;
   }
   if(await this.noteOnMe(title,nodes)||posted)return 'published';
  }
  if(posted)return 'published';
  const editor=isEditor(nodes);
  this.publishMiss(editor?'PUBLISH_NOT_SENT':'PUBLISH_UNCONFIRMED',nodes);
  return editor?'editor':'unknown';
 }
 async publish({title,content,tags=[],images,dry_run=false}){
  if(!this.textInput)fail('PHONE_TEXT_INPUT_UNSUPPORTED');
  const remote=await this.pushImages(images);
  this.trace.push('images_pushed');
  let published=false;
  try{
   await this.pickImages(images.length);
   await this.pause(2000,6000);
   await this.fillEditor({title,content,tags});
   await this.pause(2500,8000);
   // Read again right before the tap: when the keyboard closes, 存草稿 takes the
   // place of the small 发笔记. A dry run goes exactly this far.
   const nodes=await this.ui(),button=publishButton(nodes);
   if(!isEditor(nodes)||!button)fail('PUBLISH_CONTROL_UNAVAILABLE');
   if(editorText(editorFields(nodes).title,TITLE_HINTS)!==title)fail('PUBLISH_TITLE_MISMATCH');
   if(dry_run){this.trace.push('dry_run_ready');return {state:'ready'};}
   const preTapLabels=riskLabels(nodes);
   await this.tap(button,2000,4000);
   published=true;this.trace.push('publish_tap');
   const seen=await this.confirmPublished(title,preTapLabels);
   if(seen==='published')return {state:'published'};
   if(seen==='editor'){
    // The editor never closed, so the tap did nothing. Leave it without saving
    // (the next activity ran on top of P75's editor) and look at our own notes.
    await this.discard();
    const mine=await this.noteOnMe(title,await this.ui());
    if(mine)return {state:'published'};
    if(mine===false){published=false;fail('PUBLISH_NOT_SENT','item','the editor stayed open after the publish tap; nothing was published and the editor was closed');}
   }
   fail('PUBLISH_UNCONFIRMED','item','the note may have been published; do not retry blindly');
  }finally{
   if(!published){await this.discard().catch(()=>{});await this.removeImages(remote).catch(()=>{});}
  }
 }
 // Read topic suggestions and their view counts in the note editor, then
 // leave without saving: nothing is ever published from here.
 async topics({seeds,image}){
  if(!this.textInput)fail('PHONE_TEXT_INPUT_UNSUPPORTED');
  const remote=await this.pushImages([image]);
  const found=new Map(),content=n=>editorFields(n).content;
  try{
   await this.pickImages(1);
   await this.pause(2000,6000);
   for(const [i,seed] of seeds.entries()){
    await this.pause(1500,4500);
    const text='#'+seed;
    await this.paste(text,content,{toEnd:i>0});
    await this.pause(900,2000);
    let nodes=await this.ui(),seen=0;
    // The list shows ~4 rows; scroll it (inside the list only) up to twice.
    for(let page=0;page<3;page++){
     const rows=topicRows(nodes);let fresh=0;
     for(const {box,...r} of rows)if(!found.has(r.tag)){found.set(r.tag,{...r,seed});fresh++;}
     seen+=rows.length;
     if(page===2||rows.length<3||!fresh)break;
     const top=Math.min(...rows.map(x=>x.box[1])),bottom=Math.max(...rows.map(x=>x.box[3])),x=Math.round(rows[0].box[0]+this.between(60,260));
     this.guard();await this.adb.shell('input','swipe',...[x,bottom-this.between(30,60),x+this.between(-20,20),top+this.between(20,50)].map(Math.round),String(Math.round(this.between(300,600))));
     await this.pause(700,1500);nodes=await this.ui();
    }
    this.trace.push('topics:'+seen);
    await this.pause(800,2500);
    // Delete only what was typed, one character at a time, inside the field.
    await this.keysInto(content,Array([...text].length).fill(67),'TOPICS_FOCUS_LOST');
   }
  }finally{await this.discard().catch(()=>{});await this.removeImages(remote).catch(()=>{});}
  return {tags:[...found.values()]};
 }
};

module.exports={withPublish,pickerTiles,topicViews,topicRows,publishButton,editorFields,noteText,textDiff};
