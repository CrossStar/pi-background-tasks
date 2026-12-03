import {guardServiceRoot} from '../helpers/service-cleanup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import net from 'node:net';
import {endpoint,rpc} from '../../src/persistent/shared.mjs';

test('supervisor uncaught exceptions persist a separate reason and stderr', {timeout:5000}, async t => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'bg-crash-'));
    guardServiceRoot(t,root);
    const dir=path.join(root,'tasks','crash'); fs.mkdirSync(dir,{recursive:true});
    const log=path.join(dir,'supervisor.log'); const fd=fs.openSync(log,'a',0o600);
    const child=spawn(process.execPath,[fileURLToPath(new URL('../../src/persistent/supervisor.mjs',import.meta.url)),'crash'],{env:{...process.env,PI_BG_SERVICE_DIR:root,PI_CODING_AGENT_DIR:root},stdio:['pipe',fd,fd]});
    fs.closeSync(fd); child.stdin.end('{invalid');
    const code=await new Promise(resolve=>child.once('exit',resolve));
    assert.equal(code,1);
    const exit=JSON.parse(fs.readFileSync(path.join(dir,'supervisor-exit.json'),'utf8'));
    assert.match(exit.reason,/SyntaxError/);
    assert.match(fs.readFileSync(log,'utf8'),/SyntaxError/);
});

test('terminal write failure persists its independent diagnostic', {timeout:5000}, async t => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'bg-write-fail-')); guardServiceRoot(t,root);
    const dir=path.join(root,'tasks','failure'); fs.mkdirSync(dir,{recursive:true});
    const target=path.join(dir,'record.json');
    fs.writeFileSync(target,JSON.stringify({recordVersion:2,id:'failure',cwd:root,name:'failure',command:'node',status:'running',startedAt:1,capability:'failure',outputFile:path.join(dir,'output.log')}));
    const child=spawn(process.execPath,[fileURLToPath(new URL('../../src/persistent/supervisor.mjs',import.meta.url)),'failure'],{env:{...process.env,PI_BG_SERVICE_DIR:root,PI_CODING_AGENT_DIR:root},stdio:['pipe','ignore','ignore']});
    const exited=new Promise(resolve=>child.once('exit',resolve));
    child.stdin.end(JSON.stringify({cwd:root,shellExecutable:process.execPath,shellArgs:['-e','setTimeout(()=>process.exit(0),600)'],environment:{PI_BG_SERVICE_DIR:root},outputCapBytes:1000}));
    for(let i=0;i<100&&!fs.existsSync(path.join(dir,'output.log'));i++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(fs.existsSync(path.join(dir,'output.log')));
    fs.unlinkSync(target); fs.mkdirSync(target);
    assert.equal(await exited,1);
    assert.match(JSON.parse(fs.readFileSync(path.join(dir,'supervisor-exit.json'),'utf8')).reason,/terminal record write failed/);
});

test('supervisor SIGTERM records its reason without cancelling the child', {timeout:5000}, async t => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'bg-signal-')); guardServiceRoot(t,root);
    const dir=path.join(root,'tasks','signal'); fs.mkdirSync(dir,{recursive:true});
    const done=path.join(root,'child-finished');
    fs.writeFileSync(path.join(dir,'record.json'),JSON.stringify({recordVersion:2,id:'signal',cwd:root,name:'signal',command:'node',status:'running',startedAt:1,capability:'signal',outputFile:path.join(dir,'output.log')}));
    const child=spawn(process.execPath,[fileURLToPath(new URL('../../src/persistent/supervisor.mjs',import.meta.url)),'signal'],{env:{...process.env,PI_BG_SERVICE_DIR:root,PI_CODING_AGENT_DIR:root},stdio:['pipe','ignore','ignore']});
    const exited=new Promise(resolve=>child.once('exit',resolve));
    const ready=path.join(root,'child-ready');
    child.stdin.end(JSON.stringify({cwd:root,shellExecutable:process.execPath,shellArgs:['-e',`const fs=require('fs');fs.writeFileSync(${JSON.stringify(ready)},'ready');setTimeout(()=>fs.writeFileSync(${JSON.stringify(done)},'done'),400)`],environment:{PI_BG_SERVICE_DIR:root},outputCapBytes:1000}));
    for(let i=0;i<100&&!fs.existsSync(ready);i++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(fs.existsSync(ready)); child.kill('SIGTERM'); await exited;
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'supervisor-exit.json'),'utf8')).reason,'SIGTERM');
    for(let i=0;i<100&&!fs.existsSync(done);i++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(fs.existsSync(done));
});

