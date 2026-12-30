import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextStep, land } from './land.mjs';

const ok = { ok: true, reviewGate: { ok: true }, riskGate: { ok: true } };
const lacks = { ok: false, reviewGate: { ok: true }, riskGate: { ok: false, reason: 'risk:medium: needs a bugbot approve verdict on the head commit' } };
const threads = { ok: false, reviewGate: { ok: false, reason: '1 review thread(s) still open' } };
const merge = { action: 'merge', reason: 'green' };
const approve = { action: 'approve', reason: 'stale CodeRabbit block' };
const DECISION = 'Read the whole diff; the layout change is touch-only and measured in the spec.';
const step = (over) => nextStep({ plan: merge, check: ok, ...over }).step;
const did = (...x) => new Set(x);

test('nextStep: merged, closed, held and waiting PRs', () => {
    assert.equal(step({ state: 'MERGED' }), 'merged');
    assert.equal(step({ state: 'CLOSED' }), 'stop');
    assert.equal(step({ plan: null }), 'wait');
    assert.equal(step({ plan: { action: 'skip', reason: 'checks pending' } }), 'wait');
    assert.equal(step({ plan: { action: 'skip', reason: 'checks failing: test' } }), 'stop');
    assert.equal(step({ plan: { action: 'skip', reason: 'not mergeable (conflicting)' } }), 'stop');
    assert.equal(step({ check: null }), 'wait');
    assert.equal(step(), 'sweep');
});

test('nextStep: a missing review is asked for once, then needs a decision', () => {
    assert.equal(step({ check: lacks }), 'review');
    assert.equal(step({ check: lacks, done: did('review') }), 'stop');
    assert.equal(step({ check: lacks, done: did('review'), decision: DECISION }), 'decide');
    assert.equal(step({ check: lacks, done: did('review', 'decide'), decision: DECISION }), 'sweep');
});

test('nextStep: a decision never passes an open thread, a red or held PR, or a review that found something', () => {
    const forced = { decision: DECISION, done: did('review', 'decide', 'sweep') };
    assert.equal(step({ ...forced, check: threads }), 'stop');
    assert.equal(step({ ...forced, check: { ok: false, reviewGate: { ok: false, reason: 'bugbot requests changes on the head' } } }), 'stop');
    assert.equal(step({ ...forced, check: { ok: false, reviewGate: { ok: false, reason: 'checks are not green' } } }), 'stop');
    for (const reason of ['held by the needs-human label', 'checks failing: test', 'changes requested by a human', 'unresolved review threads']) assert.equal(step({ ...forced, plan: { action: 'skip', reason } }), 'stop');
});

test('nextStep: CodeRabbit is asked first; only a decision dismisses its block, and only when it alone blocks', () => {
    assert.equal(step({ plan: approve }), 'sweep');
    assert.equal(step({ plan: approve, done: did('sweep') }), 'wait');
    assert.equal(step({ plan: approve, done: did('sweep'), decision: DECISION, crOnlyBlock: true }), 'decide');
    assert.equal(step({ plan: approve, done: did('sweep', 'decide'), decision: DECISION, crOnlyBlock: true }), 'dismiss');
    assert.equal(step({ plan: approve, done: did('sweep', 'decide'), decision: DECISION, crOnlyBlock: false }), 'wait');
});

/** A fake GitHub whose PR merges when the sweep runs for real. */
function world({ heads = ['aaaaaaa1'], checks = [ok], plans = [merge], failComment = false } = {}) {
    const calls = [], pr = { state: 'OPEN', labels: [], reviews: [{ state: 'CHANGES_REQUESTED', author: { login: 'coderabbitai' } }] };
    let view = 0, c = 0, p = 0, clock = 0;
    const at = (list, i) => list[Math.min(i, list.length - 1)];
    return {
        calls, slug: 'o/r', number: 5, print: () => {}, now: () => clock, sleep: async (ms) => { clock += ms || 1; },
        run: (a) => {
            calls.push(a.join(' '));
            if (a[1] === 'view') return { code: 0, out: JSON.stringify({ ...pr, headRefOid: at(heads, view++) }) };
            if (a[1] === 'comment' && failComment) return { code: 1, out: '' };
            return { code: 0, out: a[1].includes('/reviews?') ? JSON.stringify([{ id: 1, state: 'CHANGES_REQUESTED', user: { login: 'coderabbitai[bot]' } }, { id: 2, state: 'CHANGES_REQUESTED', user: { login: 'alice' } }]) : '' };
        },
        bot: (cmd) => { calls.push(`bot ${cmd}`); return { out: cmd === 'merge-check' ? JSON.stringify(at(checks, c++)) : '' }; },
        one: async (dry) => {
            const plan = at(plans, dry ? p++ : Math.max(0, p - 1));
            if (!dry) { calls.push(`sweep ${plan.action}`); if (plan.action === 'merge') pr.state = 'MERGED'; }
            return [{ ...plan, result: dry ? undefined : 'done' }];
        },
    };
}

test('land: a ready PR merges; nothing else is written', async () => {
    const w = world();
    assert.equal((await land(w)).code, 0);
    assert.deepEqual(w.calls.filter((c) => !/view|merge-check/.test(c)), ['sweep merge']);
});

test('land: review, decision record, then merge', async () => {
    const w = world({ checks: [lacks] });
    assert.equal((await land({ ...w, decision: DECISION })).code, 0);
    const acts = w.calls.filter((c) => !/pr view|merge-check/.test(c));
    assert.equal(acts[0], 'bot review');
    assert.match(acts[1], /^pr comment 5 .*imp-decision.*aaaaaaa1.*Read the whole diff/s);
    assert.equal(acts[2], 'sweep merge');
});

test('land: dismisses only CodeRabbit, after asking it and recording the decision', async () => {
    const w = world({ plans: [approve, approve, approve, merge] });
    assert.equal((await land({ ...w, decision: DECISION })).code, 0);
    const put = w.calls.filter((c) => c.includes('dismissals'));
    assert.equal(put.length, 1);
    assert.match(put[0], /reviews\/1\/dismissals/);
    assert.ok(w.calls.indexOf('sweep approve') < w.calls.findIndex((c) => c.startsWith('pr comment')));
});

test('land: stops when the head moves, when the record cannot be posted, and at the time limit; a dry run only reads', async () => {
    const moved = await land({ ...world({ heads: ['aaaaaaa1', 'bbbbbbb2'], checks: [lacks] }), decision: DECISION });
    assert.equal(moved.code, 2);
    assert.match(moved.reason, /head moved/);
    const w = world({ checks: [lacks], failComment: true });
    assert.match((await land({ ...w, decision: DECISION })).reason, /could not post/);
    assert.ok(!w.calls.includes('sweep merge'));
    assert.equal((await land({ ...world({ plans: [{ action: 'skip', reason: 'checks pending' }] }), minutes: 1 })).code, 3);
    const d = world();
    assert.equal((await land({ ...d, dry: true })).code, 2);
    assert.ok(d.calls.every((c) => /view|merge-check/.test(c)));
});

test('nextStep: a decision never stands in for review on a risk:high PR without risk-ack', () => {
    const check = { ok: false, risk: 'high', reviewGate: { ok: true }, riskGate: { ok: false, reason: 'risk:high: needs a bugbot approve verdict on the head commit' } };
    const at = (over) => step({ check, done: new Set(['review']), decision: 'x'.repeat(50), ...over });
    assert.equal(at({}), 'stop');
    assert.equal(at({ acked: true }), 'decide');
    assert.equal(at({ done: new Set() }), 'review');
});
