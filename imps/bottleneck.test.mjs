// node --test imps/bottleneck.test.mjs   (no deps)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findBottlenecks } from './bottleneck.mjs';

const NOW = Date.parse('2026-11-29T03:00:00Z');
const at = (min) => new Date(NOW - min * 60_000).toISOString();
const cycles = (n, queued) => Array.from({ length: n }, (_, i) => ({ event: 'cycle', at: at(i * 5), queued }));
const run = (min, extra = {}) => ({ id: `r${min}`, startedAt: at(min + 5), endedAt: at(min), ...extra });

test('nothing reported on a healthy window', () => {
    const runs = [1, 2, 3, 4].map((m) => run(m * 10, { gate: { pass: true }, servedCheck: { models: ['nvidia/nemotron-3-ultra-550b-a55b'] } }));
    assert.deepEqual(findBottlenecks({ events: cycles(8, 3), runs, now: NOW }), []);
});

test('supply: empty queue in most cycles', () => {
    const [b] = findBottlenecks({ events: [...cycles(9, 0), ...cycles(1, 2)], now: NOW });
    assert.equal(b.stage, 'supply');
    assert.equal(b.evidence, 'queue empty 9/10 cycles');
    assert.equal(b.severity, 1);
    assert.equal(findBottlenecks({ events: cycles(6, 0), now: NOW })[0].severity, 2);
    assert.deepEqual(findBottlenecks({ events: cycles(3, 0), now: NOW }), [], 'too few cycles to judge');
});

test('router outranks imp quality when most attempts are provider failures', () => {
    const infra = Array.from({ length: 6 }, (_, i) => ({ event: 'infra-fail', at: at(i), reasons: ['api error: API Error: 503 [openrouter/nvidia]'] }));
    const gateFails = Array.from({ length: 4 }, (_, i) => ({ event: 'gate-fail', at: at(i), reasons: ['no commits', 'tests not run'] }));
    const runs = [1, 2, 3, 4].map((m) => run(m, { gate: { pass: false } }));
    const found = findBottlenecks({ events: [...cycles(8, 2), ...infra, ...gateFails], runs, now: NOW });
    assert.deepEqual(found.map((f) => f.stage), ['router', 'imp']);
    assert.match(found[0].evidence, /^60% infra-fail \(api error: API Error: N/);
    assert.match(found[1].action, /tighten briefs/);
});

test('model: runs that switched served model mid-run', () => {
    const runs = [
        run(1, { servedCheck: { models: ['nvidia/nemotron-3-ultra-550b-a55b', 'nvidia/nemotron-3-ultra-550b-a55b:free'] } }),
        run(2, { servedCheck: { models: ['<synthetic>'] } }),
        run(3, { servedCheck: { models: ['nvidia/nemotron-3-ultra-550b-a55b'] } }),
        run(4, { servedCheck: { models: ['nvidia/nemotron-3-ultra-550b-a55b'] } }),
    ];
    const [b] = findBottlenecks({ events: cycles(8, 2), runs, now: NOW });
    assert.equal(b.stage, 'model');
    assert.equal(b.evidence, '2/4 runs switched model mid-run');
});

test('review, human and vuln stages; at most two, worst first; old events ignored', () => {
    const found = findBottlenecks({
        events: [...cycles(8, 2), ...cycles(20, 0).map((e) => ({ ...e, at: at(600) }))],
        bugbot: { errorsLastHour: 0, blocked: [{}, {}, {}] },
        needYou: 5,
        vuln: { open: 2, lastTick: { t: at(200) } },
        now: NOW,
    });
    assert.deepEqual(found.map((f) => f.stage), ['human', 'review']);
    assert.equal(findBottlenecks({ bugbot: { errorsLastHour: 4, blocked: [] }, now: NOW })[0].evidence, 'bugbot 4 errors/h');
    assert.equal(findBottlenecks({ vuln: { open: 2, lastTick: { t: at(200) } }, now: NOW })[0].stage, 'vuln');
});

test('router counts infra-giveup, counts a run with a ledger row once, and ignores cycles without a queue size', () => {
    const runs = [1, 2, 3, 4].map((m) => run(m, { id: `r${m}`, gate: { pass: true } }));
    const events = [
        ...cycles(8, 2),
        { event: 'infra-fail', at: at(1), id: 'r1', reasons: ['api error: 503'] },
        { event: 'infra-giveup', at: at(2), id: 'r2', reason: 'api error: 503' },
        { event: 'infra-giveup', at: at(3), reason: 'model switch: a -> b' },
    ];
    const [b] = findBottlenecks({ events, runs, now: NOW });
    assert.equal(b.stage, 'router');
    assert.match(b.evidence, /^60% infra-fail/, '3 infra of 5 attempts (4 ledger runs + 1 without a row)');
    const unsized = Array.from({ length: 6 }, (_, i) => ({ event: 'cycle', at: at(i) }));
    assert.deepEqual(findBottlenecks({ events: unsized, now: NOW }), []);
});

test('model: swaps between approved models that the runner tolerated are not a bottleneck', () => {
    const models = ['nvidia/nemotron-3-ultra-550b-a55b', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'];
    const runs = [1, 2, 3, 4].map((n) => run(n, { servedCheck: { models }, metrics: { switchTolerated: true } }));
    assert.ok(!findBottlenecks({ events: cycles(8, 2), runs, now: NOW }).some((b) => b.stage === 'model'));
});
