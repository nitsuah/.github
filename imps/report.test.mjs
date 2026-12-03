// node --test imps/*.test.mjs   (no deps)
// Tests for report.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { report, triageWork, repoTable, tokenTable, kitTable } from './lib.mjs';

test('report tallies runs, tokens, error kinds and recurring gate failures', () => {
    const rows = [
        { id: 'r1', repo: 'fire', issue: 166, model: 'MAX', metrics: { turns: 47, served: ['a', 'b'], tokens: { input: 788, cacheRead: 0, output: 5 }, errorKinds: { 'edit-miss': 7 } }, gate: { pass: false, reasons: ['diff 129 lines > 40'] } },
        { id: 'r2', repo: 'fire', issue: 166, model: 'MAX', metrics: { turns: 12, served: ['a'], tokens: { input: 100, cacheRead: 50, output: 9 }, errorKinds: { 'edit-miss': 1 } }, gate: { pass: true, reasons: [] }, outcome: 'merged' },
    ];
    const out = report(rows);
    assert.match(out, /runs 2 · gate pass 1 · merged 1/);
    assert.match(out, /tokens in 888 \(cache read 50\) · out 14/);
    assert.match(out, /edit-miss 8/);
    assert.match(out, /diff N lines > N ×1/);
    assert.match(out, /\| r1 \| fire#166 \|/);
});

test('triageWork: idle when nothing is open, otherwise says why', () => {
    assert.deepEqual(triageWork({}), { work: false, reasons: [], unbriefed: [] });
    const issue = (o) => ({ repo: 'fire', number: 1, title: 'x', labels: ['bug'], comments: [], ...o });
    assert.equal(triageWork({ issues: [issue({ comments: ['<!-- imp-triage -->'] })] }).work, false);
    assert.equal(triageWork({ issues: [issue({ labels: ['bug', 'imp:ready'] })] }).work, false);
    assert.equal(triageWork({ issues: [issue({ repo: 'kryptos' }), issue({ title: 'Revisit: foo' })] }).work, false);
    assert.deepEqual(triageWork({ issues: [issue({ number: 7 })] }).unbriefed, ['fire#7']);
    const r = triageWork({ impPRs: [{ labels: ['imp'] }, { labels: ['imp', 'imp:needs-human'] }], failed: [issue({})] });
    assert.equal(r.reasons.length, 3);
});

test('repoTable counts issues, bugs, PRs and imp labels per repo, with a total row', () => {
    const issue = (repo, ...labels) => ({ repository: { name: repo }, labels: labels.map((name) => ({ name })) });
    const t = repoTable([issue('fire', 'bug', 'imp:ready'), issue('fire'), issue('vhs', 'bug', 'imp:failed')], [{ repository: { name: 'fire' }, labels: [{ name: 'imp' }] }]);
    assert.deepEqual(t[0], { repo: 'fire', issues: 2, bugs: 1, prs: 1, impPrs: 1, ready: 1, failed: 0 });
    assert.deepEqual(t.at(-1), { repo: 'TOTAL', issues: 3, bugs: 2, prs: 1, impPrs: 1, ready: 1, failed: 1 });
});

test('tokenTable estimates killed runs from the median input per turn and totals the waste', () => {
    const run = (id, m, gate) => ({ id, repo: 'r', issue: 1, startedAt: '2026-10-23T00:00:00Z', metrics: m, gate });
    const ok = run('imp_1', { turns: 10, toolTurns: 10, unmetered: false, tokens: { input: 300_000 }, durationMs: 60000 }, { pass: true });
    const killed = run('imp_2', { turns: 0, toolTurns: 40, unmetered: true, tokens: { input: 0 }, end: 'killed-max-turns' }, undefined);
    const t = tokenTable([ok, killed]);
    assert.equal(t.medianInPerTurn, 30_000);
    assert.equal(t.lines[1].input, 1_200_000);
    assert.equal(t.lines[1].estimated, true);
    assert.equal(t.totals.wastedInput, 1_200_000);
});

test('kitTable groups runs by kit sha and shows which gate failures appeared or went away', () => {
    const run = (id, kitSha, t, gate, pr) => ({ id, repo: 'r', issue: 1, startedAt: t, kitSha, gate, pr });
    const t = kitTable([
        run('imp_1', 'aaa', '2026-10-28T00:00:00Z', { pass: false, reasons: ['no commits', 'diff 70 lines > 60'] }),
        run('imp_2', 'aaa', '2026-10-28T01:00:00Z', { pass: false, reasons: ['no commits'] }),
        run('imp_3', 'bbb', '2026-10-28T05:00:00Z', { pass: true, reasons: [] }, 'https://x/pull/1'),
        run('imp_4', 'bbb', '2026-10-28T06:00:00Z', { pass: false, reasons: ['lint exit 1'] }),
        { id: 'imp_5', repo: 'r', issue: 1, startedAt: '2026-10-28T07:00:00Z', gate: { pass: true } },
    ]);
    assert.deepEqual(t.map((k) => [k.kit, k.runs, k.pass, k.pr]), [['aaa', 2, 0, 0], ['bbb', 2, 1, 1]]);
    assert.deepEqual(t[0].top, ['no commits x2', 'diff N lines > N x1']);
    assert.deepEqual(t[1].newReasons, ['lint exit N']);
    assert.deepEqual(t[1].gone.sort(), ['diff N lines > N', 'no commits']);
});
