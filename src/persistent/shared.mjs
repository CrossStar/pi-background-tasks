import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
export const MAX_FRAME = 1048576;
/**
 * Fail closed before forwarding a resource_session admission to a daemon whose ping lacks
 * `resourceSession: 1`: such a daemon launches its own older supervisor, which would silently
 * monitor the attachment as a plain Slurm job. Never restarts or replays anything.
 */
export function requireMonitorCapability(capabilities, attach) {
    if (attach?.kind !== 'resource_session' || capabilities?.resourceSession === 1) return;
    const pid = Number.isInteger(capabilities?.pid) ? ` (pid ${capabilities.pid})` : '';
    throw Error(`RESOURCE_SESSION_UNSUPPORTED: the running persistent background-task daemon${pid} predates resource_session monitors; its supervisor would treat this attachment as a plain Slurm monitor. Upgrade the daemon: stop only that daemon process${pid ? ` (kill ${capabilities.pid})` : ''}; its supervisors and running tasks keep running, and the next request starts the current runtime's daemon. Then retry. Request not sent; no restart or replay performed.`);
}
export function serviceRoot() {
    return path.resolve(process.env.PI_BG_SERVICE_DIR || path.join(os.homedir(), '.pi/background-tasks'));
}
export const root = serviceRoot();
export const DAEMON_KEY = 'daemon';
export function privateDir(directory) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()))
        throw Error('Unsafe service directory');
    fs.chmodSync(directory, 0o700);
}
const tokenCache = new Map();
function token(directory) {
    if (tokenCache.has(directory)) return tokenCache.get(directory);
    privateDir(directory);
    const target = path.join(directory, 'auth');
    if (!fs.existsSync(target)) {
        const temporary = target + '.' + crypto.randomUUID();
        fs.writeFileSync(temporary, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
        try {
            fs.linkSync(temporary, target);
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
        }
        finally {
            fs.unlinkSync(temporary);
        }
    }
    const value = fs.readFileSync(target, 'utf8');
    tokenCache.set(directory, value);
    return value;
}
export function endpoint(key, directory = root) {
    const hash = crypto.createHash('sha256').update(directory + token(directory) + key).digest('hex').slice(0, 32);
    if (process.platform === 'win32')
        return `\\\\.\\pipe\\pi-bg-${hash}`;
    return process.platform === 'linux' ? '\0pi-bg-' + hash : path.join(directory, hash + '.sock');
}
export function atomic(target, value) {
    const temporary = target + '.' + crypto.randomUUID();
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
        fs.writeFileSync(fd, JSON.stringify(value));
        fs.fsyncSync(fd);
    }
    finally {
        fs.closeSync(fd);
    }
    fs.renameSync(temporary, target);
    if (process.platform !== 'win32') {
        const parent = fs.openSync(path.dirname(target), 'r');
        try {
            fs.fsyncSync(parent);
        }
        finally {
            fs.closeSync(parent);
        }
    }
}
function frame(value) {
    const data = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(data) > MAX_FRAME)
        throw Error('RPC frame exceeds limit');
    return data;
}
export function rpc(address, method, params, directory = root, version = 2, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        let outgoing;
        try {
            outgoing = frame({ version, token: token(directory), method, params });
        }
        catch (error) {
            reject(error);
            return;
        }
        const socket = net.connect(address);
        let text = '';
        socket.setTimeout(timeoutMs, () => socket.destroy(Error('RPC timeout')));
        socket.on('error', reject);
        socket.on('close', () => reject(Error('RPC disconnected')));
        socket.on('connect', () => socket.write(outgoing));
        socket.on('data', data => {
            text += data;
            if (Buffer.byteLength(text) > MAX_FRAME)
                return socket.destroy(Error('RPC too large'));
            if (!text.includes('\n'))
                return;
            try {
                const response = JSON.parse(text.split('\n')[0]);
                if (response.error)
                    reject(Error(response.error));
                else
                    resolve(response.result);
            }
            catch (error) {
                reject(error);
            }
            socket.destroy();
        });
    });
}
export function server(handler) {
    return net.createServer(socket => {
        let text = '';
        socket.setTimeout(5000, () => socket.destroy());
        socket.on('error', () => { });
        socket.on('data', async (data) => {
            text += data;
            if (Buffer.byteLength(text) > MAX_FRAME)
                return socket.destroy();
            if (!text.includes('\n'))
                return;
            socket.removeAllListeners('data');
            try {
                const request = JSON.parse(text.split('\n')[0]);
                if (request.token !== token(root) || request.version !== 2)
                    throw Error('Unauthorized or unsupported protocol');
                socket.end(frame({ result: await handler(request.method, request.params) }));
            }
            catch (error) {
                socket.end(frame({ error: String(error.message) }));
            }
        });
    });
}
export function record(id) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id))
        throw Error('Invalid task id');
    return path.join(root, 'tasks', id, 'record.json');
}
export function load(id) {
    const value = JSON.parse(fs.readFileSync(record(id), 'utf8'));
    if (value && typeof value === 'object' && !Object.hasOwn(value, 'recordVersion')) return null;
    if (value?.recordVersion !== 2) throw Error('Unsupported task record version');
    return value;
}

