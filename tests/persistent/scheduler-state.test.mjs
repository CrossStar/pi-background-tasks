import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createScheduler} from '../../src/persistent/scheduler.mjs';

test('filesystem missing claims reconcile and broken schedules do not block peers', async () => {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'bg-missing-'));
 const scheduler=createScheduler({root,privateDir:p=>fs.mkdirSync(p,{recursive:true}),atomic:(p,v)=>fs.writeFileSync(p,JSON.stringify(v)),load:id=>JSON.parse(fs.readFileSync(path.join(root,'tasks',id,'record.json'),'utf8')),start:async()=>{throw Error('admission interrupted');}});
 try {
 const create=()=>scheduler.call({action:'create',ownerSession:'a',cron:'0 0 * * *',launch:{cwd:root,name:'x',command:'true',shell:'/bin/sh',args:['-c','true']}});
 const broken=await create(); const healthy=await create(); const protectedSchedule=await create();
 fs.writeFileSync(path.join(root,'schedules',broken.id,'history.json'),'broken');
 const run=await scheduler.call({action:'run_now',scheduleId:healthy.id,ownerSession:'a'});
 const protectedRun=await scheduler.call({action:'run_now',scheduleId:protectedSchedule.id,ownerSession:'a'});
 fs.mkdirSync(path.join(root,'tasks',protectedRun.id),{recursive:true});
 await scheduler.tick();
 const result=await scheduler.call({action:'get',scheduleId:healthy.id,ownerSession:'a'});
 assert.equal(result.runs[0].status,'abandoned'); assert.equal(result.runs[0].id,run.id);
 for(let i=0;i<21;i++) { await scheduler.call({action:'run_now',scheduleId:healthy.id,ownerSession:'a'}); await scheduler.tick(); }
 assert.equal((await scheduler.call({action:'get',scheduleId:healthy.id,ownerSession:'a'})).runs.length,20);
 assert.equal((await scheduler.call({action:'get',scheduleId:protectedSchedule.id,ownerSession:'a'})).runs[0].finishedAt,undefined);
 fs.writeFileSync(path.join(root,'schedules',broken.id,'history.json'),'[]');
 assert.ok((await scheduler.call({action:'list',ownerSession:'a'})).diagnostics.length);
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('serialized commands preserve pause and five failures auto-pause', async () => {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'bg-schedules-')); const tasks=new Map(); let release;
 const scheduler=createScheduler({root, privateDir:p=>fs.mkdirSync(p,{recursive:true}),atomic:(p,v)=>fs.writeFileSync(p,JSON.stringify(v)),load:id=>tasks.get(id),start:async p=>{assert.equal(p.notificationPolicy,'failure');assert.equal(p.triggerOnCompletion,false);if(release!==false) await new Promise(resolve=>{release=resolve;}); tasks.set(p.id,{status:'failed',finishedAt:Date.now()});}});
 try {
  const s=await scheduler.call({action:'create',ownerSession:'a',cron:'0 0 * * *',launch:{cwd:root,name:'x',command:'false',shell:'/bin/sh',args:['-c','false']}});
  const p={ownerSession:'a',scheduleId:s.id};
  const run=scheduler.call({...p,action:'run_now'});
  await new Promise(resolve=>setImmediate(resolve));
  const pause=scheduler.call({...p,action:'pause'}); release(); release=false;
  await Promise.all([run,pause]);
  assert.equal((await scheduler.call({...p,action:'get'})).paused,true);
  for(let i=0;i<4;i++){await scheduler.tick();await scheduler.call({...p,action:'run_now'});}
  await scheduler.tick();
  const value=await scheduler.call({...p,action:'get'});
  assert.equal(value.failureStreak,5);assert.equal(value.paused,true);
  assert.ok(value.events.some(e=>e.type==='pause'));
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});
