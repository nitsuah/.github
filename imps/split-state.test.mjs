import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planMark, planMarks, nextStep, splitDue } from './split-state.mjs';

const at = (...objs) => objs.map((o) => ({ body: planMark(o) }));
const closed = (stateReason) => ({ state: 'CLOSED', stateReason });

test('planMark and planMarks round-trip; bad JSON does not hide a later mark; two marks in one comment both count', () => {
    assert.deepEqual(planMarks(at({ n: 1, issue: 7 })), [{ n: 1, issue: 7 }]);
    assert.deepEqual(planMarks([{ body: '<!-- imp-split-plan {bad} -->' }, ...at({ n: 2 })]), [{ n: 2 }]);
    assert.deepEqual(planMarks([{ body: `${planMark({ n: 1 })}\n${planMark({ n: 2 })}` }]), [{ n: 1 }, { n: 2 }]);
});

test('nextStep covers every case', () => {
    assert.deepEqual(nextStep({ total: 3, comments: [], child: null }), { action: 'file', n: 1 });
    assert.deepEqual(nextStep({ total: 3, comments: at({ n: 1 }), child: null }), { action: 'wait', n: 1 });
    assert.deepEqual(nextStep({ total: 3, comments: at({ n: 1 }), child: { state: 'OPEN' } }), { action: 'wait', n: 1 });
    assert.deepEqual(nextStep({ total: 3, comments: at({ n: 1 }), child: closed('COMPLETED') }), { action: 'file', n: 2 });
    assert.deepEqual(nextStep({ total: 3, comments: at({ n: 3 }), child: closed('COMPLETED') }), { action: 'finish' });
    assert.deepEqual(nextStep({ total: 3, comments: at({ n: 1 }), child: closed('NOT_PLANNED') }), { action: 'stop', why: 'part 1 was closed without being built' });
    assert.deepEqual(nextStep({ total: 3, comments: at({ n: 1 }, { stopped: true }), child: closed('COMPLETED') }), { action: 'halted' });
    assert.deepEqual(nextStep({ total: 3, comments: at({ n: 3 }, { done: true }), child: closed('COMPLETED') }), { action: 'halted' });
});

test('the highest n wins even when marks are out of order', () => {
    assert.deepEqual(nextStep({ total: 3, comments: at({ n: 2 }, { n: 1 }), child: closed('COMPLETED') }), { action: 'file', n: 3 });
});

test('splitDue', () => {
    const now = Date.parse('2026-12-13T12:00:00Z');
    const ago = (m) => new Date(now - m * 60000).toISOString();
    assert.equal(splitDue(undefined, now), true);
    assert.equal(splitDue('garbage', now), true);
    assert.equal(splitDue(ago(5), now), false);
    assert.equal(splitDue(ago(15), now), true);
    assert.equal(splitDue(ago(30), now, 60), false);
});
