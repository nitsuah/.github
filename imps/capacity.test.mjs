import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cyclePicks, feedLanes, hardwareLanes, machineLanes, reclaimDockerCache } from './capacity.mjs';

const gb = (n) => n * 1024;
const laptop = { totalMb: gb(15.4), freeMb: gb(4), threads: 16 };
const desktop = { totalMb: gb(64), freeMb: gb(40), threads: 24 };
const sum = (l) => l.base + l.burst;

test('lanes follow the hardware', () => {
    assert.equal(sum(machineLanes({}, laptop)), 5);
    assert.equal(sum(machineLanes({}, desktop)), 12);
    assert.equal(hardwareLanes({ totalMb: gb(256), threads: 128 }), 14);
    assert.equal(hardwareLanes({ totalMb: gb(4), threads: 2 }), 2);
});

test('low free memory cuts lanes, down to one', () => {
    assert.equal(sum(machineLanes({}, { ...laptop, freeMb: 1200 })), 3);
    assert.equal(sum(machineLanes({}, { ...laptop, freeMb: 500 })), 1);
    assert.equal(sum(machineLanes({ concurrency: 6 }, { ...laptop, freeMb: 500 })), 1);
});

test('an explicit concurrency wins over the hardware', () => {
    assert.deepEqual(machineLanes({ concurrency: 3, concurrencyBurst: 1 }, desktop), { base: 3, burst: 1 });
});

test('a cycle picks enough issues to fill its lanes', () => {
    assert.equal(cyclePicks({}, desktop), 12);
    assert.equal(cyclePicks({}, laptop), 8);
    assert.equal(cyclePicks({ concurrency: 3 }, desktop), 8);
});

test('docker cache is dropped only on Windows, only when memory is short', () => {
    const calls = [], run = (c, a) => { calls.push([c, ...a].join(' ')); return { status: 0 }; };
    assert.equal(reclaimDockerCache({ freeMb: 1000, platform: 'win32', env: {}, run }), true);
    assert.match(calls[0], /docker-desktop .*drop_caches/);
    for (const o of [{ freeMb: 9000, platform: 'win32', env: {} }, { freeMb: 1000, platform: 'linux', env: {} }, { freeMb: 1000, platform: 'win32', env: { IMPS_RECLAIM: '0' } }]) assert.equal(reclaimDockerCache({ ...o, run }), false);
    assert.equal(calls.length, 1);
});

test('the feeder plans more repos at once when there is memory for it', () => {
    const at = (freeMb, config = {}) => feedLanes(config, { freeMb, totalMb: 16000, threads: 8 });
    assert.deepEqual([500, 900, 1500, 4000, 60000].map((mb) => at(mb)), [1, 2, 2, 4, 6]);
    assert.equal(at(500, { feedLanes: 3 }), 3);
    assert.equal(at(500, { feedLanes: 0 }), 1);
});
