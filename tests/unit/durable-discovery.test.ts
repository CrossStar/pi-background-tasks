import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BackgroundTaskRegistry } from '../../src/core/registry.ts';
import * as durable from '../../src/persistent/client.ts';
for (const action of ['detach', 'shutdown']) test(`discovery ignores deferred list after ${action}`, async () => {
 let notifications=0;
 const registry=new BackgroundTaskRegistry({sendCompletionNotification:()=>{notifications++;}});
 const client: ReturnType<typeof durable.createClient> = Reflect.get(registry,'durableClient');
 let release!: (value: Awaited<ReturnType<typeof client.list>>) => void;
 client.list=()=>new Promise(resolve=>{release=resolve;});
 const pending=registry.restoreDurableTasks({cwd:'/tmp',sessionId:'owner',modelRegistry:{getAll:()=>[]}});
 if(action==='detach') registry.detachHost(); else registry.setShuttingDown(true);
 release(Object.assign([{id:'late',ownerSession:'owner',cwd:'/tmp',name:'late',command:'true',status:'completed' as const,startedAt:1,finishedAt:2,outputFile:'/tmp/late',notifyOnCompletion:true}],{diagnostics:[]}));
 await pending;
 assert.deepEqual(registry.allTasks(),[]); assert.equal(notifications,0);
 registry.setShuttingDown(true); registry.detachHost();
});
