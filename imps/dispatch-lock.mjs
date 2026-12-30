// dispatch.mjs's cycle locks: takes the main, overflow or sweep lock on import (or exits), and tracks busy repos.
// Moved out of dispatch.mjs unchanged. Importing it takes a lock, so only dispatch.mjs and its modules do, and
// dispatch.mjs imports it after the modules it used to run before this code.

import { existsSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { readLock, lockOwnedBy, acquireLock, releaseLock, writeLockAtomic } from './locks.mjs';
import { hostname, uptime } from 'node:os';
import { join } from 'node:path';
import { overflowWasEmpty, overflowBackedOff, sweepTickOn, configNumber, lockIsStale, mayOverflow, lockBusyRepos } from './lib.mjs';
import { DEFAULTS } from './defaults.mjs';
import { roleOn } from './roles.mjs';
import { HOME, HOME_CONFIG, loadHomeConfig, o, dry, LOG, log } from './dispatch-ctx.mjs';

// ── one cycle at a time ───────────────────────────────────────────────────
// A crash or a reboot skips the exit handler, and a lock nobody can clear then
// blocks every tick for three hours. Staleness is decided from the lock's own
// contents — dead pid, or written before this boot — with age as the backstop (#68).
export const LOCK = join(HOME, 'dispatch.lock');
export const keeper = roleOn('warlocks', HOME_CONFIG); // files issues and PRs of its own: one machine only, or every one files the same
export const alive = (pid) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM'; // exists, owned by someone else
    }
};
export const OVERFLOW_LOCK = join(HOME, 'dispatch-overflow.lock');
// The lock protocol (exclusive create, guarded stale takeover, owner-only release, atomic updates) lives in
// locks.mjs, where it is tested against a temp directory.
export const lockState = readLock;
export const stalenessOf = (st) => lockIsStale({
    text: st.text,
    mtimeMs: st.mtimeMs,
    now: Date.now(),
    bootTimeMs: Date.now() - uptime() * 1000,
    host: hostname(),
    alive,
    maxAgeMs: DEFAULTS.lockMaxAgeMs,
});
/** Why a lock file is stale, null when it is live, 'gone' when it no longer exists. */
export const staleness = (file) => {
    const st = lockState(file);
    return st ? stalenessOf(st) : 'gone';
};
export const lockInfo = { pid: process.pid, host: hostname(), startedAt: new Date().toISOString() };
/** Take `file` if it is free or stale. Returns true when this process now holds it (always, in a dry run). */
export const acquire = (file, info) => dry || acquireLock(file, info, stalenessOf, {
    onCleared: (why, st) => log({ event: 'lock-cleared', lock: file === LOCK ? 'main' : file === SWEEP_LOCK ? 'sweep' : 'overflow', reason: why, text: st.text.slice(0, 200) }),
});
// An overflow cycle only picks and runs new issues, in repos the main cycle is not touching. It skips the
// sweeps, hygiene, RSI and heartbeat: the main cycle owns those, and running them twice at once would race.
export let overflow = false;
export const SWEEP_LOCK = join(HOME, 'dispatch-sweep.lock');
export let sweepOnly = false;
// --sweep: the sweeps a main cycle handed off (dispatch-sweeper.mjs). It never takes a cycle lock.
if (o.sweep) {
    if (!acquire(SWEEP_LOCK, { ...lockInfo, sweep: true })) {
        log({ event: 'skip', reason: 'the PR sweeps are already running' });
        process.exit(0);
    }
    sweepOnly = true;
} else if (!acquire(LOCK, lockInfo)) {
    const main = lockState(LOCK);
    const overflowAfterMs = Number(loadHomeConfig().overflowAfterMs ?? DEFAULTS.overflowAfterMs);
    const tail = tailText(LOG, 64 * 1024).split(/\r?\n/);
    const ok = !!main && process.env.IMPS_OVERFLOW !== '0' && !o.only && !overflowWasEmpty(tail) && !overflowBackedOff(tail, Date.now(), configNumber(loadHomeConfig(), 'overflowEmptyCycles', 3), configNumber(loadHomeConfig(), 'overflowBackoffMs', 30 * 60_000)) && mayOverflow({
        mainText: main.text,
        mainMtimeMs: main.mtimeMs,
        overflow: existsSync(OVERFLOW_LOCK) ? OVERFLOW_LOCK : null,
        now: Date.now(),
        overflowAfterMs,
        staleCheck: (file) => { try { return staleness(file); } catch { return 'unreadable'; } },
    });
    if (ok && acquire(OVERFLOW_LOCK, { ...lockInfo, overflow: true })) overflow = true;
    // Sweep tick: fix sweep + bugbot ran only when a main cycle started, so fix-loop PRs took a median 71 min to
    // merge vs 9.5 (study 2026-12-01). A tick that cannot run a cycle still answers review, red CI and CR stalls.
    else if (sweepTickOn(HOME_CONFIG, process.env) && !o.only && acquire(SWEEP_LOCK, { ...lockInfo, sweep: true })) sweepOnly = true;
    else {
        log({ event: 'skip', reason: main ? 'previous cycle still running (lock < 3h old)' : 'lock contention' });
        process.exit(0);
    }
}
export const MY_LOCK = sweepOnly ? SWEEP_LOCK : overflow ? OVERFLOW_LOCK : LOCK;
export const myInfo = { ...lockInfo, ...(overflow ? { overflow: true } : {}), ...(sweepOnly ? { sweep: true } : {}) };
// Release only a lock this process still owns: never one another cycle took over after ours went stale.
export const unlock = () => { if (!dry) releaseLock(MY_LOCK, lockInfo); };
process.on('exit', unlock);
// The main cycle holds the sweep lock only around its PR sweeps; never leave it behind on an early exit.
process.on('exit', () => { if (!dry && MY_LOCK !== SWEEP_LOCK) try { releaseLock(SWEEP_LOCK, lockInfo); } catch { /* not ours */ } });
if (overflow) log({ event: 'overflow-start', mainBusy: lockBusyRepos(lockState(LOCK)?.text || '') });
if (sweepOnly) log({ event: 'sweep-tick-start' });
/**
 * Record which repos this cycle is working in (imps and fix rounds), so the other cycle leaves them alone,
 * and which issues it has picked but not started, so both cycles count them against the daily cap.
 */
