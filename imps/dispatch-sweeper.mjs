// The main cycle's PR sweeps (fix rounds and bugbot) run in a process of their own, so picking does not wait for a review or
// a fix round: 316 cycles were skipped from 2026-12-20 because one still held the cycle lock (#1110). It is this dispatcher
// started with --sweep, which takes only the sweep lock (dispatch-lock.mjs). IMPS_SWEEP_DETACHED=0, or "sweepDetached": false
// in config.json, runs them inside the cycle as before.
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';

/** May the sweeps outlive the cycle? A systemd service kills its children when it ends, so there only when asked for. Pure. */
export function sweepsDetachable(env = process.env, config = {}) {
    if (env.IMPS_SWEEP_DETACHED === '0' || config.sweepDetached === false) return false;
    return env.IMPS_SWEEP_DETACHED === '1' || !env.INVOCATION_ID;
}

/**
 * Start `dispatch.mjs --sweep <mode>` ('full', or 'tail' for bugbot alone) and return its pid; null means run them inline.
 * Its output goes to sweep.log under `home`.
 */
export function startSweeps({ home, here, mode, args = process.argv.slice(2), config = {}, env = process.env, spawnFn = spawn }) {
    if (!sweepsDetachable(env, config)) return null;
    let fd;
    try {
        fd = openSync(join(home, 'sweep.log'), 'a');
        const child = spawnFn(process.execPath, [join(here, 'dispatch.mjs'), ...args, '--sweep', mode], { env, detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
        child.on('error', () => { /* the next cycle tries again */ });
        child.unref();
        return child.pid ?? null;
    } catch {
        return null;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}
