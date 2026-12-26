#!/usr/bin/env node
// The hourly imps dispatcher. No LLM of its own: it reads the GitHub queue,
// picks issues, and runs each through imp.mjs run → gate → pr.
//
//   node dispatch.mjs [--max 5] [--wip 12] [--per-repo 6] [--concurrency 4] [--owner nitsuah] [--dry-run] [--rsi] [--only repo#N,...]
//
// Queue: open issues labelled `imp:ready` that carry a brief comment (see
// BRIEF_MARK in lib.mjs; Opus triage / rsi.mjs write them). Each issue moves to
// `imp:working`, then `imp:pr` (PR opened), `imp:failed` (gate reasons commented),
// or an unlabelled non-consuming `commit-recovery-failed` outcome. Defaults: imps/defaults.mjs. Contract: STANDARD.md.
import { readFileSync, writeFileSync, existsSync, rmSync, statSync, openSync, readSync, closeSync, renameSync, mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { readLock, lockOwnedBy, acquireLock, releaseLock, writeLockAtomic } from './locks.mjs';
import { hostname, uptime } from 'node:os';
import { join } from 'node:path';
import { isGroomable } from './groom/groom-select.mjs';
import { isPidAlive, touchDeadPid, overflowWasEmpty, overflowBackedOff, sharedLanes, sweepTickOn, tailSweepDue, sweepDue, reviewWhile, feedbackEligible, feedbackSection, parseBrief, parseDepends, unmetDepends, infraCooling, floatConcurrency, isApiInfraError, sweepIsRepeat, isReadOnlyGh, pickIssues, briefFromComments, missingBriefRequiresUnready, loopBudget, configNumber, staleClaim, STALE_ON_CLOSE, lockIsStale, parseClaim, duplicateImpPrs, issueFailures, briefCommentAt, hasMark, isEpicIssueBody, resolveImpsCodeRoot, targetCheckout, cloneMissingCheckout, withKind, outcomeFromPr, CAP_MARK, VISUAL_MARK, isVisualWork, NO_BRIEF_MARK, validateBriefMeta, COMMIT_RECOVERY_IN_PROGRESS, commitRecoveryFailureBlocksReclaim, mayOverflow, lockBusyRepos, pendingPicks, briefSourceHash, coveringMergeAt, foreignLiveClaim, liveCommitRecoveryClaim, repoSlug, refDirName } from './lib.mjs';
import { parseImpResult } from './router-switch-park.mjs';
import { originUrl, update as updateRun } from './runner.mjs'; import { machineLanes, reclaimDockerCache } from './capacity.mjs';
import { DEFAULTS } from './defaults.mjs'; import { roleOn } from './roles.mjs';
import { dayCapped } from './attempts.mjs';
import { repoSigCooling } from './run-signature.mjs';
import { discoverQueueCandidates } from './queue-discovery.mjs';
import { rsiDue } from './rsi/rsi-lib.mjs';
import { guardPinsDue } from './guards/guard-pins.mjs';

// Process-wide state (args, config, HOME, machine, log, gh) lives in dispatch-ctx.mjs so this script can be split into modules.
import { startFeeder } from './feed-trigger.mjs'; import { runnableCount } from './dispatch-quiet.mjs';
import { HERE, HOME, HOME_CONFIG, loadHomeConfig, o, queueOwners, excludedRepos, briefAuthors, perRepo, dry, LOG, MACHINE, PROVENANCE, log, gh, ghJson } from './dispatch-ctx.mjs';
import { lastRouterHealth, routerCheck, routerUp, waitForRouter, circuit, refreshCircuit } from './dispatch-router.mjs';
import { searchOwners, relabel, comment, leasedSlugs } from './dispatch-github.mjs';
import { killWorkerTree, liveWorkers, node, readLedger } from './dispatch-proc.mjs';
import { readDeadPids, writeDeadPids, markThisDispatcherDead, releaseStrandedClaims } from './dispatch-claims.mjs';
import { requeueRouterSwitchParks, clearStaleLabels, blockedDep, degradedCycle } from './dispatch-sweeps.mjs';
import { work } from './dispatch-work.mjs';

// ── one cycle at a time ───────────────────────────────────────────────────
// A crash or a reboot skips the exit handler, and a lock nobody can clear then
// blocks every tick for three hours. Staleness is decided from the lock's own
// contents — dead pid, or written before this boot — with age as the backstop (#68).
const LOCK = join(HOME, 'dispatch.lock'), keeper = roleOn('warlocks', HOME_CONFIG); // files issues and PRs of its own: one machine only, or every one files the same
const alive = (pid) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM'; // exists, owned by someone else
    }
};
const OVERFLOW_LOCK = join(HOME, 'dispatch-overflow.lock');
// The lock protocol (exclusive create, guarded stale takeover, owner-only release, atomic updates) lives in
// locks.mjs, where it is tested against a temp directory.
const lockState = readLock;
const stalenessOf = (st) => lockIsStale({
    text: st.text,
    mtimeMs: st.mtimeMs,
    now: Date.now(),
    bootTimeMs: Date.now() - uptime() * 1000,
    host: hostname(),
    alive,
    maxAgeMs: DEFAULTS.lockMaxAgeMs,
});
/** Why a lock file is stale, null when it is live, 'gone' when it no longer exists. */
const staleness = (file) => {
    const st = lockState(file);
    return st ? stalenessOf(st) : 'gone';
};
const lockInfo = { pid: process.pid, host: hostname(), startedAt: new Date().toISOString() };
/** Take `file` if it is free or stale. Returns true when this process now holds it (always, in a dry run). */
const acquire = (file, info) => dry || acquireLock(file, info, stalenessOf, {
    onCleared: (why, st) => log({ event: 'lock-cleared', lock: file === LOCK ? 'main' : file === SWEEP_LOCK ? 'sweep' : 'overflow', reason: why, text: st.text.slice(0, 200) }),
});
// An overflow cycle only picks and runs new issues, in repos the main cycle is not touching. It skips the
// sweeps, hygiene, RSI and heartbeat: the main cycle owns those, and running them twice at once would race.
let overflow = false;
const SWEEP_LOCK = join(HOME, 'dispatch-sweep.lock');
let sweepOnly = false;
if (!acquire(LOCK, lockInfo)) {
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
const MY_LOCK = sweepOnly ? SWEEP_LOCK : overflow ? OVERFLOW_LOCK : LOCK;
const myInfo = { ...lockInfo, ...(overflow ? { overflow: true } : {}), ...(sweepOnly ? { sweep: true } : {}) };
// Release only a lock this process still owns: never one another cycle took over after ours went stale.
const unlock = () => { if (!dry) releaseLock(MY_LOCK, lockInfo); };
process.on('exit', unlock);
// The main cycle holds the sweep lock only around its PR sweeps; never leave it behind on an early exit.
process.on('exit', () => { if (!dry && MY_LOCK !== SWEEP_LOCK) try { releaseLock(SWEEP_LOCK, lockInfo); } catch { /* not ours */ } });
if (overflow) log({ event: 'overflow-start', mainBusy: lockBusyRepos(lockState(LOCK)?.text || '') });
if (sweepOnly) log({ event: 'sweep-tick-start' });
/**
 * Record which repos this cycle is working in (imps and fix rounds), so the other cycle leaves them alone,
 * and which issues it has picked but not started, so both cycles count them against the daily cap.
 */
let myBusy = [];
let myPicks = [];
// Atomic (temp file + rename): the other cycle must never read a truncated lock as an empty busy list.
const writeMine = () => { if (!dry && lockOwnedBy(MY_LOCK, lockInfo)) writeLockAtomic(MY_LOCK, { ...myInfo, busy: myBusy, picks: myPicks }); };
const markBusy = (repos) => { myBusy = repos; writeMine(); };
const markPicks = (picks) => { myPicks = picks; writeMine(); };
const otherLock = () => {
    const other = overflow ? LOCK : OVERFLOW_LOCK;
    try {
        const st = lockState(other);
        return st && !stalenessOf(st) ? st.text : '';
    } catch {
        return '';
    }
};
/** Repos the other cycle (main or overflow) or a sweep tick is working in right now. */
const liveLockText = (file) => {
    try {
        const st = lockState(file);
        return st && !stalenessOf(st) ? st.text : '';
    } catch {
        return '';
    }
};
const otherBusy = () => [...new Set([LOCK, OVERFLOW_LOCK, SWEEP_LOCK].filter((f) => f !== MY_LOCK).flatMap((f) => lockBusyRepos(liveLockText(f))))];
/**
 * Claim `repo` for this cycle, then check the other cycle has not: mark first, check second, so two cycles
 * racing for one repo can both back off but never both proceed. Returns false (and unclaims) on a clash.
 */
const reserveRepo = (repo, base = []) => {
    markBusy([...new Set([...base, repo])]);
    if (!otherBusy().includes(repo)) return true;
    markBusy(base);
    return false;
};

let stoppingOnSignal = false;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
    try {
        process.on(sig, () => {
            if (stoppingOnSignal) return;
            stoppingOnSignal = true;
            log({ event: 'dispatch-interrupted', signal: sig, workers: liveWorkers.size });
            markThisDispatcherDead();
            for (const w of liveWorkers) killWorkerTree(w);
            process.exit(130);
        });
    } catch { /* signal not supported on this platform */ }
}
// ── the cycle ─────────────────────────────────────────────────────────────
// A sweep tick never waits out a router outage: the next tick, or the main cycle, tries again.
const router = sweepOnly ? { up: (await routerUp()) !== false, attempts: 1, waitedMs: 0 } : await waitForRouter();
if (!router.up) {
    log({ event: 'skip', reason: sweepOnly ? '9router not up (sweep tick)' : '9router not up after 10 min', attempts: router.attempts, waitedMs: router.waitedMs, probe: lastRouterHealth });
    if (!sweepOnly && !overflow) await degradedCycle(); // the steps that need no model still run (dispatch-quiet.mjs)
    process.exit(0);
}
if (router.attempts > 1) log({ event: 'router-up', attempts: router.attempts, waitedMs: router.waitedMs });

