// A read that failed is not an empty answer: nothing is written from it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGroomDet } from './groom/groom-det.mjs';
import { runFelguard, DIGEST_TITLE } from './felguard.mjs';

test('groom does not template a brief over comments it could not read', () => {
    const writes = [];
    const gh = (args) => {
        if (args[0] === 'repo') return { code: 0, out: '[{"name":"games"}]' };
        if (args[0] === 'search') return { code: 0, out: JSON.stringify([{ repository: { name: 'games' }, number: 1, title: 'Fix src/a.js', labels: [], author: { login: 'nitsuah' }, body: 'b' }]) };
        if (args[0] === 'issue' && args[1] === 'view') return { code: 1, out: 'HTTP 403: API rate limit exceeded' };
        if (args[0] === 'issue' || args[0] === 'label') writes.push(args);
        return { code: 0, out: 'nitsuah' };
    };
    const sum = runGroomDet({ gh, config: { owners: ['nitsuah'] } });
    assert.deepEqual([writes, sum.errors], [[], 1]);
});

test('felguard files no digest and no proposals from reads that failed', async () => {
    const writes = [];
    const gh = (args) => {
        if (args[0] === 'search' || args[1] === 'list') return { code: 1, out: '' };
        if (args[1] === 'create' || args[1] === 'edit') writes.push(args);
        return { code: 0, out: '' };
    };
    await runFelguard({ gh, home: mkdtempSync(join(tmpdir(), 'felguard-limit-')), config: { owners: ['nitsuah'] } });
    assert.deepEqual(writes, []);
});

// Three items of one class are due a proposal; `fail` picks the one issue list that cannot be read.
async function filed(fail) {
    const writes = [];
    const gh = (args) => {
        if (args[0] === 'search') return { code: 0, out: args[1] === 'issues' && args.includes('imp:failed') ? JSON.stringify([1, 2, 3].map((number) => ({ repository: { name: 'osrs' }, number }))) : '[]' };
        if (args[1] === 'view') return { code: 0, out: JSON.stringify({ state: 'OPEN', title: 't', labels: [{ name: 'imp:failed' }], comments: [{ body: '<!-- imp-run {"v":1,"phase":"explore","end":"killed-timeout","toolTurns":0,"firstEditTurn":null} -->', author: { login: 'nitsuah' }, createdAt: '2026-12-01T00:00:00Z' }] }) };
        if (args[1] === 'list') return args.some((a) => a.includes(fail)) ? { code: 1, out: '' } : { code: 0, out: '[]' };
        if (args[0] === 'issue' && args[1] === 'create') writes.push(args[args.indexOf('--title') + 1]);
        return { code: 0, out: '' };
    };
    await runFelguard({ gh, home: mkdtempSync(join(tmpdir(), 'felguard-limit-')), config: { owners: ['nitsuah'] }, max: 10 });
    return writes;
}

test('each felguard issue list guards its own write', async () => {
    const proposal = 'imps felguard: recurring "infra" failures';
    assert.deepEqual(await filed('nothing fails'), [proposal, DIGEST_TITLE]);
    assert.deepEqual(await filed(DIGEST_TITLE), [proposal]);
    assert.deepEqual(await filed('felguard in:title'), [DIGEST_TITLE]);
});
