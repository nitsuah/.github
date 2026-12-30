import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergePr, HOLD_LABEL } from './merge.mjs';
import { UNJAM_HOLD_LABELS } from './bugbot-unjam.mjs';

const attempt = (view) => {
    const calls = [];
    const run = (args) => { calls.push(args); if (/\/issues\?/.test(args[1])) return { code: 0, out: '[]', err: '' }; return args[1] === 'view' ? view : { code: 0, out: '', err: '' }; };
    const res = mergePr({ run, repo: 'nitsuah/fire', pr: 7, headSha: 'abc', body: 'x', config: {}, env: {} });
    return { res, merged: calls.some((c) => c[1] === 'merge') };
};
const labels = (...names) => ({ code: 0, out: JSON.stringify({ labels: names.map((name) => ({ name })) }), err: '' });

test('a PR labelled security-review is held with a reason and never merged', () => {
    const { res, merged } = attempt(labels('imp', HOLD_LABEL));
    assert.equal(merged, false);
    assert.deepEqual([res.code, res.held], [1, true]);
    assert.equal(res.err, 'held by the security-review label');
});

test('labels that cannot be read hold the PR', () => {
    for (const view of [{ code: 1, out: '', err: 'boom' }, { code: 0, out: 'not json', err: '' }]) {
        const { res, merged } = attempt(view);
        assert.equal(merged, false);
        assert.match(res.err, /could not read the PR labels/);
    }
});

test('other labels merge as before', () => {
    const { res, merged } = attempt(labels('imp', 'risk:low'));
    assert.equal(res.code, 0);
    assert.equal(merged, true);
});

test('bugbot unjam also leaves a held PR alone', () => {
    assert.ok(UNJAM_HOLD_LABELS.includes(HOLD_LABEL));
});
