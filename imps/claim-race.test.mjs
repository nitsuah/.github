import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimLost, settleClaim } from './claim-race.mjs';
import { claimBody } from './claims.mjs';

const NOW = Date.parse('2026-12-26T01:00:00Z');
const claim = (id, machine, extra = {}) => ({ id, body: claimBody({ machine, pid: 1, startedAt: '2026-12-26T00:59:00Z', heartbeatAt: '2026-12-26T00:59:00Z', pr: null, ...extra }) });
const lost = (comments, cid, machine, labels = ['imp:ready']) => claimLost({ comments, cid, machine, labels, now: NOW });

test('of two live claims, exactly the older one holds', () => {
    const both = [claim(10, 'A'), claim(11, 'B')];
    assert.equal(lost(both, 10, 'A'), null);
    assert.match(lost(both, 11, 'B'), /A claimed it first/);
});

test('ended, expired, own and non-claim comments do not block', () => {
    const old = [claim(1, 'A', { endedAt: 'x' }), claim(2, 'C', { heartbeatAt: '2026-12-25T20:00:00Z' }), claim(3, 'B'), { id: 4, body: 'hello' }];
    assert.equal(lost([...old, claim(9, 'B')], 9, 'B'), null);
});

test('an issue another machine already finished with is left alone', () => {
    assert.match(lost([claim(9, 'B')], 9, 'B', ['imp:pr']), /imp:pr now/);
    assert.equal(lost([claim(9, 'B')], 9, 'B', ['imp:ready', 'imp:pr']), null);
    assert.equal(lost([claim(9, 'B')], 9, 'B', []), null); // a hand-picked run on an unlabelled issue
});

const settle = async (comments, over = {}) => {
    const calls = [];
    const gh = (a) => { calls.push(a.join(' ')); if (over.fail) throw new Error('down'); return a.includes('labels') ? '{"labels":[{"name":"imp:ready"}]}' : a.includes('DELETE') ? '' : JSON.stringify(comments); };
    const why = await settleClaim({ gh, slug: 'o/r', number: 7, cid: 11, machine: 'B', now: () => NOW, pause: async () => {}, ...over });
    return { why, deleted: calls.some((c) => c.includes('DELETE') && c.endsWith('comments/11')) };
};

test('the loser deletes its claim; the winner keeps it; a failed read gives the issue up', async () => {
    assert.deepEqual(await settle([claim(10, 'A'), claim(11, 'B')]).then((r) => [Boolean(r.why), r.deleted]), [true, true]);
    assert.deepEqual(await settle([claim(11, 'B'), claim(12, 'A')]), { why: null, deleted: false });
    assert.match((await settle([], { fail: true })).why, /could not be checked/);
    assert.match((await settle([], { cid: null })).why, /could not be posted/);
});