// Only an authenticated v1 handshake authorizes considering daemon replacement.
export async function replaceLegacyDaemon(directory, originalError) {
    if (originalError?.message !== 'Unauthorized or unsupported protocol') throw originalError;
    const fail = detail => Error(`Cannot safely replace legacy daemon: ${detail}. Stop only the daemon for ${directory} manually, retaining supervisors, then retry.`);
    if (process.platform !== 'linux') throw fail('automatic identification requires Linux /proc');
    const lock = path.join(directory, 'daemon-upgrade.lock');
    let acquired = false;
    for (let i = 0; i < 100; i++) {
        try { fs.mkdirSync(lock, {mode: 0o700}); acquired = true; break; }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!acquired) throw fail('upgrade lock is busy; inspect/remove a stale daemon-upgrade.lock');
    try {
        const address = endpoint('daemon', directory);
        try { await rpc(address, 'ping', {}, directory); return; }
        catch (error) {
            if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) return;
            if (error.message !== 'Unauthorized or unsupported protocol') throw error;
        }
        let identity;
        try { identity = await rpc(address, 'ping', {}, directory, 1); }
        catch { throw fail('authenticated protocol-1 ping failed'); }
        if (identity?.protocolVersion !== 1 || !Number.isSafeInteger(identity.pid) || identity.pid <= 1 || typeof identity.startToken !== 'string') throw fail('invalid protocol-1 identity');
        const proc = `/proc/${identity.pid}`;
        function identify() {
            try {
                if (fs.statSync(proc).uid !== process.getuid()) throw Error('foreign user');
                const argv = fs.readFileSync(proc + '/cmdline', 'utf8').split('\0');
                if (!argv[1] || path.basename(argv[1]) !== 'daemon.mjs') throw Error('not a daemon entrypoint');
                const env = Object.fromEntries(fs.readFileSync(proc + '/environ', 'utf8').split('\0').filter(Boolean).map(item => { const i = item.indexOf('='); return [item.slice(0, i), item.slice(i + 1)]; }));
                const cwd = fs.readlinkSync(proc + '/cwd');
                const serving = env.PI_BG_SERVICE_DIR ? path.resolve(cwd, env.PI_BG_SERVICE_DIR) : path.join(env.HOME || os.homedir(), '.pi/background-tasks');
                if (path.resolve(serving) !== path.resolve(directory)) throw Error('different service root');
                return fs.readFileSync(proc + '/stat', 'utf8').split(') ').slice(1).join(') ').split(' ')[19];
            } catch (error) { throw fail(`PID ${identity.pid} cannot be identified (${error.message})`); }
        }
        const birth = identify();
        const again = await rpc(address, 'ping', {}, directory, 1);
        if (again.pid !== identity.pid || again.startToken !== identity.startToken || identify() !== birth) throw fail('daemon identity changed');
        process.kill(identity.pid, 'SIGTERM');
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
            try { await rpc(address, 'ping', {}, directory); return; }
            catch (error) { if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) return; }
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw fail('daemon did not release its endpoint after SIGTERM');
    } finally { fs.rmdirSync(lock); }
}

export const TAIL_BYTES = 2 * 1024 * 1024;
export function capturedOutputLimit(cap) { return cap + Math.min(cap, TAIL_BYTES) + 4096; }
const readableSize = bytes => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)}MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
/** Output volume never stops a process: the head is kept verbatim, later bytes feed a
 * bounded ring whose snapshot is published to `file` and appended at finish. Failure to
 * publish the tail is a diagnostic only; it never propagates to the task. */
export function createOutputCapture(cap, file, write) {
    const ring = Buffer.alloc(Math.min(cap, TAIL_BYTES));
    let position = 0, retained = 0, total = 0, head = 0, lastPersist = 0, noticed = false, dirty = false, timer, tailError;
    function tail() { return retained < ring.length ? ring.subarray(0, retained) : Buffer.concat([ring.subarray(position), ring.subarray(0, position)]); }
    function persist() {
        clearTimeout(timer); timer = undefined; dirty = false; lastPersist = Date.now();
        try {
            fs.writeFileSync(file + '.tmp', tail(), {mode: 0o600});
            fs.renameSync(file + '.tmp', file);
            tailError = undefined;
        } catch (error) { tailError = String(error?.message ?? error); }
    }
    return {
        get truncated() { return noticed; },
        get tailError() { return tailError; },
        get diagnostic() { return noticed ? `output truncated: head ${readableSize(head)}, ${readableSize(Math.max(0, total - head - retained))} omitted, tail ${readableSize(retained)}${tailError ? `; tail file not updated: ${tailError.slice(0, 200)}` : ''}` : undefined; },
        output(data) {
            total += data.length;
            const part = data.subarray(0, Math.max(0, cap - head));
            if (part.length) { write(part); head += part.length; }
            let rest = data.subarray(part.length);
            if (!rest.length) return;
            if (!noticed) { noticed = true; write(Buffer.from(`\n[background task notice: output exceeded ${readableSize(cap)}; further output omitted from this file; process kept running; live tail: source "tail"]\n`)); }
            if (rest.length >= ring.length) { rest = rest.subarray(rest.length - ring.length); ring.set(rest); position = 0; retained = ring.length; }
            else { const first = Math.min(rest.length, ring.length - position); ring.set(rest.subarray(0, first), position); ring.set(rest.subarray(first), 0); position = (position + rest.length) % ring.length; retained = Math.min(ring.length, retained + rest.length); }
            dirty = true;
            const wait = 2000 - (Date.now() - lastPersist);
            if (wait <= 0) persist();
            // A quiet producer must not leave the published tail stale.
            else if (!timer) { timer = setTimeout(() => { if (dirty) persist(); }, wait); timer.unref?.(); }
        },
        finish() {
            clearTimeout(timer); timer = undefined;
            if (!noticed) return;
            persist();
            write(Buffer.from(`[background task notice: ${readableSize(Math.max(0, total - head - retained))} omitted]\n`));
            const bytes = tail(); write(bytes);
            if (bytes[bytes.length - 1] !== 10) write(Buffer.from('\n'));
        },
    };
}
