// dispatch.mjs's child processes and run ledger: spawn an imp (or sibling script), kill its tree, read runs.jsonl.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HERE, HOME, HOME_CONFIG, log } from './dispatch-ctx.mjs';
import { stepTimeoutMs, watchStep } from './dispatch-quiet.mjs';

export function killWorkerTree(w) {
    try {
        if (process.platform === 'win32' && w.pid) spawnSync('taskkill', ['/F', '/T', '/PID', String(w.pid)], { windowsHide: true, timeout: 8000, stdio: 'ignore' });
        else if (w.pid) { try { process.kill(-w.pid, 'SIGKILL'); } catch { w.kill('SIGKILL'); } }
    } catch { try { w.kill('SIGKILL'); } catch { /* already gone */ } }
}

const IMP = join(HERE, 'imp.mjs');
export const liveWorkers = new Set();
export const node = (args, script) => new Promise((done) => {
    const p = spawn(process.execPath, script ? [join(HERE, script), ...args.slice(1)] : [IMP, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    liveWorkers.add(p);
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    // A sibling-script step is time-boxed (dispatch-quiet.mjs) so one stuck step cannot hold the cycle lock; its duration is logged when slow.
    const step = watchStep(p, { script, limit: stepTimeoutMs(script, process.env, HOME_CONFIG), kill: killWorkerTree, emit: log });
    p.on('close', (code) => { liveWorkers.delete(p); done(step.finish(code, out)); });
});
// The ledger is read fresh each time it is needed: a fix round appended rows
// while this cycle was running. A missing file is an empty ledger, not a crash.
export function readLedger() {
    try {
        return readFileSync(join(HOME, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
        return [];
    }
}
export const ledgerRow = (id) => readLedger().find((r) => r.id === id);
