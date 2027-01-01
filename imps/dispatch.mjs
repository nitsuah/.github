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
import { readFileSync, writeFileSync, existsSync, rmSync, statSync, renameSync, mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { releaseLock } from './locks.mjs';
import { join } from 'node:path';
import { isPidAlive, sharedLanes, tailSweepDue, sweepDue, reviewWhile, floatConcurrency, isApiInfraError, sweepIsRepeat, isReadOnlyGh, STALE_ON_CLOSE, duplicateImpPrs, lockBusyRepos, resolveImpsCodeRoot, targetCheckout, cloneMissingCheckout, outcomeFromPr, COMMIT_RECOVERY_IN_PROGRESS, repoSlug, normalizeModelStrategy } from './lib.mjs';
import { quotaHold } from './quota-gate.mjs';
import { machineConfig } from './job-model.mjs';
import { parseImpResult } from './router-switch-park.mjs';
import { originUrl, update as updateRun } from './runner.mjs'; import { machineLanes, reclaimDockerCache } from './capacity.mjs'; import { baseCheckBusy } from './groom/groom-base.mjs';
import { discoverQueueCandidates } from './queue-discovery.mjs';
import { githubCycleGate, activeBackoff } from './gh-limit.mjs';
import { inFlightRepos } from './fleet-caps.mjs';
import { rsiDue } from './rsi/rsi-lib.mjs';
import { guardPinsDue } from './guards/guard-pins.mjs';

// Process-wide state (args, config, HOME, machine, log, gh) lives in dispatch-ctx.mjs so this script can be split into modules.
import { startFeeder } from './feed-trigger.mjs'; import { runnableCount } from './dispatch-quiet.mjs';
import { HERE, HOME, HOME_CONFIG, loadHomeConfig, o, queueOwners, excludedRepos, dry, LOG, MACHINE, log, gh, ghJson } from './dispatch-ctx.mjs';
import { routerLost } from './leader.mjs';
import { lastRouterHealth, routerCheck, routerUp, waitForRouter, circuit, refreshCircuit } from './dispatch-router.mjs';
import { searchOwners, leasedSlugs } from './dispatch-github.mjs';
import { killWorkerTree, liveWorkers, node, readLedger } from './dispatch-proc.mjs';
import { markThisDispatcherDead, releaseStrandedClaims } from './dispatch-claims.mjs';
import { requeueRouterSwitchParks, clearStaleLabels, degradedCycle } from './dispatch-sweeps.mjs';
import { work } from './dispatch-work.mjs';
import { keeper, lockInfo, acquire, overflow, SWEEP_LOCK, sweepOnly, myBusy, myPicks, markBusy, markPicks, otherBusy, reserveRepo, tailText, liveLockText } from './dispatch-lock.mjs';
import { startSweeps } from './dispatch-sweeper.mjs';
import { pickCycle } from './dispatch-pick.mjs';
import { stopState } from './fleet-stop.mjs';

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
// Fleet or local stop (fleet-stop.mjs): nothing is claimed, swept, filed or merged. The main cycle still beats, so
// a stopped machine does not read as a dead one.
const halt = dry ? { stopped: false } : stopState();
if (halt.stopped) {
    log({ event: 'fleet-stopped', source: halt.source, why: halt.why });
    if (!sweepOnly && !overflow && halt.source !== 'unreadable') await node(['heartbeat'], 'heartbeat.mjs');
    process.exit(0);
}
// A sweep tick never waits out a router outage: the next tick, or the main cycle, tries again.
const router = sweepOnly ? { up: (await routerUp()) !== false, attempts: 1, waitedMs: 0 } : await waitForRouter();
if (!router.up) {
    log({ event: 'skip', reason: sweepOnly ? '9router not up (sweep tick)' : '9router not up after 10 min', attempts: router.attempts, waitedMs: router.waitedMs, probe: lastRouterHealth });
    if (!sweepOnly && !overflow) await degradedCycle(); // the steps that need no model still run (dispatch-quiet.mjs)
    if (!sweepOnly && !dry && routerLost({ config: HOME_CONFIG })) log({ event: 'leader-stepped-down', why: '9router not up' });
    process.exit(0);
}
if (router.attempts > 1) log({ event: 'router-up', attempts: router.attempts, waitedMs: router.waitedMs });

refreshCircuit();

// The account is shared by every machine: stay off GitHub while it is rate limited (gh-limit.mjs).
const limit = await githubCycleGate({ home: HOME, gh, dry });
if (limit.skip) {
    log({ event: 'skip', reason: limit.why });
    process.exit(0);
}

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
        if (!dry && stopState({ fresh: false }).stopped) break;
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

// demonguard: the deterministic watch over imp PRs that linger. imp.mjs decides about auto-merge once, when it
// opens a PR, so anything not ready then sat open and ate the open-PR cap. Kill switch: IMPS_DEMONGUARD=0.
async function demonguard() {
    if (process.env.IMPS_DEMONGUARD === '0' || dry) return;
    try {
        // node() resolves { code, out } and never rejects, so a crash only shows in code.
        const dg = await node(['demonguard'], 'demonguard.mjs');
        if (dg.code) log({ event: 'demonguard-error', code: dg.code, out: String(dg.out || '').slice(-300) });
    } catch (e) {
        log({ event: 'demonguard-error', error: String(e.message).slice(0, 200) });
    }
}

// A sweep tick: release stranded claims, then the fix sweep and bugbot, then exit. Never picks or runs an imp.
if (sweepOnly) {
    try {
        const reclaimed = o.sweep ? [] : await releaseStrandedClaims(readLedger()); // a handed-off sweep's parent does this
        if (reclaimed.length) console.log(`reclaimed ${reclaimed.length}: ${reclaimed.join(', ')}`);
        const openImp = searchOwners('prs', ['--state', 'open', '--label', 'imp', '--limit', '100', '--json', 'url,labels,body,number,repository,updatedAt'])
            .filter((p) => !p.labels.some((l) => l.name === 'imp:needs-human'));
        if (o.sweep !== 'tail') await reviewWhile(() => fixSweep(openImp, { onlyDue: !o.sweep }), () => bugbotSweep(['--skip-imp']));
        await bugbotSweep();
        // Whoever holds the sweep lock runs demonguard, after its fix sweep: a tick too, so ticks cannot starve it.
        if (o.sweep !== 'tail') await demonguard();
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
    // They run in a process of their own, so picking below does not wait for them; `detached` null runs them here.
    const detached = dry ? null : startSweeps({ home: HOME, here: HERE, mode: 'full', config: HOME_CONFIG });
    const sweepHeld = !detached && acquire(SWEEP_LOCK, { ...lockInfo, sweep: true });
    if (detached) { lastBugbotSweepAt = Date.now(); log({ event: 'sweeps-detached', pid: detached }); }
    else if (sweepHeld) await reviewWhile(() => fixSweep(openImp), () => bugbotSweep(['--skip-imp']));
    else log({ event: 'fix-sweep-skip', reason: 'a sweep tick is running the PR sweeps' });

    // Only under the sweep lock: without it (detached, or a tick holds it) a fix round may be writing the PR it would merge.
    if (sweepHeld) await demonguard();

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

// WIP holds fleet-wide: an issue another machine (or cycle) is working on is a PR about to open.
const inFlight = inFlightRepos(searchOwners('issues', ['--state', 'open', '--label', 'imp:working', '--limit', '100', '--json', 'repository,number']));

const repos = {};
for (const name of new Set([...queued.map((i) => i.repo), ...impPRs, ...inFlight])) {
    const prs = ghJson(['pr', 'list', '-R', repoSlug(name), '--state', 'open', '--json', 'labels,author']);
    const branch = gh(['api', `repos/${repoSlug(name)}`, '--jq', '.default_branch']);
    const last = gh(['api', `repos/${repoSlug(name)}/commits/${branch}`, '--jq', '.commit.committer.date']);
    repos[name] = {
        impPRs: prs.filter((p) => p.labels.some((l) => l.name === 'imp')).length + inFlight.filter((r) => r === name).length,
        humanPRs: prs.filter((p) => !p.labels.some((l) => l.name === 'imp') && !p.author.is_bot && !/\[bot\]|^app\//.test(p.author.login)).length,
        lastCommitHours: Math.round((Date.now() - Date.parse(last)) / 3600_000),
    };
}

const { picked, budget } = pickCycle(queued, repos);
log({ event: 'cycle', ...(overflow ? { overflow: true } : {}), queued: queued.length, queuedBeforePreflight: queuedRaw.length, skippedMissingCheckout: missingCheckoutRepos.size, openImpPRs: impPRs.length, inFlight: inFlight.length, runsLast24h: budget.runsLast24h, cooldown: budget.cooldown, repos, picked: picked.map((i) => `${i.repo}#${i.number}`) });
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
// A spent machine claims nothing (quota-gate.mjs); the issues stay for machines that can run them.
const spent = () => { const cfg = machineConfig(loadHomeConfig()); return quotaHold(cfg, log, { strategy: normalizeModelStrategy(cfg) }); };
if (picked.length && spent()) picked.length = 0;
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
    const running = readLedger().filter((r) => !r.endedAt && r.machine === MACHINE && isPidAlive(r.pid)).length + Number(baseCheckBusy(HOME)) + Number(lockBusyRepos(liveLockText(SWEEP_LOCK)).length > 0); // a base check or a fix round holds a lane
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
                const held = activeBackoff(HOME);
                if (held) { // a claim would fail, or land without its labels
                    log({ event: 'github-backoff', repo: i.repo, number: i.number, until: held.until });
                    pool.length = 0;
                    break;
                }
                if (refreshCircuit().open) {
                    log({ event: 'circuit-skip', repo: i.repo, number: i.number, until: circuit.openUntil });
                    pool.length = 0;
                    break;
                }
                if (spent()) { pool.length = 0; break; }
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
    const handed = tail.ok && !dry ? startSweeps({ home: HOME, here: HERE, mode: 'tail', config: HOME_CONFIG }) : null;
    if (handed) log({ event: 'bugbot-tail-sweep', reason: tail.reason, pid: handed });
    else if (tail.ok && !dry && acquire(SWEEP_LOCK, { ...lockInfo, sweep: true })) {
        log({ event: 'bugbot-tail-sweep', reason: tail.reason });
        await bugbotSweep();
        releaseLock(SWEEP_LOCK, lockInfo);
    } else if (lastBugbotSweepAt) log({ event: 'bugbot-tail-skip', reason: tail.ok ? 'sweep lock held' : tail.reason });
}

// RSI pass (also runnable via `node rsi.mjs`). Runs with --rsi or IMPS_RSI=1,
// and once a UTC day when config.json has `"rsi": true`: that setting existed
// but nothing read it, so RSI never ran on the hourly loop (2026-11-19).
// Kill switch: IMPS_RSI=0.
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
