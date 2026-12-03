// node --test imps/*.test.mjs   (no deps)
// Tests for queue.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loopBudget, pickIssues, COMMIT_RECOVERY_FAILED, activeCooldowns, briefSourceHash, isStaleFailure, coveringMergeAt, configNumber, floatConcurrency } from './lib.mjs';

test('loopBudget counts the last 24 h and cools down a repo after two straight gate failures', () => {
    const now = Date.parse('2026-10-23T12:00:00Z');
    const run = (id, repo, at, pass) => ({ id, repo, startedAt: at, gate: pass == null ? undefined : { pass } });
    const rows = [
        run('imp_1', 'vhs', '2026-10-23T09:00:00Z', false), run('imp_2', 'vhs', '2026-10-23T10:00:00Z', false),
        run('imp_3', 'fire', '2026-10-23T09:00:00Z', false), run('imp_4', 'fire', '2026-10-23T10:00:00Z', true),
        run('imp_5', 'vigil', '2026-10-21T09:00:00Z', false), run('imp_6', 'vigil', '2026-10-21T10:00:00Z', false),
        { id: 'imp_manual_x_1', repo: 'vhs', startedAt: '2026-10-23T11:00:00Z', ingested: true },
    ];
    const b = loopBudget(rows, now);
    assert.equal(b.runsLast24h, 4);
    assert.deepEqual(Object.keys(b.cooldown), ['vhs']); // vigil's failures are older than 24 h; fire's last run passed
    const cands = [{ repo: 'vhs', number: 1, labels: [], createdAt: '1' }, { repo: 'fire', number: 2, labels: [], createdAt: '2' }];
    assert.deepEqual(pickIssues({ candidates: cands, repos: {}, ...b }).map((i) => i.repo), ['fire']);
    assert.equal(pickIssues({ candidates: cands, repos: {}, dailyCap: 4, runsLast24h: 4 }).length, 0);
    assert.deepEqual(Object.keys(loopBudget(rows, now, { cooldownMs: 0 }).cooldown), []); // config.json cooldownMs: 0 turns cooldowns off
    assert.deepEqual(Object.keys(loopBudget(rows, now, { cooldownMs: 72 * 3600_000 }).cooldown).sort(), ['vhs', 'vigil']);

    const recovery = loopBudget([
        { id: 'imp_7', repo: 'fire', startedAt: '2026-10-23T09:00:00Z', outcome: COMMIT_RECOVERY_FAILED, gate: { pass: false, reasons: ['tests exit 1'] } },
        { id: 'imp_8', repo: 'fire', startedAt: '2026-10-23T10:00:00Z', outcome: COMMIT_RECOVERY_FAILED, gate: { pass: false, reasons: ['tests exit 1'] } },
    ], now);
    assert.deepEqual(Object.keys(recovery.cooldown), []);
});

test('pickIssues: one per repo, skips repos with an imp PR, quiet repos first, respects wip', () => {
    const c = (repo, number, labels, createdAt) => ({ repo, number, labels, createdAt });
    const candidates = [
        c('fire', 1, ['enhancement'], '2026-10-01'), c('fire', 2, ['bug', 'bot:review'], '2026-10-05'),
        c('vigil', 3, ['bug'], '2026-10-02'), c('vhs', 4, ['bot:review'], '2026-10-03'), c('busy', 5, ['bot:review'], '2026-09-01'),
        c('darkmoon', 6, ['bug'], '2026-10-04'),
    ];
    const repos = {
        fire: { humanPRs: 0, impPRs: 0, lastCommitHours: 30 }, vigil: { humanPRs: 0, impPRs: 0, lastCommitHours: 48 },
        vhs: { humanPRs: 0, impPRs: 1, lastCommitHours: 50 }, busy: { humanPRs: 2, impPRs: 0, lastCommitHours: 1 },
        darkmoon: { humanPRs: 0, impPRs: 0, lastCommitHours: 2 },
    };
    const picked = pickIssues({ candidates, repos, max: 5, wip: 8 });
    assert.deepEqual(picked.map((i) => `${i.repo}#${i.number}`), ['fire#2', 'vigil#3', 'darkmoon#6', 'busy#5']);
    assert.equal(pickIssues({ candidates, repos, max: 5, wip: 3 }).length, 2); // 1 imp PR open, room for 2
    assert.equal(pickIssues({ candidates, repos, max: 1 }).length, 1);
});

