import {guardServiceRoot} from '../helpers/service-cleanup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {watchSlurm, validateAttach, monitorKey, readTaskRecord} from '../../src/persistent/slurm-watch.mjs';

const running = [{id: '77', state: 'RUNNING', exitCode: '0:0'}];

/** Drives one resource_session watcher with an injected clock and fake accounting. */
async function watch(t, {taskNumber = 2, accounting = () => running, onSleep = () => {}, setup = () => {}, extra = {}} = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-rs-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    setup(dir);
    let clock = 0;
    const output = [], registrations = [], controller = new AbortController();
    const result = await watchSlurm({
        record: {cwd: dir, outputFile: path.join(dir, 'digest'), slurm: {kind: 'resource_session', jobId: '77', logDirectory: dir, taskNumber, ...extra}},
        now: () => clock, signal: controller.signal, output: bytes => output.push(bytes.toString()),
        execute: () => { throw Error('resource_session must never run scontrol discovery'); },
        sleep: async ms => { clock += ms; if (clock > 3600000) controller.abort(); onSleep(dir, clock); },
        call: async (method, params) => {
            if (method === 'registerSources') { registrations.push(params.sources); return true; }
            assert.equal(method, 'slurmStatus');
            return {records: accounting(clock), observedAt: clock};
        },
    });
    return {result, text: output.join(''), registrations, clock, dir};
}
const record = (dir, value) => fs.writeFileSync(path.join(dir, 'last_task.json'), typeof value === 'string' ? value : JSON.stringify(value));

test('resource_session: exit 0 completes after settle with a final log read', async t => {
    const {result, text, registrations, clock} = await watch(t, {
        setup: dir => { fs.writeFileSync(path.join(dir, 'task-2.log'), 'step 1 loss 0.9\n'); record(dir, {command: 'old', cwd: '/', log: 'task-1.log', exit_code: 7}); },
        onSleep: (dir, now) => {
            if (now === 8000) fs.appendFileSync(path.join(dir, 'task-2.log'), 'eval done\n');
            if (now === 12000) record(dir, {command: 'python train.py', cwd: '/', log: 'task-2.log', exit_code: 0});
            if (now === 16000) fs.appendFileSync(path.join(dir, 'task-2.log'), 'loss final during settle\n');
        },
    });
    assert.deepEqual(result, {exitCode: 0, diagnostic: undefined});
    assert.ok(clock >= 12000 + 10000, 'settled at least ten seconds after the record');
    assert.match(text, /\[task-2\] step 1 loss 0\.9/);
    assert.match(text, /\[task-2\] eval done/);
    assert.match(text, /\[task-2\] loss final during settle/);
    assert.match(text, /resource_session 77 task-2: exit_code=0/);
    assert.doesNotMatch(text, /exit_code=7/, 'an earlier task outcome is never attributed to task N');
    assert.ok(registrations.at(-1).some(source => source.id === 'task-2' && source.label === 'task-2' && source.path.endsWith('task-2.log')));
});

test('resource_session: non-zero exit fails with task diagnostic', async t => {
    const {result, text} = await watch(t, {setup: dir => record(dir, {command: 'x', cwd: '/', log: 'task-2.log', exit_code: 3})});
    assert.deepEqual(result, {exitCode: 3, diagnostic: 'task-2 exit_code=3'});
    assert.match(text, /task-2 exit_code=3/);
});

test('resource_session: stop-task record fails as stopped', async t => {
    const {result} = await watch(t, {setup: dir => record(dir, {command: 'x', cwd: '/', log: 'task-2.log', stopped: true})});
    assert.deepEqual(result, {exitCode: null, diagnostic: 'task-2 stopped via stop-task'});
});

test('resource_session: a later task superseding an unobserved record is undeterminable, never attributed', async t => {
    const {result} = await watch(t, {onSleep: (dir, now) => { if (now === 8000) record(dir, {command: 'y', cwd: '/', log: 'task-3.log', exit_code: 0}); }});
    assert.equal(result.exitCode, null);
    assert.match(result.diagnostic, /task-2 exit status is undeterminable: superseded by task-3/);
});

test('resource_session: allocation ending without a record fails after settle and one re-check', async t => {
    const {result, clock} = await watch(t, {
        setup: dir => record(dir, {command: 'x', cwd: '/', log: 'task-1.log', exit_code: 0}),
        accounting: now => now < 30000 ? running : [{id: '77', state: 'TIMEOUT', exitCode: '0:0'}],
    });
    assert.deepEqual(result, {exitCode: null, diagnostic: 'allocation 77 ended (TIMEOUT) before task-2 completion record'});
    assert.ok(clock >= 60000, 'waited for settle after the first terminal accounting observation at 50s');
});