refreshCircuit();

// ── PR sweeps (main cycle and sweep ticks; see the fix-sweep note in the main cycle) ──
// A sweep tick (onlyDue) skips PRs unchanged since its last look, until the recheck window (red CI keeps updatedAt).
const SWEEP_SEEN = join(HOME, 'sweep-seen.json');
async function fixSweep(openImp, { onlyDue = false } = {}) {
    const ledger = readLedger();
    let seen = {};
    try { seen = JSON.parse(readFileSync(SWEEP_SEEN, 'utf8')) || {}; } catch { /* first sweep */ }
    let recentEvents = [];
    try {
        recentEvents = readFileSync(LOG, 'utf8').trim().split('\n').filter((x) => x.includes('"event":"fix-sweep"'))
            .map((x) => { try { return JSON.parse(x); } catch { return null; } });
    } catch { /* no log yet */ }
    for (const p of openImp) {
        const row = ledger.find((r) => r.pr === p.url);
        if (!row) continue; // opened from another machine's ledger
        if (onlyDue && !sweepDue({ updatedAt: p.updatedAt, seen: seen[p.url], now: Date.now() })) continue;
        // A fix round runs the repo's gate on its imp-nm-<repo> volume: hold the repo so another cycle
        // does not start an imp there meanwhile, and skip it if one already has.
        if (!reserveRepo(p.repo)) {
            log({ event: 'fix-sweep-skip', pr: p.url, reason: 'repo busy in another cycle' });
            continue;
        }
        seen[p.url] = { updatedAt: p.updatedAt || null, at: new Date().toISOString() };
        const f = await node(['fix', row.id, ...(dry ? ['--dry-run'] : [])], 'fix.mjs');
        markBusy([]);
        const last = f.out.trim().split('\n').reverse().find((l) => l.startsWith('{"id"'));
        const result = last ? JSON.parse(last).event : `exit ${f.code}`;
        if (!sweepIsRepeat(recentEvents, p.url, result)) log({ event: 'fix-sweep', pr: p.url, id: row.id, result });
    }
    if (!dry) {
        try {
            const open = new Set(openImp.map((p) => p.url));
            writeFileSync(SWEEP_SEEN, JSON.stringify(Object.fromEntries(Object.entries(seen).filter(([url]) => open.has(url)))));
        } catch (e) {
            log({ event: 'sweep-seen-write-error', error: String(e.message).slice(0, 200) });
        }
    }
}