test('pickIssues: perRepo allows several per repo, counting open imp PRs', () => {
    const c = (repo, number, labels, createdAt) => ({ repo, number, labels, createdAt });
    const candidates = [c('fire', 1, ['bug'], '2026-10-01'), c('fire', 2, ['bug'], '2026-10-02'), c('fire', 3, ['bug'], '2026-10-03'), c('vhs', 4, ['bug'], '2026-10-04')];
    const repos = { fire: { impPRs: 0, lastCommitHours: 30 }, vhs: { impPRs: 1, lastCommitHours: 30 } };
    const ids = (o) => pickIssues({ candidates, repos, max: 5, wip: 8, ...o }).map((i) => i.number).sort();
    assert.deepEqual(ids({ perRepo: 2 }), [1, 2, 4]); // fire gets two, vhs has one open so one more
    assert.deepEqual(ids({}), [1]); // default 1: vhs is full, fire gets one
});

test('loopBudget cooldown follows defaults.cooldownMs: two straight gate failures cool a repo for 24 h', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const fail = (id, hoursAgo) => ({ id, repo: 'r', issue: 1, startedAt: new Date(now - hoursAgo * 3600_000).toISOString(), gate: { pass: false, reasons: ['x'] } });
    assert.ok(loopBudget([fail('imp_1', 26), fail('imp_2', 23)], now).cooldown.r, 'last failure 23 h ago: still cooling');
    assert.equal(loopBudget([fail('imp_1', 30), fail('imp_2', 25)], now).cooldown.r, undefined, 'last failure 25 h ago: cooled down');
});

test('loopBudget cooldown ignores size-only gate failures but still counts real ones', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const run = (id, hoursAgo, reasons) => ({ id, repo: 'r', issue: 1, startedAt: new Date(now - hoursAgo * 3600_000).toISOString(), gate: { pass: false, reasons } });
    const size = ['diff 136 lines > 100'];
    assert.equal(loopBudget([run('imp_1', 3, size), run('imp_2', 2, size)], now).cooldown.r, undefined, 'two size-only misses: no cooldown');
    assert.ok(loopBudget([run('imp_1', 3, ['lint exit 2']), run('imp_2', 2, ['tests exit 1'])], now).cooldown.r, 'two real failures: cooldown');
    assert.equal(loopBudget([run('imp_1', 3, ['lint exit 2']), run('imp_2', 2, size)], now).cooldown.r, undefined, 'one real + one size-only: not two straight real failures');
});

test('loopBudget cooldown only counts failures from the kit that is running now', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const fail = (id, hoursAgo, kitSha) => ({ id, repo: 'r', issue: 1, kitSha, startedAt: new Date(now - hoursAgo * 3600_000).toISOString(), gate: { pass: false, reasons: ['lint exit 1'] } });
    const rows = [fail('imp_1', 3, 'old'), fail('imp_2', 2, 'old')];
    assert.ok(loopBudget(rows, now).cooldown.r, 'no kit given: unchanged behaviour');
    assert.ok(loopBudget(rows, now, { kit: 'old' }).cooldown.r, 'same kit still cools the repo');
    assert.equal(loopBudget(rows, now, { kit: 'new' }).cooldown.r, undefined, 'a newer kit may have fixed the cause: no cooldown');
    assert.ok(loopBudget([fail('imp_1', 3, 'new'), fail('imp_2', 2, 'new')], now, { kit: 'new' }).cooldown.r, 'failures on the new kit cool it again');
});

