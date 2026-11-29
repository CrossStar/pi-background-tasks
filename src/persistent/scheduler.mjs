import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { nextCronTime, validateCron } from './cron.mjs';

// A claim is committed before admission. Recovery never submits a claimed run.
export function createScheduler({ root, atomic, privateDir, load, start, now = Date.now }) {
    const base = path.join(root, 'schedules');
    privateDir(base);
    const file = id => {
        if (typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id)) throw Error('Invalid schedule ID');
        return path.join(base, id, 'definition.json');
    };
    const read = id => JSON.parse(fs.readFileSync(file(id), 'utf8'));
    const save = s => atomic(file(s.id), s);
    const reconciliationDiagnostics = new Map();
    const loadOptional = id => { try { return load(id); } catch (e) { if (e.code === 'ENOENT') return undefined; throw e; } };
    let diagnostics = [];
    const all = () => { diagnostics = []; return fs.readdirSync(base).flatMap(id => { try { return [read(id)]; } catch { if (diagnostics.length < 20) diagnostics.push('Unreadable schedule definition'); return []; } }); };
    const event = (s, type, detail = {}) => {
        const target = path.join(base, s.id, 'events.json');
        let events = [];
        try { events = JSON.parse(fs.readFileSync(target, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        atomic(target, [...events.slice(-99), {at:now(), type, ...detail}]);
    };
    const historyFile = s => path.join(base, s.id, 'history.json');
    const history = s => { try { return JSON.parse(fs.readFileSync(historyFile(s), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
    const owner = (s, p) => { if (!p.ownerSession || p.ownerSession !== s.ownerSession) throw Error('Session ownership mismatch'); };
    const publicValue = s => { const { launch, ...value } = s; let events = []; try { events = JSON.parse(fs.readFileSync(path.join(base,s.id,'events.json'),'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; } return {...value, runs: history(s).slice(-20), events}; };
    let queue = Promise.resolve();
    const serialize = fn => { const result = queue.then(fn); queue = result.catch(() => {}); return result; };
    async function run(s) {
        const runs = history(s);
        if (runs.some(r => !r.finishedAt)) { event(s,'overlap'); return { skipped: 'overlap' }; }
        const runIndex = s.runIndex + 1;
        const id = `${s.id}-${runIndex}`;
        const run = {id, scheduleId:s.id, runIndex, claimedAt:now()};
        // Increment before claim; a crash may skip an index, never reuse one.
        s.runIndex = runIndex;
        save(s);
        // Retention only removes verified terminal admissions belonging to this schedule.
        for (const old of runs.slice(0, Math.max(0,runs.length-19))) {
            const task = loadOptional(old.id);
            if (old.finishedAt && task?.scheduleId === s.id && task.status !== 'running') fs.rmSync(path.join(root,'tasks',old.id),{recursive:true,force:true});
        }
        atomic(historyFile(s), [...runs.slice(-19), run]);
        event(s,'claimed',{taskId:id,runIndex});
        try { await start({...s.launch, env:{...process.env}, id, scheduleId:s.id, runIndex, ownerSession:s.ownerSession, notificationPolicy:'failure', notifyOnCompletion:true, triggerOnCompletion:false}); event(s,'admitted',{taskId:id}); }
        catch (e) { run.diagnostic = String(e.message).slice(0,512); atomic(historyFile(s), [...runs.slice(-19),run]); event(s,'start_error',{taskId:id,diagnostic:run.diagnostic}); }
        return run;
    }
    async function tick() {
        for (const s of all()) {
            try {
            const runs = history(s);
            let changed = false;
            for (const r of runs) {
                if (r.finishedAt) continue;
                const task = loadOptional(r.id);
                if (task?.status === 'running') continue;
                // Existing admission directories may contain a supervisor launch claim.
                // Protect them even if no readable record is available.
                if (!task && fs.existsSync(path.join(root,'tasks',r.id))) continue;
                r.finishedAt = task?.finishedAt ?? now(); r.status = task?.status ?? 'abandoned';
                event(s,r.status,{taskId:r.id});
                s.failureStreak = task?.status === 'completed' ? 0 : s.failureStreak + 1;
                if (s.failureStreak >= 5) s.paused = true;
                changed = true;
            }
            if (changed) { atomic(historyFile(s), runs); save(s); }
            reconciliationDiagnostics.delete(s.id);
            if (s.deleted || s.paused || s.nextTrigger > now()) continue;
            // runOnce misfires coalesce all elapsed slots to one occurrence.
            s.nextTrigger = nextCronTime(s.cron, now(), s.timezone); save(s);
            await run(s);
            } catch { reconciliationDiagnostics.set(s.id, 'Schedule reconciliation failed'); }
        }
    }
    async function call(p) {
        if (!p.ownerSession) throw Error('Schedules require ownerSession');
        if (p.action === 'list') { const records = all().filter(s => !s.deleted && s.ownerSession === p.ownerSession && (!p.cwd || p.cwd === s.cwd)).flatMap(s => { try { return [publicValue(s)]; } catch { diagnostics.push('Unreadable schedule state'); return []; } }); return {records,diagnostics:[...diagnostics, ...records.filter(s => reconciliationDiagnostics.has(s.id)).map(s => ({scheduleId:s.id,message:reconciliationDiagnostics.get(s.id)}))].slice(0,20)}; }
        if (p.action === 'create') {
            if (p.isAgent || p.launch?.isAgent || p.launch?.slurm) throw Error('Schedules support ordinary shell only');
            const timezone = p.timezone ?? 'UTC'; validateCron(p.cron, timezone);
            const {env: ignoredEnvironment, ...launch} = p.launch ?? {};
            if (typeof launch.cwd !== 'string' || !path.isAbsolute(launch.cwd) || typeof launch.name !== 'string' || !launch.name.trim() || typeof launch.command !== 'string' || !launch.command.trim() || typeof launch.shell !== 'string' || !launch.shell.trim() || !Array.isArray(launch.args) || !launch.args.every(a=>typeof a==='string')) throw Error('Invalid schedule launch');
            launch.timeoutSeconds ??= 0; launch.maxOutputBytes ??= 20971520;
            if (!Number.isFinite(launch.timeoutSeconds) || launch.timeoutSeconds < 0 || !Number.isSafeInteger(launch.maxOutputBytes) || launch.maxOutputBytes < 1) throw Error('Invalid schedule limits');
            if (all().filter(s => !s.deleted && s.cwd === launch.cwd).length >= 32) throw Error('Schedule limit: 32 per cwd');
            const s = {id:crypto.randomUUID(), ownerSession:p.ownerSession, cwd:launch.cwd, name:launch.name, cron:p.cron, timezone, launch, runIndex:0, failureStreak:0, paused:false, nextTrigger:nextCronTime(p.cron, now(), timezone)};
            privateDir(path.dirname(file(s.id))); save(s); event(s,'created'); return publicValue(s);
        }
        const s = read(p.scheduleId); owner(s,p);
        if (p.action === 'get') return publicValue(s);
        if (p.action === 'pause') s.paused = true;
        else if (p.action === 'resume') { s.paused=false; s.failureStreak=0; s.nextTrigger=nextCronTime(s.cron, now(), s.timezone); }
        else if (p.action === 'delete') { s.deleted=true; s.paused=true; }
        else if (p.action === 'run_now') { if (s.deleted) throw Error('Schedule deleted'); return run(s); }
        else throw Error('Unknown schedule action');
        save(s); event(s,p.action); return publicValue(s);
    }
    return {call:p=>serialize(()=>call(p)), tick:()=>serialize(tick)};
}