// See the bugbot note in the main cycle. Kill switch: IMPS_BUGBOT=0.
let lastBugbotSweepAt = 0;
async function bugbotSweep(args = []) {
    if (process.env.IMPS_BUGBOT === '0' || dry) return;
    lastBugbotSweepAt = Date.now();
    try {
        const bb = await node(['bugbot', 'sweep', ...args], 'bugbot.mjs');
        if (bb.code) log({ event: 'bugbot-error', code: bb.code, out: String(bb.out || '').slice(-300) });
    } catch (e) {
        log({ event: 'bugbot-error', error: String(e.message).slice(0, 200) });
    }
}

// A sweep tick: release stranded claims, then the fix sweep and bugbot, then exit. Never picks or runs an imp.
if (sweepOnly) {
    try {
        const reclaimed = await releaseStrandedClaims(readLedger());
        if (reclaimed.length) console.log(`reclaimed ${reclaimed.length}: ${reclaimed.join(', ')}`);
        const openImp = searchOwners('prs', ['--state', 'open', '--label', 'imp', '--limit', '100', '--json', 'url,labels,body,number,repository,updatedAt'])
            .filter((p) => !p.labels.some((l) => l.name === 'imp:needs-human'));
        await reviewWhile(() => fixSweep(openImp, { onlyDue: true }), () => bugbotSweep(['--skip-imp']));
        await bugbotSweep();
    } catch (e) {
        log({ event: 'sweep-tick-error', error: String(e.message).slice(0, 200) });
    }
    log({ event: 'sweep-tick-end' });
    process.exit(0);
}

