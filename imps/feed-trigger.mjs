// When the dispatcher starts the feeder. It used to run only after the 3-hourly groom pass, so a queue that emptied at 10:05
// stayed empty until 12:07: in the week to 2026-12-03 no imp ran for 128 of 168 hours, 81 of them with nothing queued.
import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FEED_DEFAULTS } from './feed-lib.mjs';
import { configNumber } from './lib.mjs';
import { feedPaused } from './feed-tiers.mjs';

/** Pure: feed now? `ready` is what this cycle could run. One try an hour at most, held or not: a pass costs model calls. */
export function feedDue({ config = {}, ready, state = {}, now = Date.now(), env = process.env }) {
    if (config.feed !== true || env.IMPS_FEED === '0' || feedPaused({ config, env }).paused) return false; // paused: feed-tiers.mjs
    if (ready >= configNumber(config, 'feedBelow', FEED_DEFAULTS.below)) return false;
    const today = new Date(now).toISOString().slice(0, 10);
    if ((state.fed || []).filter((f) => String(f.at).startsWith(today)).length >= configNumber(config, 'feedDailyCap', FEED_DEFAULTS.dailyCap)) return false;
    const last = Date.parse(state.triedAt || '');
    return !(now - last < configNumber(config, 'feedEveryMinutes', FEED_DEFAULTS.everyMinutes) * 60_000);
}

/**
 * Start feed.mjs on its own when it is due, and return its pid (null otherwise). Detached: a pass takes minutes, and waiting
 * for it would hold the dispatch lock. feed.lock keeps it to one at a time, and the next 5-minute tick runs what it files.
 */
export function startFeeder({ home, here, config, ready, env = process.env, spawnFn = spawn }) {
    let fd;
    try {
        let state = {};
        try { state = JSON.parse(readFileSync(join(home, 'feed.json'), 'utf8')); } catch { /* never fed */ }
        if (!feedDue({ config, ready, state, env })) return null;
        fd = openSync(join(home, 'feed.log'), 'a');
        const child = spawnFn(process.execPath, [join(here, 'feed.mjs')], { cwd: home, detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
        child.on('error', () => { /* the next cycle tries again */ });
        child.unref();
        return child.pid ?? null;
    } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}
