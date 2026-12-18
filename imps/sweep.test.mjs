// node --test imps/*.test.mjs   (no deps)
// Tests for sweep.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sweepIsRepeat } from './lib.mjs';

test('sweepIsRepeat hides a repeated clean fix-sweep but never a change or a non-clean result', () => {
    const ev = [{ event: 'fix-sweep', pr: 'p1', result: 'clean' }, { event: 'cycle' }, { event: 'fix-sweep', pr: 'p2', result: 'needs-human' }, null];
    assert.equal(sweepIsRepeat(ev, 'p1', 'clean'), true);
    assert.equal(sweepIsRepeat(ev, 'p3', 'clean'), false);
    assert.equal(sweepIsRepeat(ev, 'p2', 'needs-human'), false);
    assert.equal(sweepIsRepeat([...ev, { event: 'fix-sweep', pr: 'p1', result: 'pushed' }], 'p1', 'clean'), false);
    assert.equal(sweepIsRepeat([], 'p1', 'clean'), false);
    const noise = Array.from({ length: 1000 }, () => ({ event: 'cycle' }));
    assert.equal(sweepIsRepeat([{ event: 'fix-sweep', pr: 'p1', result: 'clean' }, ...noise], 'p1', 'clean'), true);
});