test('resource_session: a record appearing during allocation settle still decides the outcome', async t => {
    const {result} = await watch(t, {
        accounting: now => now < 30000 ? running : [{id: '77', state: 'COMPLETED', exitCode: '0:0'}],
        onSleep: (dir, now) => { if (now === 52000) record(dir, {command: 'x', cwd: '/', log: 'task-2.log', exit_code: 0}); },
    });
    assert.deepEqual(result, {exitCode: 0, diagnostic: undefined});
});

test('resource_session: partial JSON is transient; diagnostic only after two minutes, never failure', async t => {
    const {result, text, clock} = await watch(t, {
        setup: dir => record(dir, '{"command": "x", "lo'),
        onSleep: (dir, now) => { if (now === 200000) record(dir, {command: 'x', cwd: '/', log: 'task-2.log', exit_code: 0}); },
    });
    assert.deepEqual(result, {exitCode: 0, diagnostic: undefined});
    assert.ok(clock >= 210000);
    assert.equal(text.match(/last_task\.json unreadable for over two minutes/g)?.length, 1);
});

test('resource_session: briefly partial JSON emits no diagnostic', async t => {
    const {result, text} = await watch(t, {
        setup: dir => record(dir, ''),
        onSleep: (dir, now) => { if (now === 8000) record(dir, {command: 'x', cwd: '/', log: 'task-2.log', exit_code: 0}); },
    });
    assert.equal(result.exitCode, 0);
    assert.doesNotMatch(text, /unreadable/);
});

test('resource_session: a later-created task log is picked up; long absence is only a diagnostic', async t => {
    const {result, text} = await watch(t, {
        onSleep: (dir, now) => {
            if (now === 160000) fs.writeFileSync(path.join(dir, 'task-2.log'), 'Traceback: late failure\n');
            if (now === 168000) record(dir, {command: 'x', cwd: '/', log: 'task-2.log', exit_code: 1});
        },
    });
    assert.match(text, /task-2\.log has not appeared after two minutes/);
    assert.match(text, /\[task-2\] Traceback: late failure/);
    assert.deepEqual(result, {exitCode: 1, diagnostic: 'task-2 exit_code=1'});
});

test('resource_session: user logs and keyPattern are honoured alongside the task log', async t => {
    const {text} = await watch(t, {
        extra: {logs: {files: ['metrics.txt']}, keyPattern: 'acc'},
        setup: dir => {
            fs.writeFileSync(path.join(dir, 'metrics.txt'), 'acc 0.9\nloss 1\n');
            fs.writeFileSync(path.join(dir, 'task-2.log'), 'acc 0.5\nstep 3\n');
            record(dir, {command: 'x', cwd: '/', log: 'task-2.log', exit_code: 0});
        },
    });
    assert.match(text, /\[metrics\.txt\] acc 0\.9/);
    assert.match(text, /\[task-2\] acc 0\.5/);
    assert.doesNotMatch(text, /step 3|loss 1/);
});

test('resource_session: attachment validation and kind-qualified dedup keys', () => {
    const ok = {kind: 'resource_session', jobId: '77', logDirectory: '/logs/job_77', taskNumber: 2};
    assert.equal(validateAttach(ok), ok);
    for (const bad of [{...ok, logDirectory: 'logs'}, {...ok, logDirectory: undefined}, {...ok, taskNumber: 0}, {...ok, taskNumber: -1},
        {...ok, taskNumber: 1.5}, {...ok, taskNumber: '2'}, {...ok, arrayTaskId: 1}, {...ok, jobId: '7;7'}, {...ok, jobId: 77},
        {...ok, kind: 'other'}, {jobId: '77', taskNumber: 2}, {jobId: '77', logDirectory: '/x'}, {...ok, keyPattern: '(a+)+'}])
        assert.throws(() => validateAttach(bad));
    validateAttach({jobId: '77', arrayTaskId: 3});
    assert.notEqual(monitorKey(ok), monitorKey({jobId: '77'}));
    assert.notEqual(monitorKey(ok), monitorKey({...ok, taskNumber: 3}));
    assert.equal(monitorKey(ok), monitorKey({...ok, logDirectory: '/elsewhere', keyPattern: 'x'}));
    assert.equal(monitorKey({jobId: '77'}), monitorKey({kind: 'slurm', jobId: '77'}));
});

test('resource_session: record classification', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-rs-record-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    assert.equal(readTaskRecord(dir, 2).state, 'absent');
    record(dir, '{"log": "task-2.log", "exit_c');
    assert.equal(readTaskRecord(dir, 2).state, 'unreadable');
    record(dir, {log: 'task-2.log'});
    assert.equal(readTaskRecord(dir, 2).state, 'unreadable');
    record(dir, {log: 'task-1.log', exit_code: 0});
    assert.equal(readTaskRecord(dir, 2).state, 'earlier');
    record(dir, {log: 'task-12.log', exit_code: 0});
    assert.equal(readTaskRecord(dir, 2).state, 'outcome');
    assert.equal(readTaskRecord(dir, 12).exitCode, 0);
});