// Housekeeping and the PR sweeps belong to the main cycle only (see the overflow note at the lock).
if (!overflow) {
    // Release claims left behind by a machine that stopped mid-run, before picking
    // anything: otherwise the queue looks emptier than it is (#60).
    let ledger = readLedger();
    const reclaimed = await releaseStrandedClaims(ledger);
    if (reclaimed.length) console.log(`reclaimed ${reclaimed.length}: ${reclaimed.join(', ')}`);

    const labelCleared = await clearStaleLabels();
    if (labelCleared.length) console.log(`cleared stale imp:* labels on ${labelCleared.length}: ${labelCleared.join(', ')}`);
    const routerRequeued = await requeueRouterSwitchParks();
    if (routerRequeued.length) console.log(`requeued router-switch parks: ${routerRequeued.join(', ')}`);

    // Sweep the open imp PRs first (owner-approved 2026-10-22): answer review
    // feedback and red CI with a 9router fix round. fix.mjs pushes only to the
    // imp's own PR branch, stops after 2 rounds or on a conflict, and labels
    // imp:needs-human. A PR with nothing to act on costs only gh calls.
    const openImpAll = searchOwners('prs', ['--state', 'open', '--label', 'imp', '--limit', '100', '--json', 'url,labels,body,number,repository,updatedAt']);

    // One PR per issue: close open imp PRs whose issue a merged imp PR already fixed.
    try {
        const mergedImp = searchOwners('prs', ['--merged', '--label', 'imp', '--limit', '100', '--sort', 'updated', '--json', 'url,body,number,repository'], { cache: true });
        ledger = readLedger();
        for (const d of duplicateImpPrs(openImpAll, mergedImp)) {
            log({ event: 'duplicate-closed', pr: d.pr.url, mergedPr: d.mergedPr.url, issue: d.key });
            if (dry) continue;
            const slug = repoSlug(d.pr.repo);
            gh(['pr', 'close', String(d.pr.number), '-R', slug, '--comment', `<!-- imp-duplicate -->
    Closing: ${d.key} was already fixed by merged PR ${d.mergedPr.url}. One PR per issue.`]);
            const row = ledger.find((r) => r.pr === d.pr.url);
            if (row) updateRun(row.id, { outcome: 'closed-duplicate' });
            d.pr.closed = true;
        }
    } catch (e) {
        log({ event: 'duplicate-sweep-error', error: e.message });
    }

    // Ledger hygiene: fill in `outcome` for runs whose PR has since merged or closed
    // (a human merge, a closed PR). At most 40 gh calls a cycle, oldest first.
    ledger = readLedger();
    for (const r of ledger.filter((x) => x.pr && (!x.outcome || x.outcome === 'open')).slice(0, 40)) {
        try {
            const v = ghJson(['pr', 'view', r.pr, '--json', 'state,mergedAt']);
            const outcome = outcomeFromPr(v);
            if (outcome === 'open' || dry) continue;
            updateRun(r.id, { outcome, ...(v.mergedAt ? { mergedAt: v.mergedAt } : {}) });
            log({ event: 'outcome', id: r.id, outcome });
        } catch (e) {
            log({ event: 'outcome-error', id: r.id, error: e.message });
        }
    }

    const openImp = openImpAll.filter((p) => !p.closed && !p.labels.some((l) => l.name === 'imp:needs-human'));
    // The fix sweep and bugbot run under the sweep lock, so a sweep tick never runs them alongside this cycle.
    const sweepHeld = acquire(SWEEP_LOCK, { ...lockInfo, sweep: true });
    if (sweepHeld) await reviewWhile(() => fixSweep(openImp), () => bugbotSweep(['--skip-imp']));
    else log({ event: 'fix-sweep-skip', reason: 'a sweep tick is running the PR sweeps' });

    // demonguard: the deterministic watch over imp PRs that linger. imp.mjs decides about auto-merge once, when it
    // opens a PR, so anything not ready then sat open and ate the open-PR cap. Kill switch: IMPS_DEMONGUARD=0.
    if (process.env.IMPS_DEMONGUARD !== '0' && !dry) {
        try {
            // node() resolves { code, out } and never rejects, so a crash only shows in code.
            const dg = await node(['demonguard'], 'demonguard.mjs');
            if (dg.code) log({ event: 'demonguard-error', code: dg.code, out: String(dg.out || '').slice(-300) });
        } catch (e) {
            log({ event: 'demonguard-error', error: String(e.message).slice(0, 200) });
        }
    }

    // bugbot: early backup when CodeRabbit stalls a PR (rate-limit text at once; silent head after
    // 5 min; pending check after 10). Not alongside a working CodeRabbit. `bugbot.always=true` or
    // IMPS_BUGBOT_ALWAYS=1 is opt-in. Can APPROVE in place of CodeRabbit and dismiss a stale block.
    // A fresh CodeRabbit review is never dismissed. Kill switch: IMPS_BUGBOT=0.
    if (sweepHeld) {
        await bugbotSweep();
        if (!dry) releaseLock(SWEEP_LOCK, lockInfo);
    }
    // felguard: triage imp:failed / imp:needs-human across repos and resolve them (requeue, sharper brief, rerun CI,
    // update branch, route to a lane); only true human needs go to one "Felguard: needs Austin" digest. Bounded
    // per cycle (IMPS_FELGUARD_MAX, default 6), idempotent, logs to felguard.jsonl. Kill switch: IMPS_FELGUARD=0.
    if (process.env.IMPS_FELGUARD !== '0' && !dry) {
        try {
            const fg = await node(['felguard'], 'felguard.mjs');
            if (fg.code) log({ event: 'felguard-error', code: fg.code, out: String(fg.out || '').slice(-300) });
            else log({ event: 'felguard', summary: (String(fg.out).match(/^felguard: .*$/m) || [''])[0] });
        } catch (e) {
            log({ event: 'felguard-error', error: String(e.message).slice(0, 200) });
        }
    }
    // lockfile lane: deterministic npm update/override PRs for felguard:lockfile items (no model). IMPS_LOCKFILE_LANE=0 off.
    if (process.env.IMPS_FELGUARD !== '0' && process.env.IMPS_LOCKFILE_LANE !== '0' && keeper && !dry) {
        const ll = await node(['lockfile-lane'], 'lockfile-lane.mjs').catch((e) => ({ code: 1, out: e.message }));
        if (ll.code) log({ event: 'lockfile-lane-error', code: ll.code, out: String(ll.out || '').slice(-300) });
    }

    // Release stale imp:working claims whose heartbeat is older than 90 min (#69).
    for (const w of searchOwners('issues', ['--state', 'open', '--label', 'imp:working', '--limit', '100', '--json', 'repository,number'])) {
        const slug = repoSlug(w.repo);
        const comments = ghJson(['issue', 'view', String(w.number), '-R', slug, '--json', 'comments']).comments;
        const c = comments.map((x) => parseClaim(x.body)).filter(Boolean).pop();
        const tracked = touchDeadPid(readDeadPids(), c, MACHINE, isPidAlive, Date.now());
        if (tracked.changed) writeDeadPids(tracked.store);
        const why = commitRecoveryFailureBlocksReclaim(comments) ? null : staleClaim({ labels: ['imp:working'], comments, machine: MACHINE, deadSince: tracked.deadSince });
        if (!why) continue;
        relabel(w.repo, w.number, 'imp:ready', ['imp:working']);
        try { const fresh = ghJson(['issue', 'view', String(w.number), '-R', slug, '--json', 'comments']).comments || []; if (commitRecoveryFailureBlocksReclaim(fresh) || !staleClaim({ labels: ['imp:working'], comments: fresh, machine: MACHINE, deadSince: tracked.deadSince })) { relabel(w.repo, w.number, 'imp:working', ['imp:ready']); continue; } } catch { relabel(w.repo, w.number, 'imp:working', ['imp:ready']); continue; }
        comment(w.repo, w.number, `Released: ${why}. Back to imp:ready.`);
        log({ event: 'claim-released', repo: w.repo, number: w.number, machine: c?.machine, why });
    }
}

// Slice filing (no model): the next part of each tastemaker `## Slices` plan becomes a child issue, one at a time (splitter.mjs).
// Before groom-det so the child is groomed this cycle. Kill switch: IMPS_SPLIT=0 or config split:false.
if (!overflow && process.env.IMPS_SPLIT !== '0' && HOME_CONFIG.split !== false && !o.only) {
    const sp = await node(['splitter', ...(dry ? ['--dry-run'] : [])], 'splitter.mjs');
    log(sp.code ? { event: 'split-error', code: sp.code, out: String(sp.out || '').slice(-300) } : { event: 'split', summary: (String(sp.out).match(/^split: .*$/m) || [''])[0] });
}

// Deterministic grooming (no model), every cycle and before the queue is read, so what it promotes runs this cycle:
// unlabelled issues get a templated brief + imp:ready or imp:needs-brief with reasons. Kill switch: IMPS_GROOM=0.
if (!overflow && process.env.IMPS_GROOM !== '0' && HOME_CONFIG.groom !== false && !o.only) {
    const gr = await node(['groom-det', ...(dry ? ['--dry-run'] : [])], 'groom-det.mjs');
    log(gr.code ? { event: 'groom-error', code: gr.code, out: String(gr.out || '').slice(-300) } : { event: 'groom', summary: (String(gr.out).match(/^groom: .*$/m) || [''])[0] });
}
const queueRows = queueOwners.flatMap((owner) => ghJson(['search', 'issues', '--owner', owner, '--state', 'open', '--label', 'imp:ready', '--limit', '100',
    '--json', 'repository,number,labels,createdAt,title']).map((issue) => ({ ...issue, searchedOwner: owner })));
