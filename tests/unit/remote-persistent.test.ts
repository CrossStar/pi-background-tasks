import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { persistentRuntimeBundle } from '../../src/core/persistent-runtime.ts';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundTaskRegistry } from '../../src/core/registry.ts';
import { captureRemote } from '../../src/core/remote-persistent.ts';
import type { TaskRecord } from '../../src/persistent/client.ts';

for (const outcome of ['created', 'not-sent', 'unknown'] as const) {
  test(`remote admission ${outcome} is classified without replay`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'bg-admission-'));
    let starts = 0;
    let probes = 0;
    const record: TaskRecord = {ownerSession:'owner',id:'admission',cwd:'/remote',name:'task',command:'true',status:'running',startedAt:1,outputFile:'/remote/output',outputBytes:0};
    const provider = {id:'endpoint',cwd:'/remote',spawn() {throw Error('no fallback');},persistent:{
      async start() { starts++; throw Error(outcome === 'not-sent' ? 'REQUEST_NOT_SENT: not created; ensure failed' : 'RPC timeout'); },
      async get() { probes++; if (outcome === 'created' && probes > 1) return record; throw Error('Task not found'); },
      async cancel() { return record; },
      async list() { return Object.assign([], {diagnostics:[]}); },
      async logs() { return {data:'',nextOffset:0,size:0,eof:true}; },
    }};
    const registry = new BackgroundTaskRegistry({sendCompletionNotification:()=>{},makeTaskId:()=>record.id,resolveExecution:()=>provider});
    try {
      const operation = registry.startTask({cwd,sessionId:'owner',modelRegistry:{getAll:()=>[]}},'true');
      if (outcome === 'created') { assert.equal((await operation).id,record.id); assert.ok(probes>=2); }
      else await assert.rejects(operation,outcome === 'not-sent' ? /REQUEST_NOT_SENT: not created/ : /Admission uncertain/);
      assert.equal(starts,1);
      assert.equal(registry.allTasks().length,outcome === 'not-sent' ? 0 : 1);
      if (outcome === 'not-sent') assert.equal(probes,0);
    } finally { registry.setShuttingDown(true); registry.detachHost(); await rm(cwd,{recursive:true,force:true}); }
  });
}

test('runtime bundle digest matches immutable asset bytes', () => {
  const first = persistentRuntimeBundle();
  const canonical = JSON.stringify(Object.fromEntries(Object.entries(first.files).sort(([a], [b]) => a.localeCompare(b))));
  assert.equal(first.sha256, createHash('sha256').update(canonical).digest('hex'));
  assert.equal(first.protocol, 2);
  assert.deepEqual(Object.keys(first.files).sort(), ['cron.mjs', 'daemon.mjs', 'log-sources.mjs', 'remote-bridge.mjs', 'scheduler.mjs', 'shared.mjs', 'slurm-watch.mjs', 'supervisor.mjs', 'windows-tree.mjs']);
  first.files['daemon.mjs'] = 'mutated by consumer';
  assert.notEqual(persistentRuntimeBundle().files['daemon.mjs'], 'mutated by consumer');
});

