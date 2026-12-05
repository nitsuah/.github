import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RETRY_TRIES, refusal, refusedBefore, retryDue } from './feed-lib.mjs';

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
