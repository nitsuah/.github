#!/usr/bin/env node
// Which machine leads. Any number of machines may run every role; the ones in LEADER_ROLES (roles.mjs) file, review and
// merge, so one machine at a time does them and the rest stand by. Running imps is not one of them: every machine does
// that, and claim-race.mjs keeps two off one issue.
//
// The lead is one open issue in the kit repo, label `imps:leader`, title `imps leader`, in the lease format (lease.mjs).
// Each dispatcher start renews it or, once it has expired (TTL_MS after the leader's last tick), takes it over. GitHub down: the
// leader keeps the lead until its own copy of the expiry, then stands by. Kill switch: see LEADER_ROLES in roles.mjs.
//
//   node imps/leader.mjs status     who leads, and until when
//   node imps/leader.mjs release    this machine steps down and does not take it back for an hour
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { pathToFileURL } from 'node:url';
import { DEFAULTS } from './defaults.mjs';
import { ghRun, localStop, stopState } from './fleet-stop.mjs';
import { acquireLease, findLeases, leaseExpired, releaseLease } from './lease.mjs';
import { writeLockAtomic } from './locks.mjs';
import { LEADER_ROLES, activeRoles, electionOn, homeConfig, leaderFile, leading } from './roles.mjs';

export const TTL_MS = 60 * 60_000;
const RENEW_BELOW_MS = 40 * 60_000; // renew once less than this is left, so most ticks write nothing
const SKEW_MS = 3 * 60_000; // join.ps1 allows clocks 2 minutes apart: stop leading before another machine may take over
const LOOK_MS = 5 * 60_000; // a standby asks GitHub at most this often
const SETTLE_MS = 4000; // as claim-race.mjs: two machines can take an expired lead at once, and the last write keeps it
const YIELD_MS = 60 * 60_000;
const ROUTER_YIELD_MS = 75 * 60_000; // longer than the hourly tick, so a standby that only ticks hourly gets its turn
export const LEADER_LEASE = {
    label: 'imps:leader', title: 'imps leader', about: 'The imps machine that files, reviews and merges; the others stand by',
    note: 'This machine files, reviews and merges for the fleet; the others stand by and one takes over when this expires. Close this issue to hold a new election.',
};

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const thisMachine = (config, env) => (env.IMPS_MACHINE || '').trim() || config.machine || hostname();
const read = (env) => { try { return existsSync(leaderFile(env)) ? JSON.parse(readFileSync(leaderFile(env), 'utf8')) : {}; } catch { return {}; } };
const iso = (ms) => new Date(ms).toISOString();

const release = (run, env, config) => releaseLease({ gh: run, repo: config.kitRepo || DEFAULTS.kitRepo, holder: thisMachine(config, env), kind: LEADER_LEASE });

/** Step down: close this machine's lead, if it has it. `yieldMs`: do not stand again for that long; elect() retries a failed close. */
export function stepDown({ run = ghRun, env = process.env, config = homeConfig(env), now = Date.now(), yieldMs = YIELD_MS } = {}) {
    const state = { leading: false, checkedAt: iso(now), ...(yieldMs ? { yieldUntil: iso(now + yieldMs) } : {}) };
    writeLockAtomic(leaderFile(env), state);
    const r = release(run, env, config);
    if (!r.ok) writeLockAtomic(leaderFile(env), { ...state, unreleased: true });
    return r;
}

/**
 * For a dispatcher that gave up on its 9router: a leader that cannot file or review lets another full machine do it. With no other
 * machine it leads again after 75 minutes. Returns true when it stepped down.
 */
export function routerLost({ run = ghRun, env = process.env, config = homeConfig(env), now = Date.now() } = {}) {
    if (!electionOn(config, env) || read(env).leading !== true) return false;
    stepDown({ run, env, config, now, yieldMs: ROUTER_YIELD_MS });
    return true;
}

/**
 * Renew, take or look up the lead, and write the answer where roles.mjs reads it. Returns { leading, holder?, event?, why? };
 * `event` is set only when something changed. Never throws: a machine that cannot tell stands by.
 */