test('resource_session: v2 bridge admits, deduplicates, completes from last_task.json and stays read-only', {timeout: 60000}, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-rs-e2e-'));
    guardServiceRoot(t, root);
    const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
    const commands = path.join(root, 'commands');
    for (const name of ['sacct', 'scontrol', 'scancel', 'srun'])
        fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(commands)},JSON.stringify([${JSON.stringify(name)},...process.argv.slice(2)])+'\\n');\n${name === 'sacct' ? "console.log('77|RUNNING|0:0');" : 'process.exit(99);'}`, {mode: 0o700});
    const logDirectory = path.join(root, 'logs', 'job_77'); fs.mkdirSync(logDirectory, {recursive: true});
    fs.writeFileSync(path.join(logDirectory, 'holder.log'), 'error in holder must be ignored\n');
    const env = {...process.env, HOME: root, PI_BG_SERVICE_DIR: '', PATH: bin + path.delimiter + process.env.PATH};
    const call = (method, params = {}) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [new URL('../../src/persistent/remote-bridge.mjs', import.meta.url).pathname], {env, stdio: ['pipe', 'pipe', 'pipe']});
        let text = ''; child.stdout.on('data', data => text += data); child.stderr.resume();
        child.on('error', reject); child.on('close', () => {
            try { const response = JSON.parse(text); response.ok ? resolve(response.result) : reject(Error(response.error.message)); } catch (error) { reject(error); }
        });
        child.stdin.end(JSON.stringify({method, params}));
    });
    assert.equal((await call('ensure')).resourceSession, 1, 'current daemon advertises resource_session support');
    const attach = {kind: 'resource_session', jobId: '77', logDirectory, taskNumber: 1};
    const request = {id: 'rs-one', cwd: root, name: 'rs 77 task-1', command: 'resource_session attach 77 task-1', ownerSession: 'owner', slurm: attach};
    await assert.rejects(call('start', {...request, id: 'rs-bad', slurm: {...attach, logDirectory: 'relative'}}), /absolute logDirectory/);
    await assert.rejects(call('start', {...request, id: 'rs-bad2', slurm: {...attach, taskNumber: 0}}), /taskNumber/);
    const first = await call('start', request);
    assert.equal((await call('start', {...request, id: 'rs-dup'})).id, first.id, 'same owner, job and task deduplicates');
    const otherTask = await call('start', {...request, id: 'rs-task-2', slurm: {...attach, taskNumber: 2}});
    const plain = await call('start', {...request, id: 'plain-77', command: 'slurm attach 77', slurm: {jobId: '77'}});
    assert.notEqual(otherTask.id, first.id); assert.notEqual(plain.id, first.id); assert.notEqual(plain.id, otherTask.id);
    await call('cancel', {id: plain.id, ownerSession: 'owner'});
    await assert.rejects(call('logs', {id: first.id, ownerSession: 'owner', source: 'array-1-stdout'}), /Unregistered/);
    fs.writeFileSync(path.join(logDirectory, 'task-1.log'), 'loss 0.1\n');
    fs.writeFileSync(path.join(logDirectory, 'last_task.json'), JSON.stringify({command: 'python t.py', cwd: root, log: 'task-1.log', exit_code: 5}));
    let result;
    for (let attempt = 0; attempt < 250; attempt++) {
        result = await call('get', {id: first.id, ownerSession: 'owner'});
        if (result.status !== 'running') break;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(result.status, 'failed');
    assert.equal(result.exitCode, 5);
    assert.equal(result.diagnostic, 'task-1 exit_code=5');
    assert.ok(result.sources.some(source => source.id === 'task-1'));
    assert.equal(Buffer.from((await call('logs', {id: first.id, ownerSession: 'owner', source: 'task-1'})).data, 'base64').toString(), 'loss 0.1\n');
    const digest = Buffer.from((await call('logs', {id: first.id, ownerSession: 'owner'})).data, 'base64').toString();
    assert.match(digest, /\[task-1\] loss 0\.1/);
    assert.doesNotMatch(digest, /holder/);
    // Task 2's monitor sees task 1's record as earlier and keeps running; kill stops monitoring only.
    assert.equal((await call('get', {id: otherTask.id, ownerSession: 'owner'})).status, 'running');
    await call('cancel', {id: otherTask.id, ownerSession: 'owner'});
    const invocations = fs.readFileSync(commands, 'utf8').trim().split('\n').map(JSON.parse);
    // scontrol discovery may come only from the plain Slurm monitor; nothing mutating ever runs.
    assert.ok(invocations.every(([command, ...args]) => command === 'sacct' || (command === 'scontrol' && args.join(' ') === 'show job -o 77')), JSON.stringify(invocations));
    assert.ok(invocations.filter(([command]) => command === 'scontrol').length <= 1);
});