export let myBusy = [];
export let myPicks = [];
// Atomic (temp file + rename): the other cycle must never read a truncated lock as an empty busy list.
export const writeMine = () => { if (!dry && lockOwnedBy(MY_LOCK, lockInfo)) writeLockAtomic(MY_LOCK, { ...myInfo, busy: myBusy, picks: myPicks }); };
export const markBusy = (repos) => { myBusy = repos; writeMine(); };
export const markPicks = (picks) => { myPicks = picks; writeMine(); };
export const otherLock = () => {
    const other = overflow ? LOCK : OVERFLOW_LOCK;
    try {
        const st = lockState(other);
        return st && !stalenessOf(st) ? st.text : '';
    } catch {
        return '';
    }
};
/** Repos the other cycle (main or overflow) or a sweep tick is working in right now. */
export const liveLockText = (file) => {
    try {
        const st = lockState(file);
        return st && !stalenessOf(st) ? st.text : '';
    } catch {
        return '';
    }
};
export const otherBusy = () => [...new Set([LOCK, OVERFLOW_LOCK, SWEEP_LOCK].filter((f) => f !== MY_LOCK).flatMap((f) => lockBusyRepos(liveLockText(f))))];
/**
 * Claim `repo` for this cycle, then check the other cycle has not: mark first, check second, so two cycles
 * racing for one repo can both back off but never both proceed. Returns false (and unclaims) on a clash.
 */
export const reserveRepo = (repo, base = []) => {
    markBusy([...new Set([...base, repo])]);
    if (!otherBusy().includes(repo)) return true;
    markBusy(base);
    return false;
};

/** The last `bytes` of a file as text ('' when missing). */
export function tailText(file, bytes) {
    let fd;
    try {
        fd = openSync(file, 'r');
        const size = statSync(file).size;
        const start = Math.max(0, size - bytes);
        const buf = Buffer.alloc(size - start);
        readSync(fd, buf, 0, buf.length, start);
        return buf.toString('utf8');
    } catch {
        return '';
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}
