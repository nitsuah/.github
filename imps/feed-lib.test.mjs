import test from 'node:test';
import assert from 'node:assert/strict';
import { feedHold, fedOutcome, parseVerdict, repoPaused } from './feed-lib.mjs';

test('feedHold stops on a full queue, the cap, an open circuit or a failing router', () => {
    const now = Date.parse('2026-12-02T08:00:00Z');
    const rows = (infra, ok) => [...Array(infra).fill({ infra: 'model-switch' }), ...Array(ok).fill({})].map((r) => ({ ...r, startedAt: '2026-12-02T07:30:00Z' }));
    assert.equal(feedHold({ ready: 2, filedToday: 0, rows: rows(1, 4), now }), null);
    assert.match(feedHold({ ready: 6, filedToday: 0, now }), /queue has 6/);
    assert.match(feedHold({ ready: 0, filedToday: 8, now }), /daily cap/);
    assert.match(feedHold({ ready: 0, filedToday: 0, now, circuitOpen: true }), /circuit/);
    assert.match(feedHold({ ready: 0, filedToday: 0, rows: rows(3, 1), now }), /router unhealthy/);
});

test('a repo pauses after 2 of its last 3 fed issues fail, and outcomes come from the issue', () => {
    const at = '2026-12-02T00:00:00Z';
    const now = Date.parse('2026-12-02T08:00:00Z');
    const fed = (...o) => o.map((outcome) => ({ repo: 'fire', outcome, at }));
    assert.equal(repoPaused(fed('failed', 'done', 'failed'), 'fire', now), true);
    assert.equal(repoPaused(fed('failed', 'done', 'done', ''), 'fire', now), false);
    assert.equal(repoPaused(fed('failed', 'failed'), 'fire', now + 4 * 86400_000), false);
    assert.equal(fedOutcome({ state: 'OPEN', labels: ['imp:failed'] }), 'failed');
    assert.equal(fedOutcome({ state: 'CLOSED', stateReason: 'COMPLETED' }), 'done');
    assert.equal(fedOutcome({ state: 'CLOSED', stateReason: 'NOT_PLANNED' }), 'failed');
    assert.equal(fedOutcome({ state: 'OPEN', labels: ['imp:ready'] }), '');
});

test('parseVerdict fails closed', () => {
    assert.equal(parseVerdict('VERDICT: ok\nFine.').ok, true);
    assert.equal(parseVerdict('**VERDICT:** reject\nAlready done.').ok, false);
    assert.equal(parseVerdict('Looks ok to me').ok, false);
    assert.equal(parseVerdict('').ok, false);
});
