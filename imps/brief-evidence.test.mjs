// node --test imps/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { briefAsksGitHubRead, briefProblem } from './lib.mjs';
import { dueProposals, evidenceLines } from './felguard-rsi.mjs';
import { proposeRsiIssues, gateReasonLines } from './rsi/rsi-lib.mjs';

const brief = (body) => `---\nrepo: x\nissue: 1\nallow: src/a.js\ntest: npm test\n---\n${body}`;

test('readiness hold: briefs that send the imp to GitHub items are held', () => {
    for (const t of [
        'Samples: a#1. Read the newest `<!-- imp-run -->` record on each.',
        "Use the notes above and the sample issues' gate reasons.",
        'Check the comments on #412 for the repro.',
        'Read the CodeRabbit thread on https://github.com/o/r/pull/3 first.',
        'Read the gate reasons for each sample issue.',
    ]) {
        assert.ok(briefAsksGitHubRead(t), t);
        assert.match(briefProblem(brief(`## The fix\nEdit src/a.js. ${t}`)), /cannot open .*paste the evidence/, t);
    }
});

test('readiness hold: ordinary briefs that cite issues or read files pass', () => {
    for (const t of [
        'Fix the bug reported in #123 by reading src/a.js.',
        'Open `src/a.js` and check the record parser in parse() for each line.',
        'Add a read-only live issue-count runner for #311.',
        'Extend the test for issue #311.',
        'check records in src/db.ts for each user',
    ]) assert.equal(briefAsksGitHubRead(t), null, t);
    assert.equal(briefProblem(brief('## The fix\nEdit `src/a.js` so parse() returns early.')), null);
});

test('kill switch IMPS_BRIEF_GHREAD=0 lifts the hold', () => {
    const b = brief('## The fix\nEdit src/a.js. Check the comments on #412.');
    process.env.IMPS_BRIEF_GHREAD = '0';
    try { assert.equal(briefProblem(b), null); } finally { delete process.env.IMPS_BRIEF_GHREAD; }
    assert.ok(briefProblem(b));
});

test('felguard proposals inline what felguard saw and pass the hold', () => {
    const now = Date.parse('2026-12-02T00:00:00Z');
    const tri = (ref, why, title) => ({ event: 'triage', at: '2026-12-01T20:00:00Z', ref, cls: 'infra', status: 'applied', why, title });
    const log = [tri('a#1', 'old reason'), tri('a#1', 'router stalled at turn 0 (watchdog first-reply)', 'Fix thing'), tri('b#2', 'model switch mid-run'), tri('c#3', '')];
    const [p] = dueProposals({ log, now });
    assert.match(p.brief, /Evidence \(from felguard's triage log/);
    assert.match(p.brief, /- a#1 "Fix thing": router stalled at turn 0/);
    assert.doesNotMatch(p.brief, /old reason/);
    assert.match(p.brief, /- c#3: no reason recorded/);
    assert.equal(briefAsksGitHubRead(p.brief), null);
    assert.deepEqual(evidenceLines([], ['z#9']).slice(1), ['- z#9: no triage record']);
});

test('RSI struggle briefs inline the gate reasons and pass the hold', () => {
    const struggling = [{ repo: 'merman', runs: 12, merged: 1, passed: 1, gated: 4, notes: ['2 runs here failed their tests at the gate.'], samples: ['merman#54'], week: '2026-W49', reasons: { 'tests exit N': 2, 'lint exit N': 1, 'no commits': 0 } }];
    const [p] = proposeRsiIssues({ struggling, dailyCap: 3 });
    assert.match(p.brief, /Gate reasons in those runs \(count\):\n- tests exit N \(2\)\n- lint exit N \(1\)/);
    assert.doesNotMatch(p.brief, /no commits \(0\)/);
    assert.equal(briefAsksGitHubRead(p.brief), null);
    assert.deepEqual(gateReasonLines({}), []);
});