test('dead supervisor get is fast and reconciles only absent PIDs', {timeout:15000}, async t => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'bg-dead-'));
    guardServiceRoot(t,root);
    for (const [id,pid] of [['dead',2147483647],['live',process.pid],['replace',2147483647],['stalled',process.pid]]) {
        const dir=path.join(root,'tasks',id); fs.mkdirSync(dir,{recursive:true});
        fs.writeFileSync(path.join(dir,'output.log'),'last output');
        fs.writeFileSync(path.join(dir,'record.json'),JSON.stringify({recordVersion:2,id,cwd:root,name:id,command:'true',status:'running',ownerSession:'owner',slurm:{jobId:id==='live'?'43':id==='replace'?'44':id==='stalled'?'45':'42'},startedAt:1,capability:id,outputFile:path.join(dir,'output.log')}));
        const claim=path.join(dir,'launch.claim');
        fs.writeFileSync(claim,JSON.stringify({capability:id,pid,nonce:'test',birth:'unverifiable'}));
        fs.utimesSync(claim,1,1);
    }
    const child=spawn(process.execPath,[fileURLToPath(new URL('../../src/persistent/daemon.mjs',import.meta.url))],{env:{...process.env,PI_BG_SERVICE_DIR:root,PI_CODING_AGENT_DIR:root,PI_BG_TEST_INDEX_SNAPSHOT_DELAY_MS:'600'},stdio:'ignore'}); child.unref();
    const call=(method,params={})=>rpc(endpoint('daemon',root),method,params,root);
    for(let i=0;i<100;i++){try{await call('ping');break;}catch{await new Promise(resolve=>setTimeout(resolve,20));}}
    await new Promise(resolve=>setTimeout(resolve,100));
    const began=performance.now();
    await assert.rejects(call('get',{id:'dead'}),/SUPERVISOR_UNREACHABLE/);
    const elapsed=performance.now()-began;
    assert.ok(elapsed<500); t.diagnostic(`dead supervisor get ${elapsed.toFixed(1)}ms`);
    await assert.rejects(call('get',{id:'live'}),/SUPERVISOR_UNREACHABLE/);
    await new Promise(resolve=>setTimeout(resolve,400));
    const dead=await call('get',{id:'dead'});
    assert.equal(dead.status,'failed'); assert.match(dead.diagnostic,/last output 11 bytes/);
    await new Promise(resolve=>setTimeout(resolve,300));
    const page=await call('list');
    assert.equal(page.records.find(row=>row.id==='dead')?.status,'failed','stale refresh must not overwrite reconciliation');
    assert.equal(JSON.parse(fs.readFileSync(path.join(root,'tasks','live','record.json'),'utf8')).status,'running');
    const request={id:'replacement',ownerSession:'owner',cwd:root,name:'monitor',command:'monitor',slurm:{jobId:'44'},shell:'/bin/bash',args:['-c','true'],env:{},timeoutSeconds:10,maxOutputBytes:1000};
    const replaceAt=performance.now();
    assert.equal((await call('start',request)).id,'replacement');
    assert.ok(performance.now()-replaceAt<1000);
    await assert.rejects(call('start',{...request,id:'must-not-exist',slurm:{jobId:'43'}}),/SUPERVISOR_UNREACHABLE/);
    assert.equal(fs.existsSync(path.join(root,'tasks','must-not-exist')),false);
    const sockets=new Set();
    let stalledRequests=0;
    const stalled=net.createServer(socket=>{sockets.add(socket);socket.on('data',()=>{stalledRequests++;});socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));});
    await new Promise(resolve=>stalled.listen(endpoint('stalled',root),resolve));
    try {
        const stalledAt=performance.now();
        await assert.rejects(call('start',{...request,id:'timeout-must-not-exist',slurm:{jobId:'45'}}),/SUPERVISOR_UNREACHABLE:.*RPC timeout/);
        assert.ok(performance.now()-stalledAt<4000,'inner failure must arrive before the outer RPC deadline');
        assert.equal(stalledRequests,1,'one supervisor probe, without replay');
        assert.equal((await call('ping')).protocolVersion,2);
        assert.equal(JSON.parse(fs.readFileSync(path.join(root,'tasks','stalled','record.json'),'utf8')).status,'running');
        assert.equal(fs.existsSync(path.join(root,'tasks','timeout-must-not-exist')),false);
    } finally {
        for(const socket of sockets) socket.destroy();
        await new Promise(resolve=>stalled.close(resolve));
    }
});

