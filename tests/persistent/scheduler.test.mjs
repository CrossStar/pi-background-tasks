import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createScheduler} from '../../src/persistent/scheduler.mjs';

test('durable claims never replay ambiguous starts and enforce ownership', async () => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'bg-scheduler-'));
    const tasks=new Map(); let launches=0;
    const options={root, privateDir:p=>fs.mkdirSync(p,{recursive:true}), atomic:(p,v)=>fs.writeFileSync(p,JSON.stringify(v)), load:id=>tasks.get(id), start:async()=>{launches++;throw Error('lost response');}};
    try {
        let scheduler=createScheduler(options);
        const s=await scheduler.call({action:'create',ownerSession:'a',cron:'* * * * *',launch:{cwd:root,name:'test',command:'true',shell:'/bin/sh',args:['-c','true'],env:{SECRET:'not persisted'}}});
        assert.equal(fs.readFileSync(path.join(root,'schedules',s.id,'definition.json'),'utf8').includes('SECRET'),false);
        await scheduler.call({action:'run_now',ownerSession:'a',scheduleId:s.id});
        scheduler=createScheduler(options);
        assert.deepEqual(await scheduler.call({action:'run_now',ownerSession:'a',scheduleId:s.id}),{skipped:'overlap'});
        assert.equal(launches,1);
        await assert.rejects(scheduler.call({action:'get',ownerSession:'b',scheduleId:s.id}),/ownership/);
        assert.deepEqual(await scheduler.call({action:'list',ownerSession:'b'}),{records:[],diagnostics:[]});
        await scheduler.tick();
        const reconciled = await scheduler.call({action:'get',ownerSession:'a',scheduleId:s.id});
        assert.equal(reconciled.runs[0].status,'abandoned');
        await scheduler.call({action:'run_now',ownerSession:'a',scheduleId:s.id});
        assert.equal(launches,2);
    } finally {fs.rmSync(root,{recursive:true,force:true});}
});
