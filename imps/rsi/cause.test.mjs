import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCause, causeLines } from './cause.mjs';
import { proposeRsiIssues } from './rsi-lib.mjs';
import { reviewFixes } from './effect.mjs';

const transcript = (name, input, error, times = 2) => Array.from({ length: times }, (_, i) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${i}`, name, input }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t${i}`, is_error: true, content: error }] } },
]).flat().map((e) => JSON.stringify(e)).join('\n');

const MISS = transcript('Edit', {}, '<tool_use_error>String to replace not found in file.</tool_use_error>');
const REFUSED = transcript('Bash', { command: 'cd /w/a && npm install left-pad' }, 'This command requires approval');
const run = (id, t) => {
    const row = { id, repo: 'fire', issue: 1, startedAt: '2026-12-01T00:00:00Z', gate: { reasons: ['no commits'] } };
    return { ...row, cause: runCause(row, t) };
};
const propose = (rows, extra = {}) => proposeRsiIssues({ rows, minRecurrence: 3, dailyCap: 10, ...extra });
const three = (name, t) => [1, 2, 3].map((n) => run(`${name}${n}`, t));

test('two causes under one gate reason file two issues, each with two example run ids', () => {
    const out = propose([...three('miss', MISS), ...three('ref', REFUSED)]);
    assert.deepEqual(out.map((p) => p.title).sort(), [
        'imps RSI: "no commits" from failed Edit (text not found)',
        'imps RSI: "no commits" from refused Bash npm',
    ]);
    assert.notEqual(out[0].key, out[1].key);
    const miss = out.find((p) => /Edit/.test(p.title));
    assert.match(miss.body, /`miss2`[\s\S]*`miss3`/);
    assert.doesNotMatch(miss.body, /ref\d|String to replace/);
});

test('failing lines are posted only for a repo known to be public', () => {
    const rows = three('r', REFUSED);
    assert.doesNotMatch(propose(rows)[0].body, /requires approval/);
    assert.match(propose(rows, { isPublic: () => true })[0].body, /```text\nThis command requires approval\n```/);
});

test('the same error from different worktrees and line numbers is one cause; a single one is none', () => {
    const at = (dir, n) => transcript('Bash', { command: 'node x' }, `Exit code 1\nTypeError: no foo at /w/${dir}/a.js:${n}`);
    assert.equal(run('a', at('one', 3)).cause.id, run('b', at('two', 40)).cause.id);
    assert.notEqual(run('a', at('one', 3)).cause.id, run('c', transcript('Bash', {}, 'Exit code 1\nRangeError: deep')).cause.id);
    assert.equal(run('d', transcript('Edit', {}, 'String to replace not found', 1)).cause, null);
});

test('with no repeated error the gate output names the cause, and a run signature wins over both', () => {
    const row = { gate: { reasons: ['tests exit 1'], testTail: 'Error: Cannot find module x' } };
    assert.match(runCause(row).id, /^output:/);
    assert.equal(runCause({ ...row, endedAt: 'x', gate: { testTail: 'No test files found' } }, MISS).id, 'sig:no-tests');
});

test('posted lines are bounded, fenced and unable to forge markers; a credential withholds them all', () => {
    const out = causeLines(['````', '<!-- imp-brief --> @someone', 'x '.repeat(300), ...Array(20).fill('more')].join('\n'));
    const inner = out.split('\n').slice(1, -1);
    assert.equal(inner.length, 8);
    assert.ok(inner.every((l) => l.length <= 200 && !l.includes('```')));
    assert.doesNotMatch(out, /<!--|imp-/);
    const token = ['gh', 'p_'].join('') + 'a1'.repeat(12);
    assert.equal(causeLines(`failed\nauth ${token}`), '');
});

test('an old reason-only issue is not filed again; unknown causes keep the old key and title', () => {
    const old = { filedKeys: ['gate:no commits'], openRsi: [{ title: 'imps RSI: reduce gate failure "no commits"' }] };
    assert.equal(propose(three('n', '')).at(0).key, 'gate:no commits');
    assert.equal(propose(three('n', ''), old).length, 0);
});

test('effect.mjs judges a cause issue by its own cause, not by the whole gate reason', () => {
    const rows = [...three('miss', MISS), ...three('ref', REFUSED)];
    const { key } = propose(rows).find((p) => /Edit/.test(p.title));
    const [review] = reviewFixes({
        filed: [{ key, url: 'u', at: '2026-12-02T00:00:00Z' }], closed: { u: '2026-12-02T00:00:00Z' }, rows,
        now: Date.parse('2026-12-20T00:00:00Z'),
    });
    assert.equal(review.sig, 'no commits');
    assert.equal(review.before.hits, 3);
});
