// .github#538: router-switch aborts trip the circuit breaker, a served-model probe confirms recovery,
// and a switch never uses up the brief's infra retries.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { nextCircuit, confirmSwitch, circuitKinds, switchBreakerOn, routerHealth, STALL_KINDS, CIRCUIT_BASE_MS, probeReason } from './circuit.mjs';
import { circuitLine } from './outcomes.mjs';
import { infraRuns } from './lib.mjs';

const ULTRA = 'nvidia/nemotron-3-ultra-550b-a55b';
const NANO = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';
const at = (i) => new Date(1_000_000 + i * 60_000).toISOString();
const sw = (i, issue = i) => ({ id: `s${i}`, repo: 'ats-fill', issue, startedAt: at(i), endedAt: 'x', machine: 'YOKAI', infra: 'model-switch', metrics: { modelSwitch: [ULTRA, NANO] } });
const good = (i) => ({ id: `g${i}`, startedAt: at(i), endedAt: 'x', machine: 'YOKAI' });
const kinds = circuitKinds({});
const now = Date.parse(at(20));

test('three router-switch aborts across issues open the circuit; one on its own does not', () => {
    assert.equal(nextCircuit({ rows: [good(1), sw(2)], now, machine: 'YOKAI', kinds }).open, false);
    assert.equal(nextCircuit({ rows: [sw(1), sw(2), good(3)], now, machine: 'YOKAI', kinds }).open, false);
    const c = nextCircuit({ rows: [good(1), sw(2, 333), sw(3, 333), sw(4, 12)], now, machine: 'YOKAI', kinds });
    assert.equal(c.open, true);
    assert.equal(Date.parse(c.openUntil) - now, CIRCUIT_BASE_MS);
    assert.match(c.reason, /^router-switch streak: 3 aborts/);
    assert.deepEqual(c.switch, { pinned: ULTRA, lastServed: NANO });
    // Before #538 a switch never counted, and IMPS_CIRCUIT_SWITCH=0 restores that.
    assert.equal(nextCircuit({ rows: [sw(2), sw(3), sw(4)], now, machine: 'YOKAI' }).open, false);
    assert.equal(switchBreakerOn({ IMPS_CIRCUIT_SWITCH: '0' }), false);
    assert.equal(circuitKinds({ IMPS_CIRCUIT_SWITCH: '0' }), STALL_KINDS);
});

test('after the window, only a probe served by the pinned model closes it and resets the streak', () => {
    const rows = [sw(2), sw(3), sw(4)];
    const open = nextCircuit({ rows, now, machine: 'YOKAI', kinds });
    const later = Date.parse(open.openUntil) + 1;
    // Still open inside the window, whatever the probe says.
    assert.equal(confirmSwitch(open, { ok: true, served: ULTRA }, { now }).open, true);
    // Window over, router still serving the fallback: re-open, doubled, and say what it served.
    const elapsed = nextCircuit({ rows, prev: open, now: later, machine: 'YOKAI', kinds });
    const held = confirmSwitch(elapsed, { ok: true, served: NANO }, { now: later });
    assert.equal(held.open, true);
    assert.equal(Date.parse(held.openUntil) - later, 2 * CIRCUIT_BASE_MS);
    assert.match(held.reason, /probe served .*nano-omni.*, not .*ultra/);
    assert.equal(confirmSwitch(elapsed, { ok: false, reason: 'timeout' }, { now: later }).open, true);
    // Pinned model served again (":free" twin counts): closed, streak reset, the old aborts no longer count.
    const later2 = Date.parse(held.openUntil) + 1;
    const ok = confirmSwitch(nextCircuit({ rows, prev: held, now: later2, machine: 'YOKAI', kinds }), { ok: true, served: `${ULTRA}:free` }, { now: later2 });
    assert.equal(ok.open, false);
    assert.equal(ok.switch, undefined);
    assert.equal(ok.probeOkAt, new Date(later2).toISOString());
    const after = [...rows, { ...sw(5), startedAt: new Date(later2 + 60_000).toISOString() }];
    assert.equal(nextCircuit({ rows: after, prev: ok, now: later2 + 120_000, machine: 'YOKAI', kinds }).open, false, 'one new switch after the reset does not trip');
    // A healthy router that names no model can't confirm: closes, but keeps the streak.
    const unnamed = confirmSwitch(elapsed, { ok: true }, { now: later });
    assert.equal(unnamed.open, false);
    assert.equal(unnamed.probeOkAt, undefined);
});

test('the heartbeat shows the open state, the reason and the last served model', () => {
    const c = nextCircuit({ rows: [sw(2), sw(3), sw(4)], now, machine: 'YOKAI', kinds });
    assert.match(circuitLine(c), /^\*\*open\*\* until .* \(router-switch streak: 3 aborts .*; last served nvidia\/nemotron-3-nano-omni/);
});

test('a router switch requeues without using up the brief\'s infra retries', () => {
    const rows = [sw(1, 333), sw(2, 333), sw(3, 333), { ...sw(4, 333), infra: 'api-error' }].map((r) => ({ ...r, issue: 333 }));
    assert.equal(infraRuns(rows, 'ats-fill', 333, 0, {}), 1);
    assert.equal(infraRuns(rows, 'ats-fill', 333, 0, { IMPS_CIRCUIT_SWITCH: '0' }), 4);
});

test('routerHealth reports the served model id from the probe, never the body', async () => {
    const fetchImpl = async (u) => (u.endsWith('/api/health') ? { ok: true, status: 200 } : { ok: true, status: 200, json: async () => ({ model: NANO, content: [{ text: 'secret-ish reply' }] }) });
    const h = await routerHealth({ baseUrl: 'http://x/v1', key: 'k', fetchImpl });
    assert.equal(h.served, NANO);
    assert.doesNotMatch(JSON.stringify(h), /secret-ish|"k"/);
});

test('dispatch feeds the probe and the switch-aware kinds into the breaker', () => {
    const src = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src('./dispatch-router.mjs'), /confirmSwitch\(nextCircuit\(\{ rows: readLedger\(\), prev, machine: MACHINE, kinds: circuitKinds\(\) \}\), lastRouterHealth\)/);
    assert.match(src('./dispatch.mjs'), /^refreshCircuit\(\);\r?$/m);
});

test('rate-limit stall is a STALL_KIND and triggers circuit breaker after threshold', () => {
    // rate-limit should be in STALL_KINDS
    assert.ok(STALL_KINDS.has('rate-limit'));
    // Three rate-limit stalls across issues should open the circuit
    const rl = (i, issue = i) => ({ id: `r${i}`, repo: 'ats-fill', issue, startedAt: at(i), endedAt: 'x', machine: 'YOKAI', infra: 'rate-limit' });
    const rows = [rl(1), rl(2), rl(3)];
    const c = nextCircuit({ rows, now, machine: 'YOKAI', kinds: circuitKinds({}) });
    assert.equal(c.open, true);
    assert.match(c.reason, /consecutive router stalls \(rate-limit\)/);
});
