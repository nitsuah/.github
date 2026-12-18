// Salvage (pipeline study 2026-12-01): 99 of 234 gate failures were "tests exit N" on committed, in-scope work
// and were thrown away. Those runs become draft PRs the fix sweep finishes; everything else still fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { salvageEligible, salvageGateItem, SALVAGE_LABEL } from './lib.mjs';
import { assessPr, HUMAN_AFTER_MS, MIN_AGE_MS } from './guards/demonguard.mjs';

const g = (reasons, files = ['src/a.js']) => ({ pass: false, reasons, files });

test('salvageEligible: committed work failing only tests or lint is salvaged', () => {
    assert.equal(salvageEligible(g(['tests exit 1'])), true);
    assert.equal(salvageEligible(g(['tests exit 1', 'lint exit 2'])), true);
    assert.equal(salvageEligible(g(['lint exit 1'])), true);
    assert.equal(salvageEligible(g(['tests exit 217'])), true);
});

test('salvageEligible: no work, dirty, oversized, scope, denied, trailer, mismatch and passes are never salvaged', () => {
    for (const reasons of [['no commits', 'tests not run'], ['edits left uncommitted'], ['diff 240 lines > 180', 'tests exit 1'],
        ['outside scope site/index.html'], ['denied path .github/workflows/sast.yml'], ['commit missing imp trailer', 'tests exit 1'],
        ['served model mismatch: served x, outside expected nemotron'], ['high-risk path a (auth) is not named in allow:'], ['tests not run']]) {
        assert.equal(salvageEligible(g(reasons)), false, reasons.join('; '));
    }
    assert.equal(salvageEligible(g(['tests exit 1'], [])), false, 'no files');
    assert.equal(salvageEligible({ pass: true, reasons: [], files: ['a'] }), false);
    assert.equal(salvageEligible(null), false);
    assert.equal(SALVAGE_LABEL, 'imp:salvage');
});

test('salvageGateItem: a failing salvaged row yields one ci item with the gate output; otherwise null', () => {
    const it = salvageGateItem({ salvaged: true, gate: { pass: false, reasons: ['tests exit 1'], testTail: 'FAIL a.test.js' } });
    assert.equal(it.id, 'ci:imp-gate');
    assert.equal(it.kind, 'ci');
    assert.match(it.text, /tests exit 1/);
    assert.match(it.text, /FAIL a\.test\.js/);
    assert.equal(salvageGateItem({ salvaged: true, gate: { pass: true, reasons: [] } }), null);
    assert.equal(salvageGateItem({ salvaged: 'ready', gate: { pass: false, reasons: ['tests exit 1'] } }), null);
    assert.equal(salvageGateItem({ gate: { pass: false, reasons: ['tests exit 1'] } }), null);
});

test('demonguard leaves a draft to the fix sweep, and hands it to a human after a day', () => {
    const now = Date.parse('2026-12-02T00:00:00Z');
    const base = { now, state: 'OPEN', risk: 'low', isDraft: true, verdict: 'approve', trust: { ok: true, reason: 'ok' } };
    assert.equal(assessPr({ ...base, createdAt: new Date(now - MIN_AGE_MS * 2).toISOString() }).action, 'wait-fix');
    assert.equal(assessPr({ ...base, createdAt: new Date(now - HUMAN_AFTER_MS - 60_000).toISOString() }).action, 'needs-human');
});