test('loopBudget: do-nothing runs never put a repo on cooldown', () => {
    const f = (id, noopRun) => ({ id, repo: 'r', startedAt: new Date(Date.now() - 60_000).toISOString(), kitSha: 'k', metrics: noopRun ? { end: 'success', toolTurns: 0, turns: 1 } : { end: 'success', toolTurns: 20, turns: 21 }, gate: { pass: false, reasons: noopRun ? ['no commits'] : ['tests exit 1'] } });
    assert.equal(loopBudget([f('imp_1', true), f('imp_2', true)], Date.now(), { kit: 'k' }).cooldown.r, undefined);
    assert.ok(loopBudget([f('imp_1', false), f('imp_2', false)], Date.now(), { kit: 'k' }).cooldown.r, 'two real failures still cool the repo');
});

test('loopBudget: two real failures cool the repo even when a do-nothing run sits between them', () => {
    const t = (min) => new Date(Date.now() - min * 60_000).toISOString();
    const real = (id, min) => ({ id, repo: 'r', startedAt: t(min), kitSha: 'k', metrics: { end: 'success', toolTurns: 20, turns: 21 }, gate: { pass: false, reasons: ['tests exit 1'] } });
    const noop = { id: 'imp_n', repo: 'r', startedAt: t(5), kitSha: 'k', metrics: { end: 'success', toolTurns: 0, turns: 1 }, gate: { pass: false, reasons: ['no commits'] } };
    const b = loopBudget([real('imp_1', 20), noop, real('imp_2', 2)], Date.now(), { kit: 'k' });
    assert.ok(b.cooldown.r, 'the repo cools down: the no-op neither hides nor replaces the real failures');
    assert.equal(loopBudget([real('imp_1', 20), noop], Date.now(), { kit: 'k' }).cooldown.r, undefined, 'one real failure plus a no-op is not two failures');
});

// ── activeCooldowns tests ─────────────────────────────────────
test('activeCooldowns: two active failures returns sorted repo + ISO expiry', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const fail = (id, hoursAgo, repo, kitSha) => ({ id, repo, issue: 1, kitSha, startedAt: new Date(now - hoursAgo * 3600_000).toISOString(), gate: { pass: false, reasons: ['lint exit 1'] } });
    const rows = [
        fail('imp_1', 5, 'fire', 'kit1'),  // 5h ago
        fail('imp_2', 3, 'fire', 'kit1'),  // 3h ago (latest failed gate) -> expires 2026-10-30T09:00:00Z
        fail('imp_3', 4, 'vigil', 'kit1'), // 4h ago
        fail('imp_4', 2, 'vigil', 'kit1'), // 2h ago (latest failed gate) -> expires 2026-10-30T10:00:00Z
    ];
    const budget = loopBudget(rows, now, { kit: 'kit1' });
    const cd = activeCooldowns(budget, now);
    // fire latest failed at 3h ago -> expiry = 3h + 24h = 27h from now = 2026-10-30T09:00:00Z
    // vigil latest failed at 2h ago -> expiry = 2h + 24h = 26h from now = 2026-10-30T10:00:00Z
    // fire expires EARLIER (09:00 < 10:00), so fire comes first
    assert.equal(cd.length, 2);
    assert.equal(cd[0].repo, 'fire'); // earlier expiry first
    assert.equal(cd[1].repo, 'vigil');
    assert.match(cd[0].cooldownUntil, /^2026-10-30T09:00:00/);
    assert.match(cd[1].cooldownUntil, /^2026-10-30T10:00:00/);
});

test('activeCooldowns: honors a configured cooldownMs window', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const fail = (id, hoursAgo) => ({ id, repo: 'fire', issue: 1, kitSha: 'kit1', startedAt: new Date(now - hoursAgo * 3600_000).toISOString(), gate: { pass: false, reasons: ['lint exit 1'] } });
    const rows = [fail('imp_1', 3), fail('imp_2', 2)];
    const cooldownMs = 6 * 3600_000;
    const budget = loopBudget(rows, now, { kit: 'kit1', cooldownMs });
    // latest failure 2h ago + 6h window -> 4h from now, not 22h
    const cd = activeCooldowns(budget, now, cooldownMs);
    assert.equal(cd.length, 1);
    assert.match(cd[0].cooldownUntil, /^2026-10-29T16:00:00/);
    // Expiry is evaluated against the already-created active budget.
    assert.deepEqual(activeCooldowns(budget, now + 7 * 3600_000, cooldownMs), []);
});

