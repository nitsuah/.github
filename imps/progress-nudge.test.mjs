import { test } from 'node:test';
import assert from 'node:assert/strict';
import { progressNudge } from './lib.mjs';

test('progressNudge: one edit nudge at half the no-edit budget, never after an edit', () => {
    const sent = new Set();
    assert.equal(progressNudge({ toolTurns: 9, edited: false, noEditByTurn: 20, sent }), null);
    const n = progressNudge({ toolTurns: 10, edited: false, noEditByTurn: 20, sent });
    assert.match(n, /10 tool turns and no file edited/);
    assert.match(n, /10 more turns/);
    assert.equal(progressNudge({ toolTurns: 11, edited: false, noEditByTurn: 20, sent }), null);
    assert.equal(progressNudge({ toolTurns: 10, edited: true, noEditByTurn: 20, sent: new Set() }), null);
    assert.equal(progressNudge({ toolTurns: 10, edited: false, noEditByTurn: 0, sent: new Set() }), null);
    // small budgets never nudge before turn 4
    assert.equal(progressNudge({ toolTurns: 3, edited: false, noEditByTurn: 6, sent: new Set() }), null);
    assert.match(progressNudge({ toolTurns: 4, edited: false, noEditByTurn: 6, sent: new Set() }), /Progress check/);
});

test('progressNudge: one budget reminder at 75% of maxTurns', () => {
    const sent = new Set(['edit']);
    assert.equal(progressNudge({ toolTurns: 29, edited: true, maxTurns: 40, sent }), null);
    assert.match(progressNudge({ toolTurns: 30, edited: true, maxTurns: 40, sent }), /10 tool turns left of 40/);
    assert.equal(progressNudge({ toolTurns: 31, edited: true, maxTurns: 40, sent }), null);
    assert.equal(progressNudge({ toolTurns: 30, edited: true, maxTurns: 0, sent: new Set() }), null);
});

test('progressNudge text carries no path or input', () => {
    const n = progressNudge({ toolTurns: 10, edited: false, noEditByTurn: 20, sent: new Set() });
    assert.ok(!/[\\/]\w+\.\w+/.test(n));
});
