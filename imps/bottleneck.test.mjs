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

test('router down: 3 skipped cycles with "9router not up" triggers router stage', () => {
    const down = [
        { event: 'skip', at: at(1), reason: '9router not up after 10 min' },
        { event: 'skip', at: at(6), reason: '9router not up after 10 min (probe refused)' },
        { event: 'skip', at: at(11), reason: '9router not up after 10 min' },
    ];
    const found = findBottlenecks({ events: [...cycles(8, 2), ...down], now: NOW });
    const r = found.find((b) => b.stage === 'router');
    assert.ok(r, 'router stage should be present');
    assert.equal(r.severity, 3);
    assert.match(r.evidence, /^9router down: 3 skipped cycles$/);
    // Should be the only router entry
    assert.equal(found.filter((b) => b.stage === 'router').length, 1);
});

test('router down: 1 skipped cycle does not trigger router stage', () => {
    const down = [
        { event: 'skip', at: at(1), reason: '9router not up after 10 min' },
    ];
    const found = findBottlenecks({ events: [...cycles(8, 2), ...down], now: NOW });
    assert.equal(found.filter((b) => b.stage === 'router').length, 0);
});

test('router down: 3 skipped cycles + infra-share triggers only one router entry (down wins)', () => {
    const down = [
        { event: 'skip', at: at(1), reason: '9router not up after 10 min' },
        { event: 'skip', at: at(6), reason: '9router not up after 10 min (probe refused)' },
        { event: 'skip', at: at(11), reason: '9router not up after 10 min' },
    ];
    const infra = Array.from({ length: 6 }, (_, i) => ({ event: 'infra-fail', at: at(i), reasons: ['api error: API Error: 503 [openrouter/nvidia]'] }));
    const runs = [1, 2, 3, 4].map((m) => run(m, { gate: { pass: false } }));
    const found = findBottlenecks({ events: [...cycles(8, 2), ...down, ...infra], runs, now: NOW });
    const routers = found.filter((b) => b.stage === 'router');
    assert.equal(routers.length, 1, 'exactly one router entry');
    assert.match(routers[0].evidence, /^9router down: 3 skipped cycles$/);
});

test('exhaust: runs killed by the cap are named by their top failure signature', () => {
    const killed = { metrics: { end: 'killed-timeout', denials: 8 } };
    const runs = [1, 2, 3].map((m) => run(m, killed)).concat([4, 5].map((m) => run(m, { metrics: { end: 'done' } })));
    const found = findBottlenecks({ events: [], runs, now: NOW }).find((b) => b.stage === 'exhaust');
    assert.match(found.evidence, /3\/5 runs hit the cap \(top: denial-loop ×3\)/);
    assert.equal(found.severity, 2);
    assert.match(found.action, /bash-guard/);
});

test('exhaust: stays quiet when few runs are killed or there are too few runs', () => {
    const killed = { metrics: { end: 'killed-timeout', denials: 8 } };
    const one = [run(1, killed), ...[2, 3, 4, 5].map((m) => run(m, { metrics: { end: 'done' } }))];
    assert.equal(findBottlenecks({ events: [], runs: one, now: NOW }).some((b) => b.stage === 'exhaust'), false);
    const three = [1, 2, 3].map((m) => run(m, killed));
    assert.equal(findBottlenecks({ events: [], runs: three, now: NOW }).some((b) => b.stage === 'exhaust'), false);
});
