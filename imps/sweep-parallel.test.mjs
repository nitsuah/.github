import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eachLimit, reviewWhile } from './sweep.mjs';

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

test('eachLimit runs every item, never more than the limit at once, and survives a rejection', async () => {
    let live = 0, peak = 0;
    const seen = [];
    await eachLimit([1, 2, 3, 4, 5, 6], 3, async (n) => {
        live += 1; peak = Math.max(peak, live);
        await wait(5);
        live -= 1; seen.push(n);
        if (n === 2) throw new Error('one PR failed');
    });
    assert.deepEqual(seen.sort(), [1, 2, 3, 4, 5, 6]);
    assert.equal(peak, 3);
    await eachLimit([], 3, () => assert.fail('no items'));
});

test('reviewWhile keeps reviewing during a long fix round, one review at a time', async () => {
    let live = 0;
    const reviews = await reviewWhile(() => wait(120), async () => {
        live += 1; assert.equal(live, 1);
        await wait(10);
        live -= 1;
    }, { graceMs: 10, everyMs: 10 });
    assert.ok(reviews >= 2, `got ${reviews}`);
});

test('reviewWhile adds no review to a quick fix round and passes its failure on', async () => {
    assert.equal(await reviewWhile(async () => {}, () => assert.fail('no review needed'), { graceMs: 1000 }), 0);
    await assert.rejects(reviewWhile(async () => { throw new Error('boom'); }, async () => {}), /boom/);
});
