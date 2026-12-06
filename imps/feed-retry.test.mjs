import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RETRY_TRIES, handOff, refusal, refusedBefore, retryDue } from './feed-lib.mjs';

const at = '2026-12-05T00:00:00Z';
const now = Date.parse(at);
const min = 60_000;

test('refusal counts refusals and keeps the last three reasons', () => {
    let r;
    for (const w of ['a', 'b', 'c', 'd']) r = refusal(r, w, 'runner', at);
    assert.equal(r.n, 4);
    assert.deepEqual(r.whys, ['b', 'c', 'd']);
    assert.equal(r.why, 'd');
});

test('a refused slice or taste spec is retried next pass until three refusals; other work waits retryDays', () => {
    const once = refusal(undefined, 'x', 'runner', at);
    const thrice = [1, 2, 3].reduce((r) => refusal(r, 'x', 'runner', at), undefined);
    assert.equal(retryDue(undefined, 'slice:k', { now }), true);
    assert.equal(retryDue(once, 'slice:issue-4', { now: now + 30 * min }), false, 'not in the same pass');
    assert.equal(retryDue(once, 'slice:issue-4', { now: now + 60 * min }), true);
    assert.equal(retryDue(once, 'taste:abc', { now: now + 60 * min }), true);
    assert.equal(retryDue({ at }, 'taste', { now: now + 60 * min }), true, 'an old record without a count is one refusal');
    assert.equal(retryDue(thrice, 'slice:issue-4', { now: now + 60 * min }), false);
    assert.equal(retryDue(thrice, 'slice:issue-4', { now: now + 8 * 86400_000, retryDays: 7 }), true);
    assert.equal(retryDue(once, 'abc123', { now: now + 60 * min, retryDays: 7 }), false, 'a task item waits retryDays');
    assert.equal(RETRY_TRIES, 3);
});

test('refusedBefore tells the next try what was refused', () => {
    assert.equal(refusedBefore(undefined), '');
    assert.match(refusedBefore(refusal(refusal(undefined, 'no test cases', 'r', at), 'path missing', 'r', at)), /refused: \(1\) no test cases \(2\) path missing\. Do not repeat/);
});

test('handOff gives the issue to the owner only on the third refusal, with the reasons', () => {
    const r = (n) => [...Array(n)].reduce((x, _, i) => refusal(x, `why ${i + 1}`, 'runner', at), undefined);
    const call = (n, parent = 7) => handOff({ r: r(n), parent, slug: 'nitsuah/fire', splitLabel: 'imp:split' });
    assert.deepEqual(call(2), []);
    assert.deepEqual(call(3, null), [], 'a TASKS.md item has no issue to hand off');
    const calls = call(3);
    assert.deepEqual(calls[0].slice(0, 3), ['label', 'create', 'felguard:needs-austin']);
    assert.deepEqual(calls[1], ['issue', 'edit', '7', '-R', 'nitsuah/fire', '--add-label', 'felguard:needs-austin', '--remove-label', 'imp:split']);
    assert.match(calls[2].at(-1), /^<!-- imp-split -->\nThe feeder planned a slice of this 3 times[\s\S]*- why 1\n- why 2\n- why 3\n[\s\S]*add `imp:split` again/);
});
