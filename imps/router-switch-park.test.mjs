import test from 'node:test';
import assert from 'node:assert/strict';
import { routerSwitchParkNote, routerSwitchRequeueAt, ROUTER_SWITCH_PARK_MARK, ROUTER_SWITCH_REQUEUED_MARK, parseImpResult } from './router-switch-park.mjs';

test('park note records the model pair and a bounded automatic requeue deadline', () => {
    const at = Date.parse('2026-12-01T12:00:00.000Z');
    const note = routerSwitchParkNote({ models: ['model-a', 'model-b'], at });
    assert.ok(note.startsWith(ROUTER_SWITCH_PARK_MARK));
    assert.match(note, /model-a → model-b/);
    assert.equal(routerSwitchRequeueAt([{ body: note }]), at + 30 * 60_000);
});

test('a newer park marker resets the cooldown and malformed markers fail closed', () => {
    const old = routerSwitchParkNote({ models: ['a', 'b'], at: 1000 });
    const fresh = routerSwitchParkNote({ models: ['b', 'a'], at: 2000 });
    assert.equal(routerSwitchRequeueAt([{ body: old }, { body: fresh }]), 2000 + 30 * 60_000);
    assert.equal(routerSwitchRequeueAt([{ body: ROUTER_SWITCH_PARK_MARK }]), null);
    assert.equal(routerSwitchRequeueAt([]), null);
});

test('structured imp result carries model-switch data without a ledger read', () => {
    assert.deepEqual(parseImpResult('noise\nimp-result: {"end":"model-switched","modelSwitch":["a","b"]}\n'), {
        end: 'model-switched',
        modelSwitch: ['a', 'b'],
    });
    assert.equal(parseImpResult('imp-result: not-json'), null);
    assert.equal(parseImpResult('no completion line'), null);
});

test('a consumed park marker cannot requeue a later brief failure, but a newer park can', () => {
    const first = routerSwitchParkNote({ models: ['a', 'b'], at: 1000 });
    const consumed = { body: ROUTER_SWITCH_REQUEUED_MARK };
    assert.equal(routerSwitchRequeueAt([{ body: first }, consumed]), null);
    const second = routerSwitchParkNote({ models: ['b', 'c'], at: 3000 });
    assert.equal(routerSwitchRequeueAt([{ body: first }, consumed, { body: second }]), 3000 + 30 * 60_000);
});

test('park note reflects a caller-supplied cooldown', () => {
    const note = routerSwitchParkNote({ models: ['a', 'b'], at: 0, cooldownMs: 5 * 60_000 });
    assert.match(note, /5-minute cooldown/);
});
