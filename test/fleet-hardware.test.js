'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const root=path.join(__dirname,'..'),read=file=>fs.readFileSync(path.join(root,file),'utf8');
const script=path.join(root,'deploy/phone/battery/95-charge-limit.sh');
const decide=(level,temp,now,dark='')=>spawnSync('sh',[script,'--decide',String(level),String(temp),now,dark],{encoding:'utf8'}).stdout.trim();
test('the battery guard keeps 50-70%, pauses on heat and holds between limits',()=>{
 for(const [level,temp,now,want] of [
  [70,300,'charging','paused full'],[69,300,'charging','charging hold'],[51,300,'paused','paused hold'],[50,300,'paused','charging low'],
  [60,380,'charging','paused heat'],[40,370,'paused','paused cooling'],[40,360,'paused','charging low'],[40,370,'charging','charging low'],
  [10,390,'charging','charging low_reserve'],[10,390,'paused','paused heat'],[10,420,'charging','paused hard_heat'],
  ['',300,'charging','paused unreadable'],[60,'x','charging','paused unreadable'],[40,-50,'paused','charging low'],
 ])assert.equal(decide(level,temp,now),want,`${level}% ${temp} ${now}`);
});
test('the battery guard darkens a phone whose screen would go off for real heat only',()=>{
 for(const [level,temp,now,want] of [
  [100,300,'charging','charging dark'],[100,300,'paused','charging dark'],[60,390,'charging','charging dark'],
  [60,420,'charging','paused hard_heat'],[60,390,'paused','paused heat'],[60,370,'paused','paused cooling'],[60,360,'paused','charging dark'],
 ])assert.equal(decide(level,temp,now,'dark'),want,`${level}% ${temp} ${now}`);
});
test('the battery guard writes the switch with the right polarity and reports a phone it cannot limit',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'charge-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const put=(name,value)=>fs.writeFileSync(path.join(dir,name),value+'\n'),get=name=>fs.readFileSync(path.join(dir,name),'utf8').trim(),log=path.join(dir,'log');
 fs.mkdirSync(path.join(dir,'bin'));fs.writeFileSync(path.join(dir,'bin/settings'),'#!/bin/sh\necho "$SCREEN_OFF"\n',{mode:0o755});
 const once=(screen='2147483647')=>spawnSync('sh',[script,'--once'],{env:{...process.env,PATH:path.join(dir,'bin')+':'+process.env.PATH,SCREEN_OFF:screen,CHARGE_PSY_DIR:dir,CHARGE_LOG:log}}).status;
 put('capacity',80);put('temp',300);
 assert.equal(once(),1);assert.match(fs.readFileSync(log,'utf8'),/no writable charge switch/);
 put('charging_enabled',1);assert.equal(once(),0);assert.equal(get('charging_enabled'),'0');
 put('input_suspend',0);assert.equal(once(),0);assert.equal(get('input_suspend'),'1');
 assert.equal(once('1800000'),0);assert.equal(get('input_suspend'),'0','30 minutes and then dark');
 assert.equal(once(),0);assert.equal(get('input_suspend'),'1');
 put('capacity',45);assert.equal(once(),0);assert.equal(get('input_suspend'),'0');
 fs.rmSync(path.join(dir,'temp'));assert.equal(once(),1);assert.equal(get('input_suspend'),'0');
});
test('adb runs in its own unit, which the crawler wants and follows but does not require',()=>{
 const adb=read('deploy/systemd/adb-server.service'),crawler=read('deploy/systemd/ultimate-crawler.service');
 for(const line of ['Type=simple','ExecStart=/usr/bin/adb -L tcp:5037 nodaemon server','Restart=always','RestartSec=2s','KillMode=process','StartLimitIntervalSec=0'])assert.ok(adb.split('\n').includes(line),line);
 assert.match(crawler,/^After=.*\badb-server\.service\b/m);assert.match(crawler,/^Wants=adb-server\.service$/m);
 assert.doesNotMatch(crawler,/^(?:Requires|BindsTo|PartOf)=.*adb-server/m);
});
test('the watcher may use 128 MB before it is slowed down, and its heap stays well below that',()=>{
 const unit=read('deploy/systemd/crawler-watcher.service'),mb=name=>Number(new RegExp(`^${name}=(\\d+)M$`,'m').exec(unit)[1]);
 assert.deepEqual([mb('MemoryHigh'),mb('MemoryMax')],[128,192]);
 assert.ok(Number(/--max-old-space-size=(\d+)/.exec(unit)[1])<=mb('MemoryHigh')/2);
});
test('udev keeps hubs and every phone vendor awake',()=>{
 const rules=read('deploy/udev/99-android-fleet-usb.rules');
 for(const match of ['ATTR{bDeviceClass}=="09"',...['18d1','22d9','2717','04e8'].map(v=>`ATTR{idVendor}=="${v}"`)])assert.ok(rules.includes(match+', ATTR{power/control}="on"'),match);
});
