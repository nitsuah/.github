// node --test imps/rate-gate.test.mjs   (no deps)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRate, rateVerdict, rateGate, MIN_CORE } from './rate-gate.mjs';

const body = (remaining) => JSON.stringify({ resources: { core: { limit: 5000, remaining, reset: 1796980015 }, search: { limit: 30, remaining: 30, reset: 1796980045 } } });
const rate = (remaining, reset) => ({ core: { remaining, reset }, search: null });
const NOW = 1796980015 * 1000 - 5 * 60_000; // core resets 5 minutes after NOW

test('parseRate reads core and search from gh api rate_limit', () => {
    assert.deepEqual(parseRate(body(120)), {
        core: { remaining: 120, reset: 1796980015 },
        search: { remaining: 30, reset: 1796980045 },
    });
});

test('parseRate returns null for output that is not a rate_limit body', () => {
    assert.equal(parseRate('not json'), null);
    assert.equal(parseRate('{}'), null);
    assert.equal(parseRate('{"resources":{"core":{}}}'), null);
    assert.equal(parseRate('{"resources":{"core":{"remaining":120}}}'), null); // unknown reset: fail open
});

test('rateVerdict skips under the minimum and says why', () => {
    const v = rateVerdict(rate(499, 1796980015), { now: NOW });
    assert.equal(v.skip, true);
    assert.match(v.why, /499/);
    assert.match(v.why, /500/);
    assert.match(v.why, /resets in 5 min/);
    assert.equal(MIN_CORE, 500);
});

test('rateVerdict does not skip at or above the minimum, or without a rate', () => {
    assert.deepEqual(rateVerdict(rate(500, 1796980015), { now: NOW }), { skip: false, why: '' });
    assert.deepEqual(rateVerdict(null, { now: NOW }), { skip: false, why: '' });
    assert.equal(rateVerdict(rate(120, 1796980015), { min: 100, now: NOW }).skip, false);
});

test('rateVerdict clamps a reset already past to 0 min', () => {
    assert.match(rateVerdict(rate(10, 1796980015), { now: 1796980015 * 1000 + 60_000 }).why, /resets in 0 min/);
});

test('rateGate asks gh once and fails open', () => {
    const calls = [];
    const gh = (out, code = 0) => (args) => { calls.push(args); return { code, out }; };
    assert.equal(rateGate(gh(body(120)), { now: NOW }).skip, true);
    assert.deepEqual(calls, [['api', 'rate_limit']]);
    assert.equal(rateGate(gh(body(4000)), { now: NOW }).skip, false);
    assert.equal(rateGate(gh('', 1)).skip, false);
    assert.equal(rateGate(() => { throw new Error('boom'); }).skip, false);
});