test('remote cache resumes interrupted chunks without duplicates and pins methods', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'bg-remote-'));
  try {
    const bytes = Buffer.alloc(70000, 97);
    let interrupt = true;
    const offsets: number[] = [];
    const record: TaskRecord = { ownerSession: 'session-A', id: 'remote1', cwd: '/remote', name: 'task', command: 'cmd', status: 'completed', startedAt: 1, outputFile: '/DO-NOT-READ', outputBytes: bytes.length };
    const provider = { id: 'endpoint', cwd: '/remote', spawn() { throw new Error('no fallback'); }, persistent: {
      async start() { return record; }, async get() { return record; }, async cancel() { return record; }, async list() { return Object.assign([], { diagnostics: [] }); },
      async logs(_id: string, offset: number, count: number) {
        assert.ok(count <= 49152);
        offsets.push(offset);
        if (offset > 0 && interrupt) { interrupt = false; throw new Error('disconnect'); }
        const data = bytes.subarray(offset, offset + count);
        return { data: data.toString('base64'), nextOffset: offset + data.length, size: bytes.length, eof: offset + data.length === bytes.length };
      },
    } };
    const client = captureRemote(provider, cwd, 40000, 'session-A')!;
    provider.persistent.get = async () => { throw new Error('retargeted'); };
    await assert.rejects(client.get('remote1'), /disconnect/);
    const result = await client.get('remote1');
    assert.deepEqual(offsets, [0, 49152, 49152]);
    assert.deepEqual(await readFile(result.outputFile), bytes);
    assert.ok(result.outputFile.startsWith(cwd));
    await assert.rejects(client.get('wrong'), /ID mismatch/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('registry publishes cached output and restored records with missing flags stay silent', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'bg-registry-'));
  let cancelled = 0;
  let notifications = 0;
  let published = '';
  const record: TaskRecord = { ownerSession: 'session-A', id: 'remote2', cwd: '/remote', name: 'task', command: 'cmd', status: 'completed', startedAt: 1, outputFile: '/remote/output', outputBytes: 4 };
  const provider = { id: 'endpoint', cwd: '/remote', spawn() { throw new Error('fallback'); }, persistent: {
    async start() { return record; }, async get() { return record; }, async cancel() { cancelled++; return record; },
    async list() { const { ownerSession: _owner, ...legacy } = record; return Object.assign([record, { ...legacy, id: 'legacy' }, { ...record, id: 'foreign', ownerSession: 'session-B' }], { diagnostics: [] }); },
    async logs() { return { data: Buffer.from('done').toString('base64'), nextOffset: 4, size: 4, eof: true }; },
  } };
  const ctx = { sessionId: 'session-A', cwd, modelRegistry: { getAll: () => [] } };
  let publicationDone: () => void = () => {};
  const publication = new Promise<void>(resolve => { publicationDone = resolve; });
  const registry = new BackgroundTaskRegistry({ makeTaskId: () => 'remote2', resolveExecution: () => provider,
    sendCompletionNotification: () => { notifications++; publicationDone(); }, publishTerminal: task => { published = task.outputPath; } });
  const restored = new BackgroundTaskRegistry({ resolveExecution: () => provider, sendCompletionNotification: () => { notifications++; } });
  try {
    const task = await registry.startTask(ctx, 'cmd');
    await publication;
    assert.equal(task.status, 'completed');
    assert.equal(await readFile(published, 'utf8'), 'done');
    assert.equal(notifications, 1);
    registry.setShuttingDown(true);
    await restored.restoreRemoteTasks(ctx);
    assert.deepEqual(restored.allTasks().map(task => task.id), ['remote2']);
    assert.equal(restored.allTasks()[0]?.status, 'completed');
    assert.equal(notifications, 1);
    assert.equal(cancelled, 0);
    const isolated = new BackgroundTaskRegistry({ resolveExecution: () => provider, sendCompletionNotification: () => {} });
    try {
      await isolated.restoreRemoteTasks({ ...ctx, sessionId: 'session-B' });
      assert.deepEqual(isolated.allTasks().map(task => task.id), ['foreign']);
      assert.throws(() => isolated.resolveTask(task.id), /Unknown/);
      await assert.rejects(isolated.stopTask(task, 'user'), /owner mismatch/);
      await assert.rejects(restored.restoreRemoteTasks({ ...ctx, sessionId: 'session-B' }), /session mismatch/);
    } finally { isolated.setShuttingDown(true); }
  } finally {
    registry.setShuttingDown(true); restored.setShuttingDown(true);
    await rm(cwd, { recursive: true, force: true });
  }
});