test('activeCooldowns: expired cooldown returns empty', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    // Failure 30h ago -> expired (cooldownMs = 24h)
    const rows = [
        { id: 'imp_1', repo: 'fire', issue: 1, kitSha: 'kit1', startedAt: new Date(now - 30 * 3600_000).toISOString(), gate: { pass: false, reasons: ['lint exit 1'] } },
        { id: 'imp_2', repo: 'fire', issue: 1, kitSha: 'kit1', startedAt: new Date(now - 28 * 3600_000).toISOString(), gate: { pass: false, reasons: ['lint exit 1'] } },
    ];
    const budget = loopBudget(rows, now, { kit: 'kit1' });
    const cd = activeCooldowns(budget, now);
    assert.deepEqual(cd, []);
});

test('activeCooldowns: one failure (not two straight) returns empty', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const rows = [
        { id: 'imp_1', repo: 'fire', issue: 1, kitSha: 'kit1', startedAt: new Date(now - 3 * 3600_000).toISOString(), gate: { pass: false, reasons: ['lint exit 1'] } },
    ];
    const budget = loopBudget(rows, now, { kit: 'kit1' });
    const cd = activeCooldowns(budget, now);
    assert.deepEqual(cd, []);
});

test('activeCooldowns: size-only failures do not trigger cooldown', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const size = ['diff 136 lines > 100'];
    const rows = [
        { id: 'imp_1', repo: 'fire', issue: 1, kitSha: 'kit1', startedAt: new Date(now - 5 * 3600_000).toISOString(), gate: { pass: false, reasons: size } },
        { id: 'imp_2', repo: 'fire', issue: 1, kitSha: 'kit1', startedAt: new Date(now - 3 * 3600_000).toISOString(), gate: { pass: false, reasons: size } },
    ];
    const budget = loopBudget(rows, now, { kit: 'kit1' });
    const cd = activeCooldowns(budget, now);
    assert.deepEqual(cd, []);
});

test('activeCooldowns: kit SHA mismatch filters out old-kit failures', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const rows = [
        { id: 'imp_1', repo: 'fire', issue: 1, kitSha: 'old', startedAt: new Date(now - 5 * 3600_000).toISOString(), gate: { pass: false, reasons: ['lint exit 1'] } },
        { id: 'imp_2', repo: 'fire', issue: 1, kitSha: 'old', startedAt: new Date(now - 3 * 3600_000).toISOString(), gate: { pass: false, reasons: ['lint exit 1'] } },
    ];
    const budget = loopBudget(rows, now, { kit: 'new' });
    const cd = activeCooldowns(budget, now);
    assert.deepEqual(cd, []);
});

