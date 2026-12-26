// node --test imps/statusline-pipe.test.mjs   (no deps)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { felguardState, dayOutcomes, readOwnerItems, waiting, conciseRows, pipelineRow, agentsRow, attentionRow, fit, readPrCache, swarmState, stageCounts } from './statusline-pipe.mjs';

const MIN = 60_000;
const now = Date.parse('2026-12-16T12:00:00Z');
const swarm = { leads: 4, queued: 1, runners: 3, merged: 12, failed: 0, oldest: 20 * MIN };
const d = { now, lock: null, health: { state: 'ok', lastCycle: now - 10 * MIN }, running: [{ t0: now - 5 * MIN }], prs: [], cycle: { queued: 3, picked: [] }, day: { pr: 2, fail: 3 } };
const pr = (stage, ageMin, extra = {}) => ({ ref: `r#${ageMin}`, stage, since: now - ageMin * MIN, ...extra });
const cache = (prs) => ({ at: now, prs });
const strip = (s) => s.replace(/\u001b\[[0-9;]*m/g, '');
const iso = (min) => new Date(now - min * MIN).toISOString();
let seq = 0;
const run = (issue, o = {}) => ({ id: `imp_${++seq}`, repo: 'r', issue, startedAt: iso(120), endedAt: iso(100), gate: { pass: false, reasons: ['tests exit 1'] }, ...o });
const landed = (issue, o = {}) => run(issue, { gate: { pass: true }, pr: `https://x/pull/${issue}`, outcome: 'merged', mergedAt: iso(30), ...o });
const rows = (o) => conciseRows({ d, swarm, color: false, now, ...o });

test('all healthy: pipeline and agents rows only, no attention row', () => {
    const out = rows({ cache: cache([pr('gate', 2), pr('review', 5), pr('ci', 8), pr('ci', 9), pr('merge', 1)]), runs: [landed(1), run(2), run(3), run(4)] });
    assert.equal(out.length, 2);
    assert.equal(out[0], '⛭ queue 4 → build 4/7 → gate 1 → review 1 → ci 2 → merge 1 ▸ 24h 13✓ 3✗');
    assert.equal(out[1], '● warlock ● imps ○ bugbot ● swarm 4·3');
});

test('the stage with the oldest over-limit item is the bottleneck, amber then red; empty stages are dim', () => {
    const stages = stageCounts({ d, swarm, cache: cache([pr('ci', 41), pr('review', 35), pr('merge', 3)]), now });
    assert.match(pipelineRow({ stages, color: false, now }), /ci 1 → merge 1 ▸ .*\[bottleneck: ci 41m\]$/);
    const amber = pipelineRow({ stages, color: true, now });
    assert.ok(amber.includes('\u001b[33mci 1\u001b[0m') && amber.includes('\u001b[33m[bottleneck: ci 41m]'));
    const red = stageCounts({ d, swarm, cache: cache([pr('ci', 75)]), now });
    assert.ok(pipelineRow({ stages: red, color: true, now }).includes('\u001b[31m[bottleneck: ci 75m]'));
    const none = pipelineRow({ stages: stageCounts({ d, swarm, cache: cache([pr('ci', 3)]), now }), color: true, now });
    assert.ok(!none.includes('bottleneck') && none.includes('\u001b[2mgate 0'));
});

test('missing cache: PR stages show a dash and never name a bottleneck', () => {
    const out = rows({ cache: null });
    assert.match(out[0], /gate – → review – → ci – → merge – ▸/);
    assert.ok(!out[0].includes('bottleneck'));
    assert.equal(readPrCache(mkdtempSync(join(tmpdir(), 'sl-'))), null);
});

test('a stale agent is red: warlock cycle older than 2 h with a skip reason, bugbot erroring, vuln train stopped', () => {
    const stale = { ...d, health: { state: 'stale', lastCycle: now - 3 * 3600e3, skip: '9router not up after 10 min' }, running: [] };
    const bug = { errorsLastHour: 3, blocked: [], lastAt: null };
    const vuln = { open: 2, running: 0, attention: [], lastTick: { t: new Date(now - 3 * 3600e3).toISOString() } };
    const out = rows({ d: stale, bugbot: bug, vuln });
    assert.equal(out[1], '✖ warlock ○ imps ✖ bugbot ✖ vuln ● swarm 4·3');
    assert.ok(agentsRow([{ name: 'warlock', state: 'error' }, { name: 'imps', state: 'work' }], { color: true }).includes('\u001b[31m✖'));
    assert.equal(rows({ d: { ...stale, lock: { startedAt: now } } })[1].slice(0, 9), '● warlock');
});

test('24h ✓ is PRs merged in the window, whenever the run started', () => {
    const late = landed(1, { startedAt: iso(5 * 1440), endedAt: iso(5 * 1440), mergedAt: iso(10) });
    const runs = [late, landed(2), landed(2), landed(3, { mergedAt: iso(25 * 60) }), landed(4, { outcome: 'open', mergedAt: undefined })];
    assert.deepEqual(dayOutcomes(runs, now), { merged: 2, failed: 0 });
});

test('24h ✗ is issues that truly failed: once each, no infra, retries, skips or later successes', () => {
    const failed = (runs) => dayOutcomes(runs, now).failed;
    assert.equal(failed([run(1), run(1), run(2)]), 2, 'repeated attempts count once per issue');
    assert.equal(failed([run(1, { infra: 'api-error' }), run(2, { retriedBy: 'imp_9' }), run(3, { gate: null, metrics: { end: 'brief-broken' } }),
        run(4, { gate: null, metrics: { end: 'spawn-failed' } }), run(5, { gate: null, outcome: 'commit-recovery-failed' }), run(6, { gate: null, endedAt: null })]), 0);
    assert.equal(failed([run(1, { gate: { pass: false, reasons: ['no commits'] }, metrics: { end: 'success', turns: 1 } })]), 0, 'free stall');
    assert.equal(failed([run(1), landed(1, { startedAt: iso(60) }), run(2), landed(2, { startedAt: iso(60), outcome: 'open' })]), 0, 'a later attempt landed');
    assert.equal(failed([landed(1, { startedAt: iso(300), mergedAt: iso(200) }), run(1)]), 1, 'a failure after an earlier merge still counts');
    assert.equal(failed([run(1, { gate: null, metrics: { end: 'script-failed' } }), landed(2, { outcome: 'abandoned', mergedAt: undefined }),
        landed(3, { outcome: 'closed-duplicate', mergedAt: undefined })]), 2);
    assert.equal(failed([run(1, { startedAt: iso(30 * 60), endedAt: iso(29 * 60) })]), 0, 'outside the window');
});

test('need you is owner-only; bot review fixes and red checks are counted as to fix', () => {
    const c = cache([pr('ci', 70, { need: 'fix', ref: 'a#1' }), pr('review', 5, { need: 'owner', ref: 'a#2' }), pr('review', 5, { need: 'fix', ref: 'a#3' })]);
    const out = waiting({
        cache: c, owner: ['nitsuah/b#4', 'b#5'],
        d: { prs: [{ repo: 'a', pr: 1, needsYou: true, parked: true }, { repo: 'a', pr: 6, needsYou: true, parked: true }, { repo: 'a', pr: 7, needsYou: true }] },
        bugbot: { blocked: [{ pr: 'a#3' }, { pr: 'a#2' }] },
        vuln: { attention: [{ r: { repo: 'o/v', number: 8 }, a: { action: 'needs-human' } }, { r: { repo: 'o/v', number: 9 }, a: { action: 'needs-fix' } }] },
    });
    assert.deepEqual(out.you, ['b#4', 'b#5', 'a#2', 'a#6', 'v#8']);
    assert.equal(out.fix, 4, 'a#1, a#3, a#7, v#9');
});

test('readOwnerItems: the felguard digest refs while fresh', () => {
    const h = mkdtempSync(join(tmpdir(), 'sl-own-'));
    assert.deepEqual(readOwnerItems(h, now), []);
    writeFileSync(join(h, 'felguard-owner.json'), JSON.stringify({ at: iso(60), refs: ['a#1'] }));
    assert.deepEqual(readOwnerItems(h, now), ['a#1']);
    assert.deepEqual(readOwnerItems(h, now + 3 * 24 * 60 * MIN), []);
});

test('attention row: count, first two refs, +N, and aggregated error counts', () => {
    const c = cache([pr('ci', 70), pr('ci', 80), pr('ci', 90, { need: 'fix' }), pr('review', 5, { need: 'owner', ref: 'stash#9' })]);
    const dd = { ...d, prs: [{ repo: 'ats-fill', pr: 373, needsYou: true, parked: true }, { repo: '.github', pr: 836, needsYou: true, parked: true }] };
    const bug = { errorsLastHour: 1, blocked: [{ pr: 'vigil#3', why: '2 blocking' }], lastAt: now };
    const out = rows({ d: dd, cache: c, bugbot: bug });
    assert.equal(out[2], '⚠ 3 need you: stash#9 ats-fill#373 +1 · 2 to fix · 2 stale CI · 1 bugbot err/h');
    assert.equal(attentionRow({ you: [], errors: [{ n: 0, what: 'x' }] }), null);
    assert.equal(strip(attentionRow({ you: [], errors: [{ n: 2, what: 'stale CI' }] })), '⚠ 2 stale CI');
});

test('fit: cuts to the visible width with an ellipsis and closes colour; short rows untouched', () => {
    const long = `\u001b[32m${'a'.repeat(150)}\u001b[0m tail`;
    const cut = fit(long, 110);
    assert.equal(strip(cut).length, 110);
    assert.ok(strip(cut).endsWith('…') && cut.endsWith('\u001b[0m'));
    assert.equal(fit('short', 110), 'short');
    assert.ok(rows({ cache: cache([]), d: { ...d, prs: Array.from({ length: 9 }, (_, i) => ({ repo: 'x'.repeat(30), pr: i, parked: true })) } }).every((r) => r.length <= 110));
});

test('swarmState: leads from running:, runners without summary or exit= inside 3 h, 24 h ledger totals', () => {
    const h = mkdtempSync(join(tmpdir(), 'sl-swarm-'));
    const pmo = join(h, 'pmo');
    mkdirSync(join(h, 'swarm'));
    mkdirSync(pmo);
    writeFileSync(join(h, 'swarm', 'QUEUE.md'), 'running: fire (2), vigil, stash\nnext (approved): a, b\n');
    writeFileSync(join(h, 'swarm', 'ledger.jsonl'), [
        { date: '2026-12-16', merged: 4, runner_fail: 7, closed_unmerged: 2, merged_imp: 1, closed_imp: 1 }, { date: '2026-12-16', merged: 4, runner_fail: 3 }, { date: '2026-12-01', merged: 9, closed_unmerged: 9 },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const mk = (name, { log, summary, ageH = 0 }) => {
        writeFileSync(join(pmo, `${name}.prompt.md`), 'p');
        if (log != null) writeFileSync(join(pmo, `${name}.log`), log);
        if (summary) writeFileSync(join(pmo, `${name}.summary.md`), 's');
        const t = new Date(now - ageH * 3600e3);
        utimesSync(join(pmo, `${name}.prompt.md`), t, t);
    };
    mk('live', { log: 'working' });
    mk('nolog', {});
    mk('done', { log: 'x exit=0' });
    mk('sum', { log: 'x', summary: true });
    mk('old', { log: 'x', ageH: 4 });
    const s = swarmState({ swarm: join(h, 'swarm'), pmo, now });
    assert.deepEqual([s.leads, s.queued, s.runners, s.merged, s.failed], [3, 2, 2, 7, 1]);
    assert.deepEqual(swarmState({ swarm: join(h, 'none'), pmo: join(h, 'none'), now }), { leads: 0, queued: 0, runners: 0, merged: 0, failed: 0, oldest: 0 });
});

test('a quiet or sleeping warlock is dim, not red: stale with no skip reason', () => {
    const quiet = { ...d, health: { state: 'down', lastCycle: now - 9 * 3600e3, skip: null }, running: [] };
    assert.equal(strip(rows({ d: quiet })[1]), '○ warlock ○ imps ○ bugbot ● swarm 4·3');
});

test('felguard dot: green if it acted within 2 h, red only on an error row or a failed run, dim otherwise', () => {
    const at = (min) => new Date(now - min * MIN).toISOString();
    const fg = (min, event = 'triage', status) => ({ at: at(min), event, ...(status ? { status } : {}) });
    const run = (min, event) => ({ at: at(min), event });
    assert.equal(felguardState([], now), 'idle');
    assert.equal(felguardState([fg(90)], now), 'work');
    assert.equal(felguardState([fg(121)], now), 'idle');
    assert.equal(felguardState([fg(600)], now, [run(5, 'felguard')]), 'idle');
    assert.equal(felguardState([fg(5, 'remedy', 'applied'), fg(1, 'remedy', 'error')], now), 'error');
    assert.equal(felguardState([fg(1, 'remedy', 'error'), fg(0, 'outcome')], now), 'work');
    assert.equal(felguardState([fg(30)], now, [run(10, 'felguard-error')]), 'error');
    assert.equal(felguardState([fg(30)], now, [run(10, 'felguard-error'), run(3, 'felguard')]), 'work');
    assert.equal(felguardState([fg(5)], now, [run(50, 'felguard-error')]), 'work');
    assert.equal(felguardState([], now, [run(10, 'felguard-error')]), 'error');
    assert.equal(felguardState([{ at: 'garbage' }], now), 'idle');
    assert.equal(strip(rows({ felguard: [fg(5)] })[1]), '● warlock ● imps ● felguard ○ bugbot ● swarm 4·3');
    assert.equal(strip(rows({ felguard: [fg(300)] })[1]), '● warlock ● imps ○ felguard ○ bugbot ● swarm 4·3');
    assert.equal(strip(rows({ felguard: [fg(300)], dispatch: [run(2, 'felguard-error')] })[1]), '● warlock ● imps ✖ felguard ○ bugbot ● swarm 4·3');
});