test('existing monitor rebinds current API without replacing task or churning clients', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'bg-rebind-'));
  const calls: string[] = [];
  const record: TaskRecord = { ownerSession: 'owner', id: 'rebind', cwd: '/remote', name: 'task', command: 'cmd', status: 'running', startedAt: 1, outputFile: '/remote/output', outputBytes: 0 };
  const api = (label: string) => ({
    async start() { throw Error('must not replay'); },
    async get() { calls.push(label + ':get'); return record; },
    async cancel() { calls.push(label + ':cancel'); return {...record, status: 'killed' as const}; },
    async list() { return Object.assign([record], {diagnostics: []}); },
    async logs() { calls.push(label + ':logs'); return {data: '', size: 0, nextOffset: 0, eof: true}; },
  });
  const provider = {id: 'ssh', cwd: '/remote', persistent: api('old'), spawn() { throw Error('spawn'); }};
  const ctx = {cwd, sessionId: 'owner', modelRegistry: {getAll: () => []}};
  const registry = new BackgroundTaskRegistry({resolveExecution: () => provider, sendCompletionNotification() {}});
  try {
    await registry.restoreRemoteTasks(ctx);
    const task = registry.resolveTask('rebind');
    const waiters = task.waiters;
    const clients: unknown = Reflect.get(registry, 'taskClients');
    assert.ok(clients instanceof WeakMap);
    const old: unknown = clients.get(task);
    provider.persistent = api('new');
    provider.id = 'other';
    registry.upgradeRemoteMonitors();
    assert.equal(clients.get(task), old);
    provider.id = 'ssh';
    provider.cwd = '/other';
    registry.upgradeRemoteMonitors();
    assert.equal(clients.get(task), old);
    provider.cwd = '/remote';
    task.ownerSession = 'other';
    registry.upgradeRemoteMonitors();
    assert.equal(clients.get(task), old);
    task.ownerSession = 'owner';
    assert.ok(typeof old === 'object' && old !== null && 'root' in old);
    const root = old.root;
    Reflect.set(old, 'root', join(cwd, 'wrong'));
    registry.upgradeRemoteMonitors();
    assert.equal(clients.get(task), old);
    Reflect.set(old, 'root', root);
    registry.upgradeRemoteMonitors();
    const current: unknown = clients.get(task);
    assert.notEqual(current, old);
    await registry.restoreRemoteTasks(ctx);
    registry.upgradeRemoteMonitors();
    assert.equal(clients.get(task), current);
    assert.equal(registry.resolveTask('rebind'), task);
    assert.equal(task.startTime, 1);
    assert.equal(task.waiters, waiters);
    assert.ok(typeof current === 'object' && current !== null && 'get' in current && typeof current.get === 'function');
    calls.length = 0;
    await current.get(task.id);
    await registry.stopTask(task, 'user');
    assert.ok(calls.includes('new:get'));
    assert.ok(calls.includes('new:cancel'));
    assert.ok(calls.every(call => call.startsWith('new:')));
  } finally { registry.detachHost(); await rm(cwd, {recursive: true, force: true}); }
});

test('legacy client without a shared queue drains before the replacement syncs', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'bg-rebind-legacy-'));
  const order: string[] = [];
  const record: TaskRecord = { ownerSession: 'owner', id: 'legacy-q', cwd: '/remote', name: 'task', command: 'cmd', status: 'running', startedAt: 1, outputFile: '/remote/output', outputBytes: 0 };
  const api = (label: string) => ({
    async start() { throw Error('must not replay'); },
    async get() { order.push(label + ':get'); return record; },
    async cancel() { throw Error('must not cancel'); },
    async list() { return Object.assign([record], {diagnostics: []}); },
    async logs() { return {data: '', size: 0, nextOffset: 0, eof: true}; },
  });
  const provider = {id: 'ssh', cwd: '/remote', persistent: api('old'), spawn() { throw Error('spawn'); }};
  const ctx = {cwd, sessionId: 'owner', modelRegistry: {getAll: () => []}};
  const registry = new BackgroundTaskRegistry({resolveExecution: () => provider, sendCompletionNotification() {}});
  try {
    await registry.restoreRemoteTasks(ctx);
    const task = registry.resolveTask('legacy-q');
    const clients: unknown = Reflect.get(registry, 'taskClients');
    assert.ok(clients instanceof WeakMap);
    const old: unknown = clients.get(task);
    assert.ok(typeof old === 'object' && old !== null && 'get' in old && typeof old.get === 'function');
    // Simulate a client from a release that did not expose its queue, with a sync in flight.
    let finishOld: () => void = () => {};
    const inFlight = new Promise<void>(resolve => { finishOld = resolve; });
    const legacyGet = old.get;
    const legacy = {...old, pending: undefined, get: async (id: string) => { order.push('old:drain-start'); await inFlight; order.push('old:drain-end'); return legacyGet(id); }};
    clients.set(task, legacy);
    order.length = 0;
    provider.persistent = api('new');
    registry.upgradeRemoteMonitors();
    const current: unknown = clients.get(task);
    assert.notEqual(current, legacy);
    assert.ok(typeof current === 'object' && current !== null && 'adapt' in current && typeof current.adapt === 'function');
    let settled = false;
    const synced = Promise.resolve(current.adapt(record)).then(() => { settled = true; order.push('new:synced'); });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(order[0], 'old:drain-start');
    assert.equal(settled, false, 'replacement sync must wait for the legacy in-flight operation');
    finishOld();
    await synced;
    assert.ok(order.indexOf('old:drain-end') < order.indexOf('new:synced'));
  } finally { registry.detachHost(); await rm(cwd, {recursive: true, force: true}); }
});
