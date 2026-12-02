import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import {mkdtempSync, readFileSync, existsSync, rmSync, mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createClient} from '../../src/persistent/client.ts';
import {BackgroundTaskRegistry} from '../../src/core/registry.ts';

const shared = new URL('../../src/persistent/shared.mjs', import.meta.url).href;
const bridge = fileURLToPath(new URL('../../src/persistent/remote-bridge.mjs', import.meta.url));

/** A protocol-2 daemon as released before resource_session: ping lacks resourceSession. */
const oldDaemon = `
import fs from 'node:fs';
const {server, endpoint} = await import(${JSON.stringify(shared)});
const log = process.argv[1];
server(async (method, params) => {
  fs.appendFileSync(log, JSON.stringify([method, params?.slurm ?? null]) + '\\n');
  if (method === 'ping') return {pid: process.pid, startToken: 'old', protocolVersion: 2, sessionOwnership: 1, schedules: 1};
  throw Error('old daemon received ' + method);
}).listen(endpoint('daemon'), () => console.log('ready'));
`;

async function startOldDaemon(serviceRoot: string, log: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', oldDaemon, log], {env: {...process.env, PI_BG_SERVICE_DIR: serviceRoot}, stdio: ['ignore', 'pipe', 'inherit']});
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`old daemon exited ${String(code)}`)));
    child.stdout?.on('data', (data: Buffer) => { if (data.toString().includes('ready')) resolve(); });
  });
  return child;
}

function bridgeCall(serviceRoot: string, method: string, params: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bridge], {env: {...process.env, PI_BG_SERVICE_DIR: serviceRoot}, stdio: ['pipe', 'pipe', 'ignore']});
    let text = '';
    child.stdout.on('data', (data: Buffer) => { text += data.toString(); });
    child.on('error', reject);
    child.on('close', () => {
      try {
        const response = JSON.parse(text) as {ok: boolean; result?: unknown; error?: {message: string}};
        if (response.ok) resolve(response.result); else reject(new Error(response.error?.message));
      } catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
    });
    child.stdin.end(JSON.stringify({method, params}));
  });
}

const methods = (log: string): Array<[string, unknown]> => existsSync(log)
  ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as [string, unknown]) : [];

test('an old protocol-2 daemon without resourceSession never receives a resource_session start', {timeout: 30000}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'bg-rs-capability-'));
  const serviceRoot = join(root, 'service'); mkdirSync(serviceRoot, {mode: 0o700});
  const log = join(root, 'methods.jsonl');
  const daemon = await startOldDaemon(serviceRoot, log);
  t.after(() => { daemon.kill('SIGKILL'); rmSync(root, {recursive: true, force: true}); });
  const attach = {kind: 'resource_session' as const, jobId: '77', logDirectory: '/logs/job_77', taskNumber: 1};
  const request = {id: 'rs-old', cwd: root, name: 'rs 77 task-1', command: 'resource_session attach 77 task-1', ownerSession: 'owner', slurm: attach};

  // Remote bridge path: ensure passes the old daemon through; start fails closed.
  const ensured = await bridgeCall(serviceRoot, 'ensure', {}) as {resourceSession?: number; pid: number};
  assert.equal(ensured.resourceSession, undefined);
  await assert.rejects(bridgeCall(serviceRoot, 'start', request), (error: Error) => {
    assert.match(error.message, /^RESOURCE_SESSION_UNSUPPORTED: .*predates resource_session monitors/);
    assert.match(error.message, new RegExp(`kill ${String(daemon.pid)}`));
    assert.match(error.message, /Request not sent; no restart or replay performed/);
    return true;
  });

  // Local client path.
  const client = createClient({root: serviceRoot});
  await assert.rejects(client.start({...request, id: 'rs-old-local', shell: '/bin/bash', args: ['-c', 'true'], env: {}, timeoutSeconds: 0, maxOutputBytes: 1024}), /RESOURCE_SESSION_UNSUPPORTED/);

  // Registry path: a definitive rejection, not an uncertain admission placeholder.
  const registry = new BackgroundTaskRegistry({env: {PI_BG_SERVICE_DIR: serviceRoot}, sendCompletionNotification() {}});
  try {
    const ctx = {cwd: root, sessionId: 'owner', modelRegistry: {getAll: () => []}};
    await assert.rejects(registry.startTask(ctx as never, 'resource_session attach 77 task-1', {slurm: attach, localSlurm: true}), (error: Error) => {
      assert.match(error.message, /RESOURCE_SESSION_UNSUPPORTED/);
      assert.doesNotMatch(error.message, /Admission uncertain/);
      return true;
    });
    assert.equal(registry.allTasks().length, 0);
  } finally { registry.detachHost(); }

  assert.equal(daemon.exitCode, null, 'the old daemon was not restarted or stopped');
  const seen = methods(log);
  assert.ok(seen.some(([method]) => method === 'ping'));
  assert.deepEqual(seen.filter(([method]) => method !== 'ping'), [], 'start was never forwarded');

  // Control: a plain Slurm attach is still forwarded to the same daemon (it has no new capability need).
  await assert.rejects(bridgeCall(serviceRoot, 'start', {...request, id: 'plain', slurm: {jobId: '77'}}), /old daemon received start/);
  assert.deepEqual(methods(log).filter(([method]) => method !== 'ping'), [['start', {jobId: '77'}]]);
});

test('a remote capability rejection (as relayed by the SSH adapter) leaves no placeholder and never probes get', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bg-rs-remote-capability-'));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  let starts = 0;
  const unexpected = () => { throw new Error('unexpected remote call'); };
  const provider = {id: 'ssh:test', cwd: '/remote', spawn() { throw new Error('forbidden'); }, persistent: {
    async start() { starts++; throw new Error('Persistent SSH start: Bridge error: RESOURCE_SESSION_UNSUPPORTED: the running persistent background-task daemon (pid 9) predates resource_session monitors; ... Request not sent; no restart or replay performed.'); },
    get: unexpected, cancel: unexpected, list: unexpected, logs: unexpected,
  }};
  const registry = new BackgroundTaskRegistry({env: {PI_BG_SERVICE_DIR: join(cwd, 'service')}, resolveExecution: () => provider as never, sendCompletionNotification() {}});
  try {
    const ctx = {cwd, sessionId: 'owner', modelRegistry: {getAll: () => []}};
    await assert.rejects(registry.startTask(ctx as never, 'resource_session attach 77 task-1', {slurm: {kind: 'resource_session', jobId: '77', logDirectory: '/logs/job_77', taskNumber: 1}}), /RESOURCE_SESSION_UNSUPPORTED/);
    assert.equal(starts, 1);
    assert.equal(registry.allTasks().length, 0);
  } finally { registry.detachHost(); }
});
