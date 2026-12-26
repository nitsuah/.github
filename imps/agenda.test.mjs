import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prItems, redItems, nextFor, changes, gather } from './agenda.mjs';

test('prItems: reads the sweep\'s dry run and names the next command', () => {
    const items = prItems('[dry] o/r#1 skip: checks failing: test\n[dry] o/r#2 merge: checks green\nnoise\n[dry] o/r#3 skip: draft\n[dry] o/r#4 skip: held by the needs-human label');
    assert.deepEqual(items.map((i) => [i.id, i.next]), [['pr o/r#1', 'gh pr checks 1 -R o/r'], ['pr o/r#2', null], ['pr o/r#3', null], ['pr o/r#4', 'node imps/land.mjs o/r#4']]);
    assert.match(nextFor('o/r#1', 'unresolved review threads'), /threads/);
    assert.match(nextFor('o/r#1', 'changes requested by a human'), /a person/);
    assert.equal(nextFor('o/r#1', 'checks pending'), null);
});

test('redItems: only branches whose newest commit failed', () => {
    const repo = (n, state) => ({ nameWithOwner: n, defaultBranchRef: { name: 'main', target: { statusCheckRollup: state && { state } } } });
    assert.deepEqual(redItems([repo('o/a', 'FAILURE'), repo('o/b', 'SUCCESS'), repo('o/c', null), { nameWithOwner: 'o/empty', defaultBranchRef: null }]).map((i) => i.id), ['red o/a']);
});

test('changes: new and changed items are shown, unchanged ones counted, finished ones named', () => {
    const items = [{ id: 'a', text: '1' }, { id: 'b', text: '2' }, { id: 'c', text: '3' }];
    const d = changes(items, { a: '1', b: 'old', z: 'gone' });
    assert.deepEqual([d.fresh.map((i) => i.id), d.same, d.gone], [['b', 'c'], 1, ['z']]);
});

test('gather: a source that cannot be read is reported, and the others still are', () => {
    const items = gather({ owners: ['o'], sweep: 'sweep', run: (bin, args) => {
        if (args[0] === 'api') throw new Error('rate limited');
        if (args[0] === 'search') return args.includes('imp:failed') ? JSON.stringify([{ number: 4, title: 'x', repository: { nameWithOwner: 'o/r' } }]) : '[]';
        return '[dry] o/r#3 skip: draft';
    } });
    assert.deepEqual(items.map((i) => i.id), ['unread o default branches', 'imp:failed o/r#4', 'pr o/r#3']);
    assert.match(items[0].text, /rate limited/);
});
