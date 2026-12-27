import assert from 'node:assert/strict';
import { test } from 'node:test';
import { singleFile } from './bugbot-fixrun.mjs';
import { handBackDue, HANDOFF_MARK } from './bugbot-autofix.mjs';

const at = (file, severity = 'major') => ({ file, severity });

test('singleFile: only when every finding names the same file', () => {
    assert.equal(singleFile([at('a.mjs'), at('a.mjs')]), 'a.mjs');
    for (const none of [[], [at('a.mjs'), at('b.mjs')], [at('a.mjs'), at()], [at()]]) assert.equal(singleFile(none), '');
});

test('a PR with only minor findings is never handed to a human', () => {
    assert.equal(handBackDue({ findings: [at('a.mjs', 'minor'), at('a.mjs', 'nit')], sha: 'abc' }), false);
    assert.equal(handBackDue({ findings: [at('a.mjs', 'minor'), at('a.mjs')], sha: 'abc' }), true);
    assert.equal(handBackDue({ findings: [at('a.mjs')], comments: [{ body: `${HANDOFF_MARK} sha=abc -->` }], sha: 'abc' }), false, 'once per head');
});
