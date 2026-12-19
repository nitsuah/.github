import test from 'node:test';
import assert from 'node:assert/strict';
import { overflowBackedOff } from './claims.mjs';

const now = Date.parse('2026-12-03T12:00:00Z');
const cyc = (min, over = {}) => JSON.stringify({ at: new Date(now - min * 60_000).toISOString(), event: 'cycle', overflow: true, picked: [], ...over });

test('overflowBackedOff: three empty overflow cycles, newest 10 minutes ago -> true', () => {
    const lines = [cyc(20), cyc(15), cyc(10)];
    assert.strictEqual(overflowBackedOff(lines, now, 3, 30 * 60_000), true);
});

test('overflowBackedOff: three empty overflow cycles, newest 31 minutes ago -> false', () => {
    const lines = [cyc(41), cyc(36), cyc(31)];
    assert.strictEqual(overflowBackedOff(lines, now, 3, 30 * 60_000), false);
});

test('overflowBackedOff: two empty cycles only -> false', () => {
    const lines = [cyc(10), cyc(5)];
    assert.strictEqual(overflowBackedOff(lines, now, 3, 30 * 60_000), false);
});

test('overflowBackedOff: three cycles with pick in second-newest -> false', () => {
    const lines = [cyc(20), cyc(15, { picked: ['fire#1'] }), cyc(10)];
    assert.strictEqual(overflowBackedOff(lines, now, 3, 30 * 60_000), false);
});

test('overflowBackedOff: three cycles with pick in second-newest also -> false', () => {
    const lines = [cyc(25), cyc(20, { picked: ['fire#1'] }), cyc(15), cyc(10)];
    assert.strictEqual(overflowBackedOff(lines, now, 3, 30 * 60_000), false);
});

test('overflowBackedOff: main-cycle lines ignored', () => {
    const lines = ['{"event":"main","picked":[]}', cyc(20), '{"event":"cycle","overflow":true}', '{"event":"main","picked":[]}', cyc(10)];
    assert.strictEqual(overflowBackedOff(lines, now, 3, 30 * 60_000), true);
});

test('overflowBackedOff: cycles 0 -> false', () => {
    const lines = [cyc(10)];
    assert.strictEqual(overflowBackedOff(lines, now, 0, 30 * 60_000), false);
});

test('overflowBackedOff: cycles 1 with one empty cycle 5 minutes ago -> true', () => {
    const lines = [cyc(5)];
    assert.strictEqual(overflowBackedOff(lines, now, 1, 30 * 60_000), true);
});

test('overflowBackedOff: truncated line skipped, not crash', () => {
    const lines = ['garbage', '2026-12-11T08:00:00.000Z "event":"cycle","overflow":true', 'partial line', cyc(5)];
    assert.strictEqual(overflowBackedOff(lines, now, 3, 30 * 60_000), false);
});

test('overflowBackedOff: empty input -> false', () => {
    const lines = [];
    assert.strictEqual(overflowBackedOff(lines, now, 3, 30 * 60_000), false);
});
