import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {guardServiceRoot} from '../helpers/service-cleanup.mjs';

test('bridge schedule launches daemon task with scoped ordinary logs', {timeout:20000}, async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'bg-schedule-daemon-')); guardServiceRoot(t,root);
 const call=(method,params)=>{const child=spawnSync(process.execPath,['src/persistent/remote-bridge.mjs'],{input:JSON.stringify({method,params}),encoding:'utf8',env:{...process.env,PI_BG_SERVICE_DIR:root},timeout:10000});assert.equal(child.status,0,child.stderr);const value=JSON.parse(child.stdout);if(!value.ok)throw Error(value.error.message);return value.result;};
 const s=call('schedule',{action:'create',ownerSession:'owner',cwd:root,name:'fixture',command:'printf schedule-output',cron:'0 0 * * *'});
 const run=call('schedule',{action:'run_now',scheduleId:s.id,ownerSession:'owner'});
 let task;
 for(let i=0;i<30;i++){task=call('get',{id:run.id,ownerSession:'owner'});if(task.status!=='running')break;await new Promise(resolve=>setTimeout(resolve,50));}
 assert.equal(task.status,'completed');assert.equal(task.scheduleId,s.id);assert.equal(task.notificationPolicy,'failure');
 const logs=call('logs',{id:run.id,ownerSession:'owner'});assert.equal(Buffer.from(logs.data,'base64').toString(),'schedule-output');
 assert.throws(()=>call('logs',{id:run.id,ownerSession:'stranger'}),/ownership/);
 const timed=call('schedule',{action:'create',ownerSession:'owner',cron:'0 0 * * *',launch:{cwd:root,name:'timeout',command:'sleep 10',timeoutSeconds:0.1,maxOutputBytes:4096}});
 const timedRun=call('schedule',{action:'run_now',scheduleId:timed.id,ownerSession:'owner'});
 for(let i=0;i<50;i++){task=call('get',{id:timedRun.id,ownerSession:'owner'});if(task.status!=='running')break;await new Promise(resolve=>setTimeout(resolve,50));}
 const stored=JSON.parse(fs.readFileSync(path.join(root,'tasks',timedRun.id,'record.json'),'utf8'));
 assert.equal(task.status,'failed');
 assert.equal(stored.status,'failed');
 assert.match(stored.diagnostic,/timed out|timeout/i);
 assert.equal(task.diagnostic,stored.diagnostic);
 assert.ok(task.finishedAt-task.startedAt<5000,'timeout must stop the ten-second command early');
});
