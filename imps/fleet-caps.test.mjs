import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fleetRuns, inFlightRepos, peerRuns } from './fleet-caps.mjs';

const NOW = Date.parse('2026-12-30T10:00:00Z');
const beat = (machine, rows) => ({ title: `imps heartbeat: ${machine}`, body: ['<!-- imp-heartbeat -->', '| field | value |', ...rows.map(([k, v]) => `| ${k} | ${v} |`)].join('\n') });

test('peer runs add up other machines only, from new and old kits, and forget silent ones', () => {
    const issues = [
        beat('me', [['runs (24 h)', 50], ['reported at', '2026-12-30T09:00:00Z']]),
        beat('new', [['runs today', 1], ['runs (24 h)', 30], ['reported at', '2026-12-29T23:00:00Z']]),
        beat('old', [['runs today', 7], ['reported at', '2026-12-30T01:00:00Z']]),
        beat('old-yesterday', [['runs today', 9], ['reported at', '2026-12-29T23:00:00Z']]),
        beat('dead', [['runs (24 h)', 99], ['reported at', '2026-12-28T09:00:00Z']]),
        { title: 'an ordinary imp issue', body: '| runs (24 h) | 500 |' },
    ];
    assert.equal(peerRuns(issues, 'me', NOW), 37);
});

test('the fleet count is read only with heartbeats on, and a failed read picks nothing', () => {
    const boom = () => { throw new Error('HTTP 403: API rate limit exceeded'); };
    assert.deepEqual(fleetRuns({ gh: boom, config: {}, machine: 'me', env: {} }), { runs: 0, error: null });
    const failed = fleetRuns({ gh: boom, config: { heartbeat: true }, machine: 'me', env: {} });
    assert.equal(failed.runs, Infinity);
    assert.match(failed.error, /rate limit/);
    assert.equal(fleetRuns({ gh: () => '', config: { heartbeat: true }, machine: 'me', env: {} }).runs, Infinity);
    assert.equal(fleetRuns({ gh: boom, config: { heartbeat: true }, machine: 'me', env: { IMPS_FLEET_CAPS: '0' } }).runs, 0);
});

test('in-flight repos keep the queue spelling, one per issue', () => {
    assert.deepEqual(inFlightRepos([{ repo: 'fire' }, { repo: 'Org/x' }, { repo: 'fire' }, {}]), ['fire', 'Org/x', 'fire']);
});