test('activeCooldowns: output contains only repo slug and ISO cooldownUntil', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const rows = [
        { id: 'imp_1', repo: 'fire', issue: 1, kitSha: 'kit1', startedAt: new Date(now - 5 * 3600_000).toISOString(), gate: { pass: false, reasons: ['lint exit 1'] } },
        { id: 'imp_2', repo: 'fire', issue: 1, kitSha: 'kit1', startedAt: new Date(now - 3 * 3600_000).toISOString(), gate: { pass: false, reasons: ['lint exit 1'] } },
    ];
    const budget = loopBudget(rows, now, { kit: 'kit1' });
    const cd = activeCooldowns(budget, now);
    assert.equal(cd.length, 1);
    assert.equal(Object.keys(cd[0]).length, 2);
    assert.ok('repo' in cd[0]);
    assert.ok('cooldownUntil' in cd[0]);
    assert.match(cd[0].cooldownUntil, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

const STALE_NOW = Date.parse('2026-11-26T12:00:00Z');
const failedRun = (issue, hoursAgo, extra = {}) => ({
    id: `imp_${issue}_${hoursAgo}`, repo: 'r', issue, startedAt: new Date(STALE_NOW - hoursAgo * 3600_000).toISOString(),
    sourceBriefHash: 'old', gate: { pass: false, reasons: ['tests exit 1'] }, ...extra,
});
const unchanged = { closed: false, mergedAt: null, briefHash: 'old' };
const cooledWith = (rows, byIssue = {}) => 'r' in loopBudget(rows, STALE_NOW, { evidence: (repo, issue) => byIssue[issue] ?? unchanged }).cooldown;

test('loopBudget keeps the cooldown for two failures on open issues with unchanged briefs', () => {
    assert.ok(cooledWith([failedRun(1, 3), failedRun(2, 2)]));
});

for (const [label, change] of [
    ['its issue is closed', { closed: true }],
    ['a PR merged since the run covers its issue', { mergedAt: new Date(STALE_NOW - 3600_000).toISOString() }],
    ['the brief has changed', { briefHash: 'new' }],
]) {
    test(`loopBudget drops a failure from the streak when ${label}`, () => {
        assert.equal(cooledWith([failedRun(1, 3), failedRun(2, 2)], { 2: { ...unchanged, ...change } }), false);
    });
}

test('loopBudget counts a failure when it cannot tell whether it is stale', () => {
    const rows = [failedRun(1, 3), failedRun(2, 2, { sourceBriefHash: undefined })];
    assert.ok(cooledWith(rows, { 2: { ...unchanged, briefHash: 'new' } }), 'row recorded no brief hash');
    assert.ok(cooledWith([failedRun(1, 3), failedRun(2, 2)], { 2: { ...unchanged, briefHash: null } }), 'no current brief');
    assert.ok('r' in loopBudget(rows, STALE_NOW, { evidence: () => null }).cooldown, 'lookup failed');
    assert.ok(cooledWith(rows, { 2: { ...unchanged, mergedAt: new Date(STALE_NOW - 9 * 3600_000).toISOString() } }), 'merge predates the run');
});

test('loopBudget on mixed histories looks past stale failures but never past a pass', () => {
    const closed = { ...unchanged, closed: true };
    assert.ok(cooledWith([failedRun(1, 4), failedRun(2, 3), failedRun(3, 2)], { 3: closed }), 'two live failures remain');
    assert.equal(cooledWith([failedRun(1, 40), failedRun(2, 30), failedRun(3, 2)], { 3: closed }), false, 'what remains is over 24 h old');
    const pass = failedRun(3, 2, { gate: { pass: true } });
    assert.equal(cooledWith([failedRun(1, 4), failedRun(2, 3), pass], { 3: closed }), false, 'a pass on a closed issue still ends the streak');
});

test('loopBudget asks for evidence only about failures that can still cool a repo, and leaves other budgets alone', () => {
    const rows = [failedRun(1, 60), failedRun(2, 50), failedRun(3, 3, { repo: 's' }), failedRun(4, 2, { repo: 's' })];
    const asked = [];
    const b = loopBudget(rows, STALE_NOW, { evidence: (repo, issue) => { asked.push(`${repo}#${issue}`); return unchanged; } });
    assert.deepEqual(asked, ['s#4', 's#3']);
    assert.deepEqual(Object.keys(b.cooldown), ['s']);
    assert.equal(b.runsLast24h, 2, 'the daily cap still counts every run');
});

test('briefSourceHash ignores line endings and outer whitespace only', () => {
    assert.equal(briefSourceHash('a\r\nb\n'), briefSourceHash('a\nb'));
    assert.notEqual(briefSourceHash('a\nb'), briefSourceHash('a\nc'));
    assert.equal(isStaleFailure(failedRun(1, 1), undefined), false);
});

test('coveringMergeAt matches a Fixes line or a closing reference in the same repo', () => {
    const ref = (name) => [{ number: 7, repository: { name, owner: { login: 'nitsuah' } } }];
    const prs = [
        { body: 'Fixes #7', mergedAt: '2026-11-01T00:00:00Z' },
        { body: '', closingIssuesReferences: ref('r'), mergedAt: '2026-11-02T00:00:00Z' },
        { body: '', closingIssuesReferences: ref('other'), mergedAt: '2026-11-03T00:00:00Z' },
        { body: 'Fixes #7', mergedAt: null },
    ];
    assert.equal(coveringMergeAt(prs, 7, 'nitsuah/r'), '2026-11-02T00:00:00Z');
    assert.equal(coveringMergeAt(prs, 8, 'nitsuah/r'), null);
});

test('configNumber accepts non-negative numbers from config.json and falls back on anything else', () => {
    assert.equal(configNumber({ dailyCap: 400 }, 'dailyCap', 100), 400);
    assert.equal(configNumber({ dailyCap: '250' }, 'dailyCap', 100), 250);
    assert.equal(configNumber({ cooldownMs: 0 }, 'cooldownMs', 5), 0);
    for (const bad of [undefined, null, 'x', '', -1, NaN, Infinity, true, {}]) assert.equal(configNumber({ dailyCap: bad }, 'dailyCap', 100), 100);
    assert.equal(configNumber(undefined, 'dailyCap', 100), 100);
});

test('floatConcurrency floats 3..5 lanes by queue depth and backs off on infra failures', () => {
    const now = Date.parse('2026-11-28T10:00:00Z');
    const run = (min, infra) => ({ startedAt: new Date(now - min * 60_000).toISOString(), ...(infra ? { infra: true } : {}) });
    const healthy = [run(5), run(10), run(20), run(30)];
    assert.equal(floatConcurrency({ base: 3, burst: 2, repos: 0, rows: healthy, now }), 0);
    assert.equal(floatConcurrency({ base: 3, burst: 2, repos: 2, rows: healthy, now }), 2);
    assert.equal(floatConcurrency({ base: 3, burst: 2, repos: 3, rows: healthy, now }), 3);
    assert.equal(floatConcurrency({ base: 3, burst: 2, repos: 4, rows: healthy, now }), 4);
    assert.equal(floatConcurrency({ base: 3, burst: 2, repos: 9, rows: healthy, now }), 5);
    // 1 in 5 infra (20%): one extra lane at most.
    assert.equal(floatConcurrency({ base: 3, burst: 2, repos: 9, rows: [...healthy, run(15, true)], now }), 4);
    // 2 in 4 infra (50%): no burst.
    assert.equal(floatConcurrency({ base: 3, burst: 2, repos: 9, rows: [run(5, true), run(6, true), run(7), run(8)], now }), 3);
    // Runs older than an hour and samples under 4 don't throttle.
    assert.equal(floatConcurrency({ base: 3, burst: 2, repos: 9, rows: [run(90, true), run(95, true), run(99, true), run(100, true)], now }), 5);
    assert.equal(floatConcurrency({ base: 3, burst: 2, repos: 9, rows: [run(5, true), run(6, true)], now }), 5);
});

test('loopBudget: a gate failure marked infra (model switch) never starts a repo cooldown', async () => {
    const { loopBudget } = await import('./lib.mjs');
    const at = (m) => new Date(Date.now() - m * 60_000).toISOString();
    const row = (id, m, infra) => ({ id, repo: 'fire', issue: 1, startedAt: at(m), endedAt: at(m - 1), gate: { pass: false, reasons: ['no commits'] }, ...(infra ? { infra: 'model-switch' } : {}) });
    const both = loopBudget([row('imp_1', 30, true), row('imp_2', 20, true)]);
    const real = loopBudget([row('imp_1', 30, false), row('imp_2', 20, false)]);
    assert.equal(both.cooldown.fire, undefined);
    assert.ok(real.cooldown.fire, 'two real gate failures still cool the repo down');
});