const queuedRaw = discoverQueueCandidates(queueRows, [...excludedRepos, ...leasedSlugs()], o.only)
    // Main and overflow dispatchers must never claim the same repo concurrently.
    .filter((issue) => !otherBusy().includes(issue.repo));

// Preflight target checkouts before pickIssues so a missing repo neither consumes
// a --max slot nor gets claimed/relabeled. `.git` may be a directory or worktree file.
const codeRoot = resolveImpsCodeRoot();
const queued = [];
const missingCheckoutRepos = new Set();
const clonedRepos = new Set();
const CLONE_TIMEOUT_MS = 5 * 60 * 1000;
for (const i of queuedRaw) {
    const target = targetCheckout(i.repo, { codeRoot, exists: existsSync, originOf: originUrl });
    if (target.checkedOut || clonedRepos.has(i.repo)) {
        queued.push(i);
        continue;
    }
    // A repo the dispatcher can see but this runner never cloned (e.g. a Nitsuah-Labs repo): clone it once per cycle.
    if (!dry && !missingCheckoutRepos.has(i.repo)) {
        const ok = cloneMissingCheckout(i.repo, target, {
            // Bounded (a hung clone must not stall the preflight), and cloned into a temp dir that is renamed into place only
            // after a zero exit with a .git marker: a killed dispatcher or failed cleanup never leaves a partial checkout at path.
            clone: (slug, path) => {
                // mkdtempSync creates this attempt's own directory exclusively; cleanup only ever removes that directory.
                let own = null;
                try {
                    own = mkdtempSync(path + '.imp-cloning-');
                    const tmp = join(own, 'repo');
                    const r = spawnSync('gh', ['repo', 'clone', slug, tmp, '--', '-q'], { encoding: 'utf8', windowsHide: true, timeout: CLONE_TIMEOUT_MS });
                    if (r.status !== 0 || r.error || !existsSync(join(tmp, '.git')) || existsSync(path)) return { code: 1 };
                    renameSync(tmp, path);
                    return { code: existsSync(join(path, '.git')) ? 0 : 1 };
                } catch {
                    return { code: 1 };
                } finally {
                    if (own) try { rmSync(own, { recursive: true, force: true }); } catch { /* best effort */ }
                }
            },
        });
        log({ event: 'clone-missing-checkout', repo: i.repo, ok });
        if (ok) {
            clonedRepos.add(i.repo);
            queued.push(i);
            continue;
        }
    }
    if (!missingCheckoutRepos.has(i.repo)) {
        log({ event: 'skip-missing-checkout', repo: i.repo, path: target.path });
        missingCheckoutRepos.add(i.repo);
    }
}
const impPRs = searchOwners('prs', ['--state', 'open', '--label', 'imp', '--limit', '100', '--json', 'repository'], { cache: true }).map((p) => p.repo);

