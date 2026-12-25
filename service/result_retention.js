'use strict';
// Results that were over two weeks ago keep what they say and give up what they hold twice. A phone's read carries each
// response of the App, the views made of it (raw, native_list_observations) and references to the archived originals
// (result_evidence.js). A row loses the first two when, and only when, every response in it was found in the archive with
// the same content; then the reference says where it is: GET /v1/raw-evidence/<observation_id>. A response that is
// nowhere else keeps its whole row. The row itself, its times, its evidence and its references always stay.
// CRAWLER_RESULT_RETENTION_DAYS: 14 unless set, 0 for never. What a first run would do, without doing it:
//   node service/result_retention.js [queue.db]
const {canonical}=require('./contract');
const MIN=60000,HOUR=60*MIN,DAY=24*HOUR;
const VIEWS=['raw','native_list_observations'];
const isRef=ref=>ref?.schema==='raw_ref.v1';
// Rows that are over and big, oldest first. The size is read from the row's header, not from the text.
const OLD=`SELECT r.seq,r.payload FROM results r JOIN requests q ON q.id=r.request_id WHERE r.seq>? AND octet_length(r.payload)>=?
  AND q.state IN ('succeeded','partial','failed','cancelled') AND q.updated<? ORDER BY r.seq LIMIT ?`;

// The row without what is archived: { value }, or { kept: why it stays as it is }.
function thin(payload,archive,now){
  const value=JSON.parse(payload),data=value?.data;
  if(!data||typeof data!=='object'||Array.isArray(data)||data.pruned||!Array.isArray(data.native_responses)||!data.native_responses.length)return {kept:'nothing_twice'};
  const known=[data.response_ref,...(data.native_evidence||[]).map(e=>e?.raw_ref),...data.native_responses.map(r=>r?.response_ref)].filter(isRef);
  const archived=new Map();   // by content: SQLite has the same object with its keys sorted
  try{for(const ref of new Map(known.map(r=>[r.observation_id,r])).values())archived.set(canonical(archive.readJson({...ref,pointer:''})),{...ref,pointer:''});}
  catch(error){if(error.scope!=='item')throw error;return {kept:'not_archived'};}
  const refs=data.native_responses.map(r=>r?.response===undefined?isRef(r?.response_ref)&&r.response_ref:archived.get(canonical(r.response)));
  if(!refs.every(Boolean))return {kept:'not_archived'};
  const rest=Object.fromEntries(Object.entries(data).filter(([key])=>!VIEWS.includes(key))),asked=canonical(data.request??null);
  rest.native_responses=data.native_responses.map(({response:_,request,...page},i)=>({...page,...(canonical(request??null)===asked?{}:{request}),response_ref:refs[i]}));
  rest.pruned={at:new Date(now).toISOString(),bytes:Buffer.byteLength(payload),fields:[...VIEWS.filter(key=>Object.hasOwn(data,key)),'native_responses.response']};
  return {value:{...value,data:rest}};
}

class ResultRetention{
  constructor(store,{days=14,batch=25,minBytes=16384,firstMs=5*MIN,pauseMs=MIN,restMs=6*HOUR,log=line=>process.stdout.write(line+'\n'),onError=()=>{}}={}){
    Object.assign(this,{store,days,batch,minBytes,firstMs,pauseMs,restMs,log,onError});
    this.after=0;this.sweep={rows:0,freed:0,kept:0};this.timer=null;this.closing=false;this.busy=null;
  }
  // One small batch, a row for each turn of the event loop. Without the archive nothing is touched.
  async run(){
    const {store}=this,now=store.now(),before=now-this.days*DAY,out={rows:0,freed:0,kept:0,done:false};
    store.rawEvidence.open().close();
    const rows=store.db.prepare(OLD.replace('r.payload FROM','octet_length(r.payload) n FROM')).all(this.after,this.minBytes,before,this.batch);
    for(const {seq} of rows){
      if(this.closing)return out;
      const row=store.db.prepare('SELECT payload FROM results WHERE seq=?').get(seq),{value,kept}=thin(row.payload,store.rawEvidence,now);
      if(value){
        const text=canonical(value);
        // Only over the very text that was compared.
        if(store.db.prepare('UPDATE results SET payload=? WHERE seq=? AND payload=?').run(text,seq,row.payload).changes){out.rows++;out.freed+=Buffer.byteLength(row.payload)-Buffer.byteLength(text);}
      }else if(kept==='not_archived')out.kept++;
      this.after=seq;
      await new Promise(resolve=>setImmediate(resolve));
    }
    out.done=rows.length<this.batch;
    for(const key of ['rows','freed','kept'])this.sweep[key]+=out[key];
    if(out.rows)this.log(`[retention] ${out.rows} results older than ${this.days} days gave up ${(out.freed/1e6).toFixed(1)} MB that is archived`);
    if(out.done){
      const {rows:n,freed,kept}=this.sweep;
      if(n)store.event(null,'results.pruned',{rows:n,bytes:freed,kept_not_archived:kept,older_than_days:this.days});
      this.after=0;this.sweep={rows:0,freed:0,kept:0};
    }
    return out;
  }
  start(){
    if(!(this.days>0)||this.timer||this.closing)return this;
    const next=ms=>{if(this.closing)return;this.timer=setTimeout(()=>{
      this.busy=this.run().then(r=>next(r.done?this.restMs:this.pauseMs),error=>{this.after=0;this.onError(error);next(this.restMs);});
    },ms);this.timer.unref();};
    next(this.firstMs);return this;
  }
  async close(){this.closing=true;clearTimeout(this.timer);await this.busy;}
}
// A value that is no whole number of days turns it off: what is unclear deletes nothing.
const retentionDays=raw=>raw===undefined||raw===''?14:/^\d{1,4}$/.test(raw)?Number(raw):0;

// What a first run would do. Reads only.
function survey(db,archive,{days=14,minBytes=16384,now=Date.now()}={}){
  const out={older_than_days:days,rows_over:db.prepare("SELECT count(*) n FROM results r JOIN requests q ON q.id=r.request_id WHERE q.state IN ('succeeded','partial','failed','cancelled') AND q.updated<?").get(now-days*DAY).n,
    pruned_rows:0,mb_before:0,mb_after:0,kept_not_archived:0,mb_kept_not_archived:0,nothing_twice:0};
  for(let after=0;;){
    const rows=db.prepare(OLD).all(after,minBytes,now-days*DAY,50);
    for(const {seq,payload} of rows){
      after=seq;const n=Buffer.byteLength(payload)/1e6,{value,kept}=thin(payload,archive,now);
      if(value){out.pruned_rows++;out.mb_before+=n;out.mb_after+=Buffer.byteLength(canonical(value))/1e6;}
      else if(kept==='not_archived'){out.kept_not_archived++;out.mb_kept_not_archived+=n;}else out.nothing_twice++;
    }
    if(rows.length<50)break;
  }
  for(const key of Object.keys(out))if(key.startsWith('mb_'))out[key]=+out[key].toFixed(1);
  return {...out,mb_freed:+(out.mb_before-out.mb_after).toFixed(1)};
}
module.exports={ResultRetention,retentionDays,survey,thin};
if(require.main===module){
  const db=new (require('better-sqlite3'))(process.argv[2]||'runtime/queue.db',{readonly:true,fileMustExist:true});db.pragma('query_only=ON');
  const {RawEvidenceStore}=require('./raw_evidence');
  process.stdout.write(JSON.stringify(survey(db,new RawEvidenceStore(),{days:retentionDays(process.env.CRAWLER_RESULT_RETENTION_DAYS)||14}),null,1)+'\n');db.close();
}