test('large asynchronous index leaves ping responsive and warm list below one second', {timeout:15000}, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-index-'));
    guardServiceRoot(t, root);
    for (let i=0;i<1000;i++) {
        const id = `task-${i}`;
        const dir = path.join(root,'tasks',id);
        fs.mkdirSync(dir,{recursive:true});
        fs.writeFileSync(path.join(dir,'record.json'),JSON.stringify({recordVersion:2,id,cwd:root,name:id,command:'true',status:'completed',startedAt:1,outputFile:path.join(dir,'output.log')}));
    }
    const child = spawn(process.execPath,[fileURLToPath(new URL('../../src/persistent/daemon.mjs',import.meta.url))],{env:{...process.env,PI_BG_SERVICE_DIR:root,PI_CODING_AGENT_DIR:root,PI_BG_TEST_LOAD_DELAY_MS:'50'},stdio:'ignore'});
    child.unref();
    const call = (method,params={}) => rpc(endpoint('daemon',root),method,params,root);
    for (let i=0;i<100;i++) { try { await call('ping'); break; } catch { await new Promise(resolve=>setTimeout(resolve,20)); } }
    const pingAt = performance.now();
    await call('ping');
    assert.ok(performance.now()-pingAt<500);
    const coldAt = performance.now();
    const cold = await call('list');
    assert.equal(cold.records.length,50);
    assert.ok(performance.now()-coldAt<4000);
    const warmAt=performance.now();
    assert.equal((await call('list')).records.length,50);
    const elapsed=performance.now()-warmAt;
    t.diagnostic(`1000 records, 50ms injected read delay: warm list ${elapsed.toFixed(1)}ms`);
    assert.ok(elapsed<1000);
    for(let i=0;i<1000;i++) {
        const target=path.join(root,'tasks',`task-${i}`,'record.json');
        fs.appendFileSync(target,' ');
    }
    await new Promise(resolve=>setTimeout(resolve,700));
    const refreshingAt=performance.now();
    assert.equal((await call('list')).records.length,50);
    const refreshingElapsed=performance.now()-refreshingAt;
    t.diagnostic(`hot list during background refresh ${refreshingElapsed.toFixed(1)}ms`);
    assert.ok(refreshingElapsed<250);
    const request={id:'monitor',ownerSession:'owner',cwd:root,name:'monitor',command:'monitor',slurm:{jobId:'42'},shell:'/bin/bash',args:['-c','true'],env:{},timeoutSeconds:10,maxOutputBytes:1000};
    await call('start',request);
    const dedupAt=performance.now();
    assert.equal((await call('start',{...request,id:'duplicate'})).id,'monitor');
    const dedupElapsed=performance.now()-dedupAt;
    t.diagnostic(`1000 records: dedup start ${dedupElapsed.toFixed(1)}ms`);
    assert.ok(dedupElapsed<1000);
    const getAt=performance.now();
    assert.equal((await call('get',{id:'monitor',ownerSession:'owner'})).status,'running');
    assert.ok(performance.now()-getAt<500);
});
