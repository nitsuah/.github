// Is a fix round working in this repository right now? The detached sweeps (dispatch-sweeper.mjs) run beside the dispatch
// cycle and hold each repo they fix in the sweep lock; nothing may merge or close a PR there until the round ends.
import { homedir, hostname, uptime } from 'node:os';
import { join } from 'node:path';
import { lockBusyRepos, lockIsStale } from './claims.mjs';
import { readLock } from './locks.mjs';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const name = (repo) => String(repo).split('/').pop().toLowerCase();

export function fixRoundHolds(repo, env = process.env) {
    try {
        const st = readLock(join(env.IMPS_HOME || join(homedir(), '.imps'), 'dispatch-sweep.lock'));
        if (!st || lockIsStale({ text: st.text, mtimeMs: st.mtimeMs, bootTimeMs: Date.now() - uptime() * 1000, host: hostname(), alive })) return false;
        return lockBusyRepos(st.text).some((r) => name(r) === name(repo));
    } catch {
        return false;
    }
}
