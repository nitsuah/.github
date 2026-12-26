// How many imps this machine can run at once, from its own memory and CPU, so a 64 GB desktop is not held to a laptop's
// number and a full laptop is not pushed over. An explicit `concurrency` in ~/.imps/config.json still wins.
// A lane is one `claude -p` plus one test container: about 3 GB and 2 CPU threads.
import { spawnSync } from 'node:child_process';
import { cpus, freemem, totalmem } from 'node:os';
import { DEFAULTS } from './defaults.mjs';
import { configNumber } from './lib.mjs';

const MB = 1024 * 1024;
export const hardware = () => ({ totalMb: totalmem() / MB, freeMb: freemem() / MB, threads: cpus().length });

/** The most lanes this hardware carries: 2 to 14 (more than that only waits, since one repo takes one imp at a time). */
export const hardwareLanes = ({ totalMb, threads }) => Math.max(2, Math.min(14, Math.floor(Math.min(totalMb / 1024 / 3, threads / 2))));

/** { base, burst } for floatConcurrency. Under 1.5 GB free the machine is already swapping: half the lanes, under 700 MB one. */
export function machineLanes(config = {}, hw = hardware()) {
    let max = hardwareLanes(hw);
    let base = Math.min(DEFAULTS.concurrency, max);
    if (config.concurrency !== undefined) {
        base = configNumber(config, 'concurrency', DEFAULTS.concurrency);
        max = base + configNumber(config, 'concurrencyBurst', DEFAULTS.concurrencyBurst);
    }
    if (hw.freeMb < 700) max = 1; else if (hw.freeMb < 1500) max = Math.ceil(max / 2);
    base = Math.min(base, max);
    return { base, burst: max - base };
}

/** Repos the feeder plans at once. A planner is one read-only `claude -p` with no test container (about 400 MB), so it needs less than an imp's lane. */
export function feedLanes(config = {}, hw = hardware()) {
    if (config.feedLanes !== undefined) return Math.max(1, configNumber(config, 'feedLanes', 1));
    if (hw.freeMb < 700) return 1;
    return hw.freeMb < 1500 ? 2 : Math.min(6, Math.max(2, Math.floor(hw.freeMb / 1000)));
}

/** Issues one cycle may pick: at least one for every lane. */
export const cyclePicks = (config = {}, hw = hardware()) => Math.max(DEFAULTS.max, config.concurrency === undefined ? hardwareLanes(hw) : 0);

/**
 * Docker's Linux VM keeps every file it ever read as cache and does not hand it back while it is busy: on 2026-12-25 it held
 * 5 GB of cache on a 16 GB laptop with 1 GB free. Dropping clean cache loses nothing. Windows only; true when it ran.
 */
export function reclaimDockerCache({ freeMb = hardware().freeMb, platform = process.platform, env = process.env, run = spawnSync } = {}) {
    if (platform !== 'win32' || env.IMPS_RECLAIM === '0' || freeMb >= 2500) return false;
    return run('wsl', ['-d', 'docker-desktop', '-u', 'root', 'sh', '-c', 'echo 1 > /proc/sys/vm/drop_caches'], { windowsHide: true, timeout: 20_000 }).status === 0;
}
