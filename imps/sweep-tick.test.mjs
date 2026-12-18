// Sweep ticks (pipeline study 2026-12-01): PRs that needed fix commits took a median 71 min to merge vs 9.5 for
// the rest, because the fix sweep and bugbot ran only when a main cycle started. A label-watch tick that cannot
// run a cycle now runs the PR sweeps; these are its pure parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sweepDue, sweepTickOn } from './lib.mjs';

const MIN = 60_000;
const at = (ms) => new Date(ms).toISOString();

test('sweepDue: a PR the sweep never looked at is due', () => {
    assert.equal(sweepDue({ updatedAt: at(0), seen: null, now: 0 }), true);
    assert.equal(sweepDue({ updatedAt: at(0), seen: {}, now: 0 }), true);
});

test('sweepDue: a changed PR (push, review, comment) is due at once', () => {
    const seen = { updatedAt: at(0), at: at(MIN) };
    assert.equal(sweepDue({ updatedAt: at(2 * MIN), seen, now: 3 * MIN }), true);
});

test('sweepDue: an unchanged PR waits for the recheck window (red CI does not bump updatedAt)', () => {
    const seen = { updatedAt: at(0), at: at(MIN) };
    assert.equal(sweepDue({ updatedAt: at(0), seen, now: 10 * MIN }), false);
    assert.equal(sweepDue({ updatedAt: at(0), seen, now: 16 * MIN }), true);
    assert.equal(sweepDue({ updatedAt: at(0), seen, now: 6 * MIN, recheckMs: 5 * MIN }), true);
});

test('sweepDue: an unreadable last look is due', () => {
    assert.equal(sweepDue({ updatedAt: at(0), seen: { updatedAt: at(0), at: 'nope' }, now: MIN }), true);
});

test('sweepTickOn: on by default; IMPS_SWEEP_TICK=0/false or config sweepTick:false turns it off', () => {
    assert.equal(sweepTickOn({}, {}), true);
    assert.equal(sweepTickOn({}, { IMPS_SWEEP_TICK: '0' }), false);
    assert.equal(sweepTickOn({}, { IMPS_SWEEP_TICK: 'false' }), false);
    assert.equal(sweepTickOn({ sweepTick: false }, {}), false);
    assert.equal(sweepTickOn({ sweepTick: true }, { IMPS_SWEEP_TICK: '1' }), true);
});
