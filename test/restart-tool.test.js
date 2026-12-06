'use strict';
// tools/restart-when-idle.sh decides "idle" from the queue DB.
const test=require('node:test'),assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const tool=path.join(__dirname,'..','tools','restart-when-idle.sh');
const haveSqlite=spawnSync('sqlite3',['-version']).status===0;

function db(t,sql){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'restart-idle-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'queue.db');
 const r=spawnSync('sqlite3',[file,`CREATE TABLE leases(device_id TEXT PRIMARY KEY,token TEXT UNIQUE NOT NULL,owner TEXT NOT NULL,generation INTEGER NOT NULL,expires INTEGER NOT NULL,attempt_id TEXT);
  CREATE TABLE attempts(id TEXT PRIMARY KEY,unit_id TEXT,device_id TEXT,state TEXT,started INTEGER,finished INTEGER,error TEXT);${sql}`]);
 assert.equal(r.status,0,String(r.stderr));
 return file;
}
const check=file=>spawnSync('bash',[tool,'--idle-check'],{env:{...process.env,RESTART_DB:file},encoding:'utf8'});

test('browsing that fills idle time does not hold a restart back',{skip:!haveSqlite&&'no sqlite3'},t=>{
 const r=check(db(t,"INSERT INTO leases VALUES('android:c7dee0b3','t1','local:phone-warmup',1,0,NULL);INSERT INTO leases VALUES('web:xhs:default','t3','local:web-activity',1,0,NULL);"));
 assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/^idle leases=0 open=0/);
});

test('a work lease, a connection repair or an open attempt does',{skip:!haveSqlite&&'no sqlite3'},t=>{
 let r=check(db(t,"INSERT INTO leases VALUES('android:7e9c701e','t2','scheduler:attempt',1,0,'a1');"));
 assert.equal(r.status,2);assert.match(r.stdout,/^busy leases=1 open=0/);
 r=check(db(t,"INSERT INTO leases VALUES('android:7e9c701e','t4','local:connection-repair',1,0,NULL);"));
 assert.equal(r.status,2);
 r=check(db(t,"INSERT INTO attempts VALUES('a1','u1','web:xhs:default','running',1,NULL,NULL);"));
 assert.equal(r.status,2);assert.match(r.stdout,/^busy leases=0 open=1/);
 r=check(db(t,''));
 assert.equal(r.status,0);
});
