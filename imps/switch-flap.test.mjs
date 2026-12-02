import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { switchFlapping } from './served-model.mjs';

const now = Date.parse('2026-12-02T12:00:00Z');
const at = (min) => new Date(now - min * 60_000).toISOString();
const sw = (min) => ({ startedAt: at(min), infra: 'model-switch', metrics: { end: 'model-switched', modelSwitch: ['a/nano', 'a/ultra'] } });
const ok = (min) => ({ startedAt: at(min), metrics: { end: 'success', served: ['a/nano'] } });

test('three switched runs in a row within 2 h mean the router is flapping', () => {
    assert.equal(switchFlapping([ok(100), sw(30), sw(20), sw(10)], { now, env: {} }), true);
    // A tolerated run that switched (and passed) still counts as a switch; the run in progress (no metrics) is ignored.
    assert.equal(switchFlapping([sw(30), sw(20), { startedAt: at(5), metrics: { end: 'success', modelSwitch: ['a/ultra', 'a/nano'], continuedAfterSwitch: true } }, { startedAt: at(1) }], { now, env: {} }), true);
});

test('a steady run, too few runs, old runs or the kill switch mean no flapping', () => {
    assert.equal(switchFlapping([sw(30), ok(20), sw(10)], { now, env: {} }), false);
    assert.equal(switchFlapping([sw(20), sw(10)], { now, env: {} }), false);
    assert.equal(switchFlapping([sw(300), sw(200), sw(10)], { now, env: {} }), false);
    assert.equal(switchFlapping([sw(30), sw(20), sw(10)], { now, env: { IMPS_SWITCH_TOLERATE: '0' } }), false);
    assert.equal(switchFlapping([], { now, env: {} }), false);
});

test('wiring: the runner skips the switch abort while the router flaps and records it', () => {
    const src = readFileSync(new URL('./runner.mjs', import.meta.url), 'utf8');
    assert.match(src, /const tolerateSwitch = switchFlapping\(rows\(\)\);/);
    assert.match(src, /if \(!tolerateSwitch && shouldAbortModelSwitch\(/);
    assert.match(src, /if \(tolerateSwitch && switchedModels\) metrics\.switchTolerated = true;/);
});