export function elect({ run = ghRun, env = process.env, config = homeConfig(env), now = Date.now(), pause = sleep } = {}) {
    if (!electionOn(config, env) || !LEADER_ROLES.some((r) => activeRoles(config, env).has(r))) return { leading: leading(config, env, now), why: 'no election here' };
    const was = read(env);
    const wasLeading = leading(config, env, now) && was.leading === true;
    const save = (s) => { writeLockAtomic(leaderFile(env), { checkedAt: iso(now), ...s }); return s; };
    try {
        // A stopped machine does nothing, so it must not keep the others waiting for its lead to expire.
        const stop = localStop(env) ? { stopped: true, source: 'local' } : stopState({ run, env, config, fresh: false, now });
        if (stop.stopped) {
            if (!['local', 'machine'].includes(stop.source)) return { leading: wasLeading, why: `stopped (${stop.source})` };
            if (was.leading === true) { stepDown({ run, env, config, now, yieldMs: 0 }); return { leading: false, event: 'leader-stepped-down', why: `stopped (${stop.source})` }; }
            save({ leading: false });
            return { leading: false, why: `stopped (${stop.source})` };
        }
        if (Date.parse(was.yieldUntil) > now) {
            if (was.unreleased && release(run, env, config).ok) writeLockAtomic(leaderFile(env), { ...was, unreleased: undefined });
            return { leading: false, why: `stepped down until ${was.yieldUntil}` };
        }
        if (wasLeading && Date.parse(was.until) - now > RENEW_BELOW_MS) return { leading: true };
        if (was.leading === false && was.holder && now - Date.parse(was.checkedAt) < LOOK_MS && Date.parse(was.until) > now) return { leading: false, holder: was.holder };
        const holder = thisMachine(config, env);
        const repo = config.kitRepo || DEFAULTS.kitRepo;
        const got = acquireLease({ gh: run, repo, holder, machine: holder, ttlMs: TTL_MS, now, kind: LEADER_LEASE });
        if (!got.ok && got.reason !== 'held') return { leading: wasLeading, why: got.reason };
        let lease = got.lease;
        if (got.ok && !wasLeading) { // a new lead: another machine may have taken it in the same seconds
            pause(SETTLE_MS);
            lease = findLeases(run, repo, LEADER_LEASE.label)?.[0]?.lease ?? null;
        }
        const mine = got.ok && lease?.holder === holder;
        const since = read(env).yieldUntil; // another process of this machine stepped down while this one asked GitHub
        if (Date.parse(since) > now) {
            const freed = release(run, env, config).ok;
            if (!freed) writeLockAtomic(leaderFile(env), { ...read(env), unreleased: true });
            return { leading: false, why: `stepped down until ${since}` };
        }
        save({ leading: mine, holder: lease?.holder ?? null, until: lease ? iso(Date.parse(lease.expiresAt) - (mine ? SKEW_MS : 0)) : iso(now) });
        const event = mine && !wasLeading ? 'leader-elected' : !mine && wasLeading ? 'leader-lost' : undefined;
        return { leading: mine, holder: lease?.holder ?? null, ...(event ? { event } : {}) };
    } catch (e) {
        return { leading: wasLeading, why: String(e.message).slice(0, 200) };
    }
}

export function main(argv = process.argv.slice(2), { run = ghRun, env = process.env, config = homeConfig(env), print = console.log, now = Date.now() } = {}) {
    const me = thisMachine(config, env);
    if (argv[0] === 'release') {
        const r = stepDown({ run, env, config, now });
        print(r.ok ? `${me} stands by for an hour${r.closed.length ? '' : ' (it was not leading)'}` : `could not release the lead: ${r.reason || 'GitHub refused'}`);
        return r.ok ? 0 : 1;
    }
    if (argv[0] && argv[0] !== 'status') { print('usage: node imps/leader.mjs status | release'); return 2; }
    const found = findLeases(run, config.kitRepo || DEFAULTS.kitRepo, LEADER_LEASE.label);
    if (!found) { print('could not read GitHub'); return 1; }
    const lease = found[0]?.lease;
    print(leaseExpired(lease, now) ? 'no machine leads; the next tick of any full machine takes it' : `${lease.holder}${lease.holder === me ? ' (this machine)' : ''} leads until ${lease.expiresAt}`);
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
