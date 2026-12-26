// warlock's swarm and worker topology checks (.github#873). Reads local state only, never mutates.
// Each returns [{ name, ok, detail }]. A machine that never ran either one passes: both are opt-in.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const SWARM_STALE_MS = 4 * 3600_000; // swarm.mjs takes over a lock older than this

const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
const isJson = (text) => { try { JSON.parse(text); return true; } catch { return false; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const row = (name, ok, detail) => ({ name, ok, detail });

export function swarmChecks(home, { now = Date.now(), pidAlive = alive } = {}) {
    const dir = join(home, 'swarm');
    const lockFile = join(home, 'swarm.lock');
    if (!existsSync(dir) && !existsSync(lockFile)) return [row('swarm topology', true, 'not set up on this machine')];
    const out = [];
    // One stat, so a cycle that ends while this runs reads as idle instead of throwing.
    const stat = statSync(lockFile, { throwIfNoEntry: false });
    if (!stat) out.push(row('swarm lock', true, 'idle'));
    else {
        let lock = null;
        try { lock = JSON.parse(readFileSync(lockFile, 'utf8')); } catch { /* unreadable counts as stale */ }
        const held = Boolean(lock) && now - stat.mtimeMs <= SWARM_STALE_MS && pidAlive(lock.pid);
        out.push(row('swarm lock', held, held ? `held by pid ${lock.pid} (a cycle is running)` : `stale: its cycle died; delete ${lockFile}`));
    }
    for (const name of ['LEAD.md', 'QUEUE.md']) {
        const ok = existsSync(join(dir, name));
        out.push(row(`swarm ${name}`, ok, ok ? 'present' : `missing from ${dir}`));
    }
    const bad = (read(join(dir, 'ledger.jsonl')) || '').split('\n').filter((l) => l.trim() && !isJson(l)).length;
    out.push(row('swarm ledger readable', !bad, bad ? `${bad} unparseable line(s) in ${join(dir, 'ledger.jsonl')}` : 'ok'));
    return out;
}

export function workerChecks(vulnDir) {
    if (!vulnDir) return [row('vuln worker topology', true, 'not set up on this machine')];
    const runs = join(vulnDir, 'runs');
    if (!existsSync(runs)) return [row('vuln runs dir', true, 'no runs yet')];
    return ['queue.json', 'hints.json'].map((name) => {
        const text = read(join(runs, name));
        const ok = text === null || isJson(text);
        return row(`vuln ${name}`, ok, text === null ? 'none yet' : ok ? 'ok' : `unparseable: ${join(runs, name)}`);
    });
}
