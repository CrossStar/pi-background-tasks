import { createScheduler } from './scheduler.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { root, privateDir, endpoint, server, rpc, atomic, record, load } from './shared.mjs';
import { validateSources, readSourceRange, createSourceExpander, MIRROR_RANGE_LIMIT } from './log-sources.mjs';
import { executeSlurm, parseAccounting, jobSelector, discoverSources, validateAttach, monitorKey } from './slurm-watch.mjs';
const recordIndex = new Map();
let indexReady = false;
let refreshing;
async function refreshIndex() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
        const baseline = new Map(recordIndex);
        const ids = await fs.promises.readdir(path.join(root, 'tasks'));
        let cursor = 0;
        await Promise.all(Array.from({length: 32}, async () => {
            while (cursor < ids.length) {
                const id = ids[cursor++];
                const previous = recordIndex.get(id);
                const publish = entry => { if (recordIndex.get(id) === previous) recordIndex.set(id, entry); };
                try {
                    const target = record(id);
                    const stat = await fs.promises.stat(target);
                    const identity = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
                    if (previous?.identity === identity && previous.value?.status !== 'running') continue;
                    const delay = Number(process.env.PI_BG_TEST_LOAD_DELAY_MS) || 0;
                    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
                    const value = JSON.parse(await fs.promises.readFile(target, 'utf8'));
                    const snapshotDelay = Number(process.env.PI_BG_TEST_INDEX_SNAPSHOT_DELAY_MS) || 0;
                    if (snapshotDelay > 0) await new Promise(resolve => setTimeout(resolve, snapshotDelay));
                    if (value && typeof value === 'object' && !Object.hasOwn(value, 'recordVersion')) { publish({identity, value:null}); continue; }
                    if (value?.recordVersion !== 2) throw Error('Unsupported task record version');
                    let sources = value.sources;
                    try { sources = JSON.parse(await fs.promises.readFile(path.join(path.dirname(target), 'sources.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
                    let diagnostic = value.diagnostic;
                    try {
                        const exit = JSON.parse(await fs.promises.readFile(path.join(path.dirname(target), 'supervisor-exit.json'), 'utf8'));
                        if (typeof exit.reason === 'string') diagnostic = [diagnostic, exit.reason.slice(0,4096)].filter(Boolean).join('; ');
                    } catch {}
                    publish({identity, value: {...value, sources, diagnostic}});
                } catch (error) { publish({error}); }
            }
        }));
        const present = new Set(ids);
        for (const id of recordIndex.keys()) if (!present.has(id) && recordIndex.get(id) === baseline.get(id)) recordIndex.delete(id);
        indexReady = true;
    })().finally(() => { refreshing = undefined; });
    return refreshing;
}
function indexedLoad(id) {
    const entry = recordIndex.get(id);
    if (entry?.error) throw entry.error;
    if (!entry) throw Object.assign(Error('Record index not available'), {code:'ENOENT'});
    return entry.value;
}
void refreshIndex().catch(() => {});
setInterval(() => { void refreshIndex().catch(() => {}); }, 1000).unref();
let accountingCache;
let accountingAt = 0;
const expand = createSourceExpander();
function enriched(value) {
    if (!value) return null;
    const manifest = path.join(path.dirname(record(value.id)), 'sources.json');
    const sources = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : value.sources;
    if (!sources) return value;
    const expanded = expand(value.id, sources, value.cwd);
    return {...value, sources: expanded, ...(expanded.diagnostic ? {diagnostic: [value.diagnostic, expanded.diagnostic].filter(Boolean).join('; ')} : {})};
}
privateDir(root);
privateDir(path.join(root, 'tasks'));
const reconciliation = new Map();
function reconcile(r) {
    if (reconciliation.has(r.id)) return reconciliation.get(r.id);
    const pending = reconcileRecord(r).finally(() => reconciliation.delete(r.id));
    reconciliation.set(r.id, pending);
    return pending;
}
async function reconcileRecord(r) {
    try {
        const claimPath = path.join(path.dirname(record(r.id)), 'launch.claim');
        const originalClaim = await fs.promises.readFile(claimPath, 'utf8');
        const claim = JSON.parse(originalClaim);
        const stat = await fs.promises.stat(claimPath);
        if (claim.capability !== r.capability || !Number.isSafeInteger(claim.pid) || claim.pid <= 1 || Date.now() - Math.max(stat.mtimeMs, r.startedAt) < 2000) return;
        const absent = () => { try { process.kill(claim.pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };
        if (!absent()) return;
        await new Promise(resolve => setTimeout(resolve, 200));
        if (!absent() || await fs.promises.readFile(claimPath, 'utf8') !== originalClaim) return;
        try { await rpc(endpoint(r.capability), 'get', {capability:r.capability}, root, 2, 2000); return; }
        catch (error) { if (!['ECONNREFUSED', 'ENOENT'].includes(error.code)) return; }
        const latest = load(r.id);
        if (latest?.status !== 'running' || latest.capability !== r.capability || !absent()) return;
        let bytes = 0;
        try { bytes = (await fs.promises.stat(r.outputFile)).size; } catch {}
        const failed = {...latest, status:'failed', finishedAt:Date.now(), exitCode:null, outputBytes:bytes,
            diagnostic:`supervisor exited without terminal record; last output ${bytes} bytes`};
        atomic(record(r.id), failed);
        recordIndex.set(r.id, {value:failed});
        return true;
    } catch { return false; }
}
async function get(id) {
    const r = load(id);
    if (!r) return r;
    if (r.status !== 'running') { recordIndex.set(id, {value:r}); return r; }
    try {
        const result = await rpc(endpoint(r.capability), 'get', {capability:r.capability}, root, 2, 2000);
        if (result?.status !== 'running') recordIndex.set(id, {value:result});
        return result;
    }
    catch (error) {
        const latest = load(id);
        if (latest?.status !== 'running') { recordIndex.set(id, {value:latest}); return latest; }
        if (['ECONNREFUSED', 'ENOENT'].includes(error.code)) void reconcile(r);
        let diagnostic = '';
        try { diagnostic = '; ' + JSON.parse(fs.readFileSync(path.join(path.dirname(record(id)), 'supervisor-exit.json'), 'utf8')).reason; } catch {}
        throw Object.assign(Error('SUPERVISOR_UNREACHABLE: preserve last running snapshot; ' + error.message + diagnostic), {code:error.code});
    }
}
function checkOwner(record, owner) {
    if (!record) throw Error('Task not found (legacy admission is invisible)');
    if (owner !== undefined && record.ownerSession !== owner) throw Error('Session ownership mismatch');
}
const daemonIdentity = crypto.randomUUID();
async function handle(method, p) {
    if (!indexReady && ['list', 'start', 'schedule'].includes(method)) {
        await Promise.race([refreshIndex().catch(() => {}), new Promise(resolve => setTimeout(resolve, 2000))]);
    }
    if (p.ownerSession !== undefined && (typeof p.ownerSession !== 'string' || !p.ownerSession.length)) throw Error('Invalid ownerSession');
    if (method === 'schedule') return scheduler.call(p);
    if (method === 'ping')
        return { pid: process.pid, startToken: daemonIdentity, protocolVersion: 2, sessionOwnership: 1, schedules: 1, resourceSession: 1 };
    if (method === 'logs' || method === 'mirrorLogs') {
        let r = load(p.id);
        if (!r) return null;
        checkOwner(r, p.ownerSession);
        r = enriched(r);
        const indexSource = typeof p.source === 'string' && /^array-(\d+)-(stdout|stderr)$/.exec(p.source);
        if (indexSource && r.slurm && r.slurm.kind !== 'resource_session' && !r.sources?.some(source => source.id === p.source)) {
            const [, index, kind] = indexSource;
            if (r.slurm.arrayTaskId !== undefined && String(r.slurm.arrayTaskId) !== index) throw Error('Array index outside attached monitor');
            const attach = {...r.slurm, arrayTaskId: Number(index)};
            const discovered = discoverSources(await executeSlurm('discovery', [jobSelector(attach.jobId, attach.arrayTaskId)]), attach);
            const source = discovered.sources.find(source => source.kind === kind);
            if (!source) throw Error('Requested array log is unavailable');
            r = {...r, sources: [...(r.sources ?? []), {...source, id: p.source, label: p.source}]};
            // Resolve only the requested index. Do not subscribe it to automatic tailing.
        }
        if (r.outputFile !== path.join(root, 'tasks', p.id, 'output.log')) throw Error('Unsafe stored output path');
        return readSourceRange(r, p.source, p.offset, p.maxBytes, method === 'mirrorLogs' ? MIRROR_RANGE_LIMIT : undefined);
    }
    if (method === 'registerSources') {
        const r = load(p.id);
        if (p.capability !== r.capability) throw Error('Unauthorized');
        atomic(path.join(path.dirname(record(p.id)), 'sources.json'), validateSources(p.sources, r.cwd));
        return true;
    }
    if (method === 'slurmStatus') {
        const r = load(p.id);
        if (p.capability !== r.capability || !r.slurm) throw Error('Unauthorized');
        if (!accountingCache || Date.now() - accountingAt >= 25000 || (Number.isFinite(p.notBefore) && p.notBefore <= Date.now() && accountingAt < p.notBefore)) {
            const selectors = [...recordIndex.keys()].flatMap(id => {
                try { const task = indexedLoad(id); return task?.status === 'running' && task.slurm ? [jobSelector(task.slurm.jobId, task.slurm.arrayTaskId)] : []; } catch { return []; }
            });
            accountingAt = Date.now();
            const observedAt = accountingAt;
            accountingCache = executeSlurm('accounting', selectors).then(text => {
                const diagnostics = [];
                return {records: parseAccounting(text, message => { if (diagnostics.length < 32) diagnostics.push(message); }), observedAt, diagnostics};
            });
            accountingCache.catch(() => { accountingCache = undefined; });
        }
        const selector = jobSelector(r.slurm.jobId, r.slurm.arrayTaskId);
        const result = await accountingCache;
        return {...result, records: result.records.filter(row => row.id === selector || row.id.startsWith(selector + '_') || row.id.startsWith(selector + '+'))};
    }
    if (method === 'get') {
        const stored = load(p.id);
        if (!stored) return null;
        checkOwner(stored, p.ownerSession);
        return enriched(await get(p.id));
    }
    if (method === 'list') {
        if (!indexReady) throw Error('Record index warming; retry list shortly');
        const ids = [...recordIndex.keys()].sort();
        const offset = Number.isSafeInteger(p.offset) && p.offset >= 0 ? p.offset : 0;
        const records = [], diagnostics = [];
        for (const id of ids.slice(offset, offset + 50)) {
            try {
                const stored = indexedLoad(id);
                if (!stored) continue;
                if (p.ownerSession !== undefined && stored?.ownerSession !== p.ownerSession) continue;
                const value = stored.sources ? {...stored, sources:expand(stored.id, stored.sources, stored.cwd)} : stored;
                if (p.ownerSession !== undefined && value?.ownerSession !== p.ownerSession) continue;
                if (!value || value.id !== id || typeof value.cwd !== 'string' ||
                    typeof value.name !== 'string' || typeof value.command !== 'string' ||
                    !['running','completed','failed','killed'].includes(value.status) ||
                    !Number.isFinite(value.startedAt) ||
                    value.outputFile !== path.join(root,'tasks',id,'output.log') || !path.isAbsolute(value.cwd) ||
                    ['description','ownerSession','diagnostic'].some(key=>value[key]!==undefined&&typeof value[key]!=='string') ||
                    ['notifyOnCompletion','triggerOnCompletion'].some(key=>value[key]!==undefined&&typeof value[key]!=='boolean') ||
                    ['finishedAt','outputBytes'].some(key=>value[key]!==undefined&&!Number.isFinite(value[key])) ||
                    (value.exitCode!==undefined&&value.exitCode!==null&&!Number.isInteger(value.exitCode)) ||
                    (value.signal!==undefined&&value.signal!==null&&typeof value.signal!=='string')) throw Error('Malformed task record');
                if (!p.cwd || value.cwd === p.cwd) records.push(value.status === 'running'
                    ? {...value,diagnostic:[value.diagnostic,'unverified: stored running admission; supervisor reachability has not been verified'].filter(Boolean).join('; ')} : value);
            } catch (error) {
                diagnostics.push(p.ownerSession !== undefined ? {id:'unknown',message:'unreadable admission'} : {id,message:'unreadable admission: '+String(error.message).slice(0,512)});
            }
        }
        return {records,diagnostics,nextOffset:offset+50<ids.length?offset+50:null};
    }
    if (method === 'cancel') {
        checkOwner(load(p.id), p.ownerSession);
        const r = await get(p.id);
        if (r.status !== 'running')
            return r;
        try {
            return await rpc(endpoint(r.capability), 'cancel', { capability: r.capability });
        } catch {
            // Terminal publication precedes endpoint shutdown. A raced cancel
            // must return that durable outcome rather than a transport error.
            const latest = load(p.id);
            if (latest.status !== 'running') return latest;
            throw Error('SUPERVISOR_UNREACHABLE: cancellation not verified; preserve last running snapshot');
        }
    }
    if (method === 'start') {
        const target = record(p.id);
        if (p.sources !== undefined) p.sources = validateSources(p.sources, p.cwd);
        if (p.slurm !== undefined) {
            validateAttach(p.slurm);
            if (!p.ownerSession) throw Error('Slurm attach requires ownerSession');
            const key = monitorKey(p.slurm);
            if (!indexReady) throw Error('Record index warming; request not sent; retry after discovery');
            for (const id of recordIndex.keys()) {
                let existing;
                try { existing = indexedLoad(id); } catch { continue; }
                let existingKey;
                try { existingKey = existing?.slurm && monitorKey(existing.slurm); } catch { continue; }
                if (existing?.status === 'running' && existing.ownerSession === p.ownerSession && existingKey === key) {
                    try { return enriched(await get(id)); }
                    catch (error) {
                        if (!['ECONNREFUSED', 'ENOENT'].includes(error.code) || !await reconcile(existing)) throw error;
                    }
                }
            }
        }
        const { env: ignoredEnvironment, ...metadata } = p;
        if (Buffer.byteLength(JSON.stringify(metadata)) > 12000)
            throw Error('Task metadata exceeds 12000 byte limit');
        if (fs.existsSync(target)) {
            if (!load(p.id)) throw Error('Task admission exists (legacy); choose a new task ID; never replay');
            if (load(p.id).ownerSession !== p.ownerSession) throw Error('Session ownership mismatch');
            for (let attempt = 0; attempt < 40; attempt++) {
                try { return await get(p.id); }
                catch (error) {
                    if (Date.now() - load(p.id).startedAt > 2000 || !error.message.startsWith('SUPERVISOR_UNREACHABLE:')) throw error;
                }
                await new Promise(resolve => setTimeout(resolve, 25));
            }
            return get(p.id);
        }
        if ((p.windowsVerbatimArguments !== undefined && typeof p.windowsVerbatimArguments !== 'boolean') || typeof p.command !== 'string' || typeof p.name !== 'string' || !path.isAbsolute(p.cwd) || typeof p.shell !== 'string' || !Array.isArray(p.args) || !p.args.every(x => typeof x === 'string') || !p.env || typeof p.env !== 'object' || !Object.values(p.env).every(x => typeof x === 'string') || !Number.isSafeInteger(p.maxOutputBytes) || p.maxOutputBytes < 1 || !Number.isFinite(p.timeoutSeconds) || p.timeoutSeconds < 0)
            throw Error('Invalid start request');
        const dir = path.dirname(target);
        try {
            fs.mkdirSync(dir, { mode: 0o700 });
        }
        catch (e) {
            if (e.code === 'EEXIST')
                throw Error('Task admission exists; never replay');
            throw e;
        }
        const r = { notificationPolicy:p.notificationPolicy, scheduleId:p.scheduleId, runIndex:p.runIndex, recordVersion: 2, sources: p.sources, slurm: p.slurm, id: p.id, cwd: p.cwd, name: p.name, command: p.command, description: p.description, ownerSession: p.ownerSession, notifyOnCompletion: p.notifyOnCompletion, triggerOnCompletion: p.triggerOnCompletion, status: 'running', startedAt: Date.now(), outputFile: path.join(dir, 'output.log'), capability: crypto.randomBytes(32).toString('hex') };
        fs.closeSync(fs.openSync(r.outputFile, 'wx', 0o600));
        atomic(target, r);
        recordIndex.set(p.id, {value:r});
        const supervisorLog = fs.openSync(path.join(dir, 'supervisor.log'), 'a', 0o600);
        const c = spawn(process.execPath, [fileURLToPath(new URL('./supervisor.mjs', import.meta.url)), p.id], { windowsHide: true, env: { ...process.env, PI_BG_SERVICE_DIR: root }, detached: true, stdio: ['pipe', supervisorLog, supervisorLog] });
        fs.closeSync(supervisorLog);
        c.on('error', () => { });
        c.stdin.on('error', () => { });
        c.stdin.end(JSON.stringify({ cwd: p.cwd, shellExecutable: p.shell, shellArgs: p.args, windowsVerbatimArguments: p.windowsVerbatimArguments, environment: p.env, timeoutMs: p.timeoutSeconds * 1000, outputCapBytes: p.maxOutputBytes }));
        c.unref();
        for (let attempt = 0; attempt < 40; attempt++) {
            try { return await get(p.id); }
            catch (error) { if (!error.message.startsWith('SUPERVISOR_UNREACHABLE:')) throw error; }
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        return r;
    }
    throw Error('Unknown method');
}
const scheduler = createScheduler({root, atomic, privateDir, load:indexedLoad, start:p => handle('start', p)});
const service = server(handle);
// The OS socket bind arbitrates concurrent starters. Never unlink an endpoint
// based on failed health checks: another daemon may be starting.
const address = endpoint('daemon');
service.on('error', async (e) => {
    if (e.code !== 'EADDRINUSE')
        process.exit(1);
    for (let i = 0; i < 20; i++) {
        try {
            await rpc(address, 'ping', {});
            process.exit(0);
        }
        catch { }
        await new Promise(r => setTimeout(r, 100));
    }
    process.exit(1);
});
service.listen(address, () => {
    setInterval(() => { if (indexReady) scheduler.tick().catch(() => {}); }, 1000).unref();
    void refreshIndex().then(() => scheduler.tick()).catch(() => {});
    if (!address.startsWith('\0') && process.platform !== 'win32')
        fs.chmodSync(address, 0o600);
});