const repos = {};
for (const name of new Set([...queued.map((i) => i.repo), ...impPRs])) {
    const prs = ghJson(['pr', 'list', '-R', repoSlug(name), '--state', 'open', '--json', 'labels,author']);
    const branch = gh(['api', `repos/${repoSlug(name)}`, '--jq', '.default_branch']);
    const last = gh(['api', `repos/${repoSlug(name)}/commits/${branch}`, '--jq', '.commit.committer.date']);
    repos[name] = {
        impPRs: prs.filter((p) => p.labels.some((l) => l.name === 'imp')).length,
        humanPRs: prs.filter((p) => !p.labels.some((l) => l.name === 'imp') && !p.author.is_bot && !/\[bot\]|^app\//.test(p.author.login)).length,
        lastCommitHours: Math.round((Date.now() - Date.parse(last)) / 3600_000),
    };
}

const picked = [];
// Read the ledger again: the fix sweep above may have added rounds.
// readLedger, not readFileSync: a fresh machine has no runs.jsonl yet.
// Live GitHub state for the failures behind a cooldown. A failed lookup returns null: the failure still counts.
const evidenceCache = new Map();
const mergedPrCache = new Map();
const cooldownEvidence = (repo, issue) => {
    const key = `${repo}#${issue}`;
    if (!evidenceCache.has(key)) {
        let found = null;
        try {
            const slug = repoSlug(repo);
            const data = ghJson(['issue', 'view', String(issue), '-R', slug, '--json', 'state,comments']);
            const current = briefFromComments(data.comments || [], { allowedAuthors: briefAuthors });
            found = { closed: data.state === 'CLOSED', mergedAt: null, briefHash: current ? briefSourceHash(current) : null };
            // Looked up last: if it fails, what the issue itself showed still stands.
            if (!mergedPrCache.has(repo)) mergedPrCache.set(repo, ghJson(['pr', 'list', '-R', slug, '--state', 'merged', '--limit', '100', '--json', 'body,mergedAt,closingIssuesReferences']));
            found.mergedAt = coveringMergeAt(mergedPrCache.get(repo), issue, slug);
        } catch (e) {
            log({ event: 'cooldown-evidence-error', repo, number: issue, error: String(e.message).slice(0, 200) });
        }
        evidenceCache.set(key, found);
    }
    return evidenceCache.get(key);
};
const budget = loopBudget(readLedger(), Date.now(), { kit: PROVENANCE.kitSha, evidence: cooldownEvidence, cooldownMs: configNumber(HOME_CONFIG, 'cooldownMs', DEFAULTS.cooldownMs) });
// The other cycle's accepted-but-unstarted picks have no ledger row yet; count them so main and overflow
// together never exceed the daily cap.
budget.runsLast24h += pendingPicks(otherLock(), readLedger());
// An issue with no brief is skipped below, so it must not use up one of the --max
// slots (with --max 1 a briefless issue at the head of the queue starved the cycle
// every hour). Pick in batches until the slots hold issues that can run.
function* pickable() {
    let pool = queued;
    while (picked.length < Number(o.max)) {
        const taken = (repo) => picked.filter((p) => p.repo === repo).length;
        const batch = pickIssues({
            candidates: pool,
            repos: Object.fromEntries(Object.entries(repos).map(([k, v]) => [k, { ...v, impPRs: (v.impPRs || 0) + taken(k) }])),
            // wip is not reduced here: the impPRs bump above already counts what is picked.
            max: Number(o.max) - picked.length, cycleMax: Number(o.max), wip: Number(o.wip), perRepo,
            dailyCap: Number(o['daily-cap']) - picked.length, ...budget,
        });
        if (!batch.length) return;
        pool = pool.filter((c) => !batch.includes(c));
        yield* batch;
    }
}
for (const i of pickable()) {
    const issueData = ghJson(['issue', 'view', String(i.number), '-R', repoSlug(i.repo), '--json', 'body,comments,labels']);
    const comments = issueData.comments || [];
    const liveLabels = (issueData.labels || []).map((label) => label.name);
    // Search lags by up to a minute: the other cycle may have run this issue since.
    if (!liveLabels.includes('imp:ready')) {
        log({ event: 'skip', repo: i.repo, number: i.number, reason: 'no longer imp:ready' });
        continue;
    }
    if (isEpicIssueBody(issueData.body)) {
        log({ event: 'skip-epic', repo: i.repo, number: i.number });
        continue;
    }
    // A parked, epic, split or needs-human issue, or a generated tracker issue, is never run even with imp:ready on it.
    const groomable = isGroomable({ labels: liveLabels, body: issueData.body });
    if (!groomable.ok) {
        log({ event: 'skip-not-groomable', repo: i.repo, number: i.number, reason: groomable.reason });
        continue;
    }
    // Visual/UX work is never imp work, even when a brief is posted and imp:ready re-added.
    if (isVisualWork(liveLabels)) {
        log({ event: 'skip-visual', repo: i.repo, number: i.number });
        if (!dry) {
            try {
                // Keep imp:ready until the durable explanation exists; a failed comment must be retryable.
                if (!hasMark(comments, VISUAL_MARK))
                    comment(i.repo, i.number, `${VISUAL_MARK}
This issue is labelled \`ux-review\` (visual work: promo spots, screenshots), which imps never take. No test can verify it, and those runs end at the no-edit watchdog. Labelled \`imp:needs-human\`: do it in a \`/promo\` session, or remove \`ux-review\` if it's really a code task with a test.`);
                relabel(i.repo, i.number, 'imp:needs-human', ['imp:ready']);
            } catch (e) {
                log({ event: 'issue-note-error', repo: i.repo, number: i.number, error: e.message });
            }
        }
        continue;
    }
    const brief = briefFromComments(comments, { allowedAuthors: briefAuthors });
    if (!brief) {
        log({ event: 'no-brief', repo: i.repo, number: i.number });
        if (!dry && missingBriefRequiresUnready(i.labels, brief)) {
            try {
                gh(['issue', 'edit', String(i.number), '-R', repoSlug(i.repo), '--remove-label', 'imp:ready']);
                log({ event: 'unready-no-brief', repo: i.repo, number: i.number });
            } catch (e) {
                log({ event: 'label-cleanup-error', repo: i.repo, number: i.number, out: String(e.message).slice(-300) });
            }
        }
        if (!hasMark(comments, NO_BRIEF_MARK)) {
            try {
                comment(i.repo, i.number, NO_BRIEF_MARK + "\nThis issue was labelled `imp:ready` but has no trusted marker-first brief comment, so the dispatcher skipped it. Keep `imp:ready` off until a trusted comment starting with `<!-- imp-brief -->` is added (see imps/STANDARD.md). Not repeating this note.");
            } catch (e) {
                log({ event: 'issue-note-error', repo: i.repo, number: i.number, error: e.message });
            }
        }
        continue;
    }
    // Preflight: validate brief front matter has matching repo/issue before any run starts
    const metaErr = validateBriefMeta(brief, i.repo, i.number);
    if (metaErr) {
        log({ event: 'invalid-brief', repo: i.repo, number: i.number, reason: metaErr });
        if (!dry) {
            try {
                relabel(i.repo, i.number, 'imp:failed', ['imp:ready']);
                comment(i.repo, i.number, `<!-- imp-invalid-brief -->\nInvalid brief:\n\n${metaErr}\n\nFix the \`<!-- imp-brief -->\` comment (\`node imps/brieflint.mjs <file>\` checks it) and re-add \`imp:ready\`. Front matter needs \`repo:\` and \`issue:\` matching this issue (e.g., \`repo: fire\`, \`issue: 166\`).`);
            } catch (e) {
                log({ event: 'issue-note-error', repo: i.repo, number: i.number, error: e.message });
            }
        }
        continue;
    }
    // Per-issue attempt cap: stop feeding an issue that keeps failing. A newer
    // brief comment (a human re-brief) resets the count.
    const briefAt = briefCommentAt(comments, { allowedAuthors: briefAuthors });
    i.briefAt = briefAt;
    // Rate-limit cooldown: the issue stays imp:ready but is not picked until the old runs age out.
    if (infraCooling(readLedger(), i.repo, i.number)) {
        log({ event: 'infra-cooldown', repo: i.repo, number: i.number });
        continue;
    }
    // 24-hour cap: stop picking this issue if it failed MAX_ISSUE_FAILURES_PER_24H times in the last rolling 24 hours, regardless of briefs.
    if (dayCapped(readLedger(), i.repo, i.number, {})) {
        log({ event: 'issue-day-cap', repo: i.repo, number: i.number });
        continue;
    }
    // Repo-level pause: the last three runs here failed the same repo or toolchain way, so another issue would burn a run on the same cause.
    // No relabel and no comment: the repo is picked again once those runs age out of the window.
    if (process.env.IMPS_SIG_COOLING !== '0') {
        const sc = repoSigCooling(readLedger(), i.repo, {});
        if (sc) {
            log({ event: 'repo-sig-cooling', repo: i.repo, number: i.number, sig: sc.sig, fix: sc.fix });
            continue;
        }
    }
    const fails = issueFailures(readLedger(), i.repo, i.number, briefAt);
    if (fails >= DEFAULTS.maxIssueFailures) {
        log({ event: 'issue-cap', repo: i.repo, number: i.number, failures: fails });
        if (!dry) {
            try {
                // Relabel first so a failing comment cannot repeat every cycle.
                relabel(i.repo, i.number, 'imp:needs-human', ['imp:ready']);
                if (!hasMark(comments.filter((c) => Date.parse(c.createdAt || '') >= briefAt), CAP_MARK))
                    comment(i.repo, i.number, `${CAP_MARK}
${fails} imp attempts on this issue failed or were killed without a PR, so the dispatcher stops here. Labelled \`imp:needs-human\`: re-brief it (a new brief comment resets the count) or fix it by hand.`);
            } catch (e) {
                log({ event: 'issue-note-error', repo: i.repo, number: i.number, error: e.message });
            }
        }
        continue;
    }
    // A brief can name issues it cannot start before (front matter `depends:`). Hold it until they are closed or merged.
    const blockers = unmetDepends(parseDepends(parseBrief(brief).meta.depends, i.repo), {
        rows: readLedger(),
        isOpen: (dep) => {
            try {
                return ghJson(['issue', 'view', String(dep.number), '-R', dep.owner ? `${dep.owner}/${dep.repo}` : repoSlug(dep.repo), '--json', 'state']).state === 'OPEN';
            } catch {
                return true;
            }
        },
    });
    if (blockers.length) { blockedDep(i, blockers); continue; } // logs on a state change only (dispatch-quiet.mjs)
    blockedDep(i, []); // no longer blocked: clear its note. Next: skip an issue another machine holds a live claim on
    if (foreignLiveClaim(comments, MACHINE, Date.now()) || liveCommitRecoveryClaim(comments)) {
        log({ event: 'skip-foreign-claim', repo: i.repo, number: i.number });
        continue;
    }
    i.briefPath = join(HOME, 'briefs', `${refDirName(i.repo)}-${i.number}.md`);
    i.sourceBriefHash = briefSourceHash(brief);
    // A second attempt gets the first one's recorded failing output (see retry-feedback above).
    let briefText = withKind(brief, i.labels);
    if (process.env.IMPS_RETRY_FEEDBACK !== '0' && fails === 1) {
        const prev = readLedger().filter((r) => r.repo === i.repo && Number(r.issue) === i.number && r.gate && r.gate.pass === false && feedbackEligible(r.gate)).at(-1);
        if (prev) briefText += feedbackSection(prev.gate, prev.id);
    }
    writeFileSync(i.briefPath, briefText);
    picked.push(i);
}
log({ event: 'cycle', ...(overflow ? { overflow: true } : {}), queued: queued.length, queuedBeforePreflight: queuedRaw.length, skippedMissingCheckout: missingCheckoutRepos.size, openImpPRs: impPRs.length, runsLast24h: budget.runsLast24h, cooldown: budget.cooldown, repos, picked: picked.map((i) => `${i.repo}#${i.number}`) });
if (dry) process.exit(0);
// A low queue refills while this cycle's imps run. Overflow cycles too: a slow review can hold the main cycle for 20 minutes (2026-12-25).
if (keeper && !o.only) {
    const ready = runnableCount(queued, join(HOME, 'blocked-dep.json')), pid = startFeeder({ home: HOME, here: HERE, config: loadHomeConfig(), ready });
    if (pid) log({ event: 'feed-start', ready, pid });
}

// Run up to `concurrency` repos at once. Imps for the same repo run one after another:
// they share the repo's `imp-nm-<repo>` node_modules volume, and two `npm ci` runs on it would race.
// A cycle that picks nothing still goes on to RSI and the heartbeat below: it used to exit here, so an
// idle machine never beat and the watchdog would have called it down after 4 quiet hours.
if (picked.length && circuit.open) {
    log({ event: 'circuit-skip', until: circuit.openUntil, picked: picked.length, reason: circuit.reason });
    picked.length = 0;
}
if (picked.length) {
    // Mark first, check second (see reserveRepo): a repo the other cycle took meanwhile is dropped from this
    // cycle untouched. Nothing is claimed yet, so a dropped issue stays imp:ready for the next tick.
    markBusy([...new Set(picked.map((i) => i.repo))]);
    const clash = new Set(otherBusy());
    for (const i of picked.filter((x) => clash.has(x.repo))) log({ event: 'pick-dropped', repo: i.repo, number: i.number, reason: 'repo busy in the other cycle' });
    picked.splice(0, picked.length, ...picked.filter((x) => !clash.has(x.repo)));
    markBusy([...new Set(picked.map((i) => i.repo))]);
    // Picked but not started counts against the daily cap in both cycles, until it starts or this cycle ends.
    markPicks(picked.map((i) => `${i.repo}#${i.number}`));
    const byRepo = new Map();
    for (const i of picked) byRepo.set(i.repo, [...(byRepo.get(i.repo) || []), i]);
    const pool = [...byRepo.values()];
    // --concurrency pins it; otherwise float between `concurrency` and `concurrency + concurrencyBurst`
    // by queue depth and the last hour's infra (429/503) rate.
    if (reclaimDockerCache()) { log({ event: 'docker-cache-dropped' }); await new Promise((r) => { setTimeout(r, 20_000); }); }
    const { base, burst } = machineLanes(HOME_CONFIG); // sized to this machine (capacity.mjs)
    const running = readLedger().filter((r) => !r.endedAt && r.machine === MACHINE && isPidAlive(r.pid)).length;
    const lanes = o.concurrency !== undefined
        ? Math.max(1, Math.min(Number(o.concurrency), pool.length))
        : sharedLanes(floatConcurrency({ base, burst, repos: pool.length, rows: readLedger() }), running, base + burst);
    log({ event: 'lanes', lanes, repos: pool.length, pinned: o.concurrency !== undefined });
    await Promise.all(Array.from({ length: lanes }, async () => {
        while (pool.length) {
            const group = pool.shift();
            for (const i of group) {
                // Check the route before each run, not just once per cycle: a route that degrades mid-cycle
                // stops further launches instead of eating a 15-minute slot each. IMPS_PREDISPATCH_PROBE=0 skips it.
                if (refreshCircuit().open) {
                    log({ event: 'circuit-skip', repo: i.repo, number: i.number, until: circuit.openUntil });
                    pool.length = 0;
                    break;
                }
                if (process.env.IMPS_PREDISPATCH_PROBE !== '0') {
                    const h = await routerCheck();
                    if (!h.ok) {
                        log({ event: 'router-unhealthy', repo: i.repo, number: i.number, reason: h.reason, status: h.status, latencyMs: h.latencyMs, health: h.health });
                        pool.length = 0;
                        break;
                    }
                }
                try {
                    await work(i);
                } catch (e) {
                    log({ event: 'error', repo: i.repo, number: i.number, error: e.message });
                }
                markPicks(myPicks.filter((k) => k !== `${i.repo}#${i.number}`));
            }
            // This repo is done: the other cycle may take its next issue without waiting for the slowest lane.
            markBusy(myBusy.filter((r) => r !== group[0].repo));
        }
    }));
    markBusy([]);
    markPicks([]);
    log({ event: 'done', ...(overflow ? { overflow: true } : {}) });
}
// An overflow cycle stops here: RSI and the heartbeat belong to the main cycle.
if (overflow) process.exit(0);

// Tail sweep (tailSweepDue in bugbot-lib.mjs): bugbot once more after the imps, for PRs pushed or answered while
// they ran, instead of waiting for the next cycle. Same sweep lock; skipped if a sweep tick holds it. IMPS_BUGBOT_TAIL=0.
{
    const tail = tailSweepDue({ env: process.env, lastSweepAt: lastBugbotSweepAt });
    if (tail.ok && !dry && acquire(SWEEP_LOCK, { ...lockInfo, sweep: true })) {
        log({ event: 'bugbot-tail-sweep', reason: tail.reason });
        await bugbotSweep();
        releaseLock(SWEEP_LOCK, lockInfo);
    } else if (lastBugbotSweepAt) log({ event: 'bugbot-tail-skip', reason: tail.ok ? 'sweep lock held' : tail.reason });
}

// RSI pass (also runnable via `node rsi.mjs`). Runs with --rsi or IMPS_RSI=1,
// and once a UTC day when config.json has `"rsi": true`: that setting existed
// but nothing read it, so RSI never ran on the hourly loop (2026-11-19).
// Kill switch: IMPS_RSI=0.
/** The last `bytes` of a file as text ('' when missing). */
function tailText(file, bytes) {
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
if (keeper && rsiDue({ flag: o.rsi, env: process.env, config: loadHomeConfig(), dispatchLines: tailText(join(HOME, 'dispatch.jsonl'), 256 * 1024).split(/\r?\n/) })) {
    if (process.env.IMPS_RSI === '0') {
        log({ event: 'rsi-skip', reason: 'IMPS_RSI=0' });
    } else {
        const rsi = await node(['rsi', ...(dry ? ['--dry-run'] : [])], 'rsi.mjs');
        log({ event: 'rsi', code: rsi.code, out: rsi.out.trim().split('\n').slice(-5) });
    }
}

// Weekly, from this machine's gh login (write access, no CI secret): open bump PRs for stale risk-guard pins (#650).
// Stamped before the run so a failure waits a week too. Kill switch: IMPS_GUARD_PINS=0 or config guardPins:false.
if (keeper && !dry) {
    const stamp = join(HOME, 'guard-pins.stamp');
    const claim = `${stamp}.lock`;
    const lastRun = () => { try { return statSync(stamp).mtimeMs; } catch { return 0; } };
    if (guardPinsDue({ env: process.env, config: loadHomeConfig(), lastRunMs: lastRun() })) {
        // Exclusive claim (a leftover main whose lock expired may reach here too); a crashed claim older than 2h is retaken.
        try { if (Date.now() - statSync(claim).mtimeMs > 2 * 3600_000) rmSync(claim); } catch { /* none */ }
        let held = false;
        try { writeFileSync(claim, String(process.pid), { flag: 'wx' }); held = true; } catch { /* another process holds it */ }
        if (held) {
            try {
                // Re-read after winning the claim: the other process may have just stamped.
                if (guardPinsDue({ env: process.env, config: loadHomeConfig(), lastRunMs: lastRun() })) {
                    writeFileSync(stamp, new Date().toISOString());
                    const gp = await node(['guard-pins', '--apply'], 'guards/guard-pins.mjs');
                    log({ event: 'guard-pins', code: gp.code, out: String(gp.out || '').trim().split('\n').slice(-8) });
                }
            } finally { rmSync(claim, { force: true }); }
        }
    }
}

// Once a day: rebuild the cycle-time numbers and their chart page (about 20 s, no model). Kill switch: IMPS_METRICS=0.
if (!dry && process.env.IMPS_METRICS !== '0') {
    let age = Infinity;
    try { age = Date.now() - statSync(join(HOME, 'metrics', 'throughput.json')).mtimeMs; } catch { /* never built */ }
    if (age > 20 * 3600_000) {
        const m = await node(['throughput'], 'throughput.mjs');
        log({ event: 'metrics', code: m.code, out: String(m.out || '').trim().slice(m.code ? -200 : 0, m.code ? undefined : 80) });
    }
}

// Tell the fleet this machine is alive and what it is running. Off unless
// explicitly enabled, and never fatal — see heartbeat.mjs (#61).
const beat = await node(['heartbeat', ...(dry ? ['--dry-run'] : [])], 'heartbeat.mjs');
if (beat.out.trim()) console.log(beat.out.trim());
