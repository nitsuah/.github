import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODING_TASKS, REVIEW_TASKS } from './model-trial-tasks.mjs';
import { changedFiles, gradeCoding, gradeReview, materialize, verdictOf, write } from './model-trial-grade.mjs';

// The unit tests run our own reference solutions with the local node; model-written code only ever runs in Docker.
const local = async (dir) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // else the inner `node --test` reports to this run and exits 0
    return spawnSync(process.execPath, ['--test'], { cwd: dir, env }).status === 0;
};

const src = (id, file, from, to) => {
    const before = CODING_TASKS.find((t) => t.id === id).files[file];
    assert.ok(before.includes(from), `${id}: ${from} not in ${file}`);
    return before.replace(from, to);
};
const GOOD_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { clamp } from '../src/clamp.mjs';\ntest('below', () => assert.equal(clamp(-1, 0, 9), 0));\n";
const SOLUTIONS = {
    'fix-one-line': { 'src/range.mjs': src('fix-one-line', 'src/range.mjs', 'n < to', 'n <= to') },
    'crlf-edit': { 'src/config.mjs': src('crlf-edit', 'src/config.mjs', '500', '5000') },
    'two-files': {
        'src/text.mjs': `${src('two-files', 'src/text.mjs', 'export', 'export')}export const slugify = (s) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join('-');\n`,
        'src/post.mjs': "import { trimAll, slugify } from './text.mjs';\nexport const makePost = (title) => ({ title: trimAll(title), slug: slugify(title) });\n",
    },
    'write-test': { 'src/clamp.mjs': src('write-test', 'src/clamp.mjs', 'return max;', 'return min;'), 'test/clamp.test.mjs': GOOD_TEST },
    'long-file': { 'src/units.mjs': src('long-file', 'src/units.mjs', '210.168', '201.168') },
};

async function graded(id, edits) {
    const task = CODING_TASKS.find((t) => t.id === id);
    const root = mkdtempSync(join(tmpdir(), 'trial-test-'));
    try {
        const dir = join(root, 'repo'), base = materialize(task, dir);
        write(dir, edits);
        return await gradeCoding(task, dir, base, { test: local });
    } finally { rmSync(root, { recursive: true, force: true }); }
}

test('every coding task fails untouched and passes with its reference solution', async () => {
    for (const task of CODING_TASKS) {
        assert.deepEqual(await graded(task.id, {}), { pass: false, reason: 'no file changed' }, task.id);
        const solved = await graded(task.id, SOLUTIONS[task.id]);
        assert.ok(solved.pass, `${task.id}: ${solved.reason}`);
    }
    assert.ok(CODING_TASKS.find((t) => t.id === 'long-file').files['src/units.mjs'].split('\n').length >= 400);
});

test('wrong work fails for the right reason', async () => {
    const why = async (id, edits) => (await graded(id, edits)).reason;
    assert.equal(await why('fix-one-line', { 'src/range.mjs': 'export const sumRange = () => 0;\n' }), 'tests fail');
    assert.match(await why('fix-one-line', { ...SOLUTIONS['fix-one-line'], 'test/range.test.mjs': '' }), /outside scope: test\/range/);
    assert.match(await why('crlf-edit', { 'src/config.mjs': SOLUTIONS['crlf-edit']['src/config.mjs'].replaceAll('\r\n', '\n') }), /CRLF lost/);
    const fix = { 'src/clamp.mjs': SOLUTIONS['write-test']['src/clamp.mjs'] };
    assert.match(await why('write-test', fix), /not created/);
    assert.match(await why('write-test', { ...fix, 'test/clamp.test.mjs': "import { test } from 'node:test';\ntest('nothing', () => {});\n" }), /also passes without the fix/);
    assert.equal(await why('write-test', { 'src/clamp.mjs': 'export const clamp = () => 0;\n', 'test/clamp.test.mjs': GOOD_TEST }), 'tests fail');
});

test('commits count as changes and .imp/ does not', () => {
    const root = mkdtempSync(join(tmpdir(), 'trial-test-'));
    try {
        const task = CODING_TASKS[1], dir = join(root, 'repo'), base = materialize(task, dir);
        assert.ok(readFileSync(join(dir, task.crlf), 'utf8').includes('\r\n'));
        write(dir, { '.imp/runtest.log': 'x', 'new.txt': 'x' });
        assert.deepEqual(changedFiles(dir, base), ['new.txt']);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('review grading needs the planted bug at its place, and silence on the clean diff', () => {
    const [bug, clean] = REVIEW_TASKS;
    const reply = (...findings) => `\`\`\`json\n${JSON.stringify({ verdict: 'comment', summary: 's', findings })}\n\`\`\``;
    const hit = { severity: 'blocker', file: 'src/cart.mjs', line: 4, title: 'off by one' };
    assert.ok(gradeReview(bug, reply(hit)).pass);
    for (const wrong of [{ ...hit, line: 20 }, { ...hit, file: 'src/other.mjs' }, { ...hit, severity: 'nit' }]) assert.equal(gradeReview(bug, reply(wrong)).pass, false);
    assert.equal(gradeReview(bug, reply()).reason, 'planted bug missed');
    assert.ok(gradeReview(clean, reply()).pass);
    assert.equal(gradeReview(clean, reply({ ...hit, severity: 'nit' })).pass, false);
    assert.equal(gradeReview(clean, 'looks good').pass, false);
});

test('the verdict is null until it is certain', () => {
    const r = (status, ...ids) => ids.map((id) => ({ id, status }));
    const code = CODING_TASKS.map((t) => t.id), review = REVIEW_TASKS.map((t) => t.id);
    assert.equal(verdictOf(r('pass', ...code.slice(0, 4))), 'code');
    assert.equal(verdictOf([...r('pass', ...code.slice(0, 3)), ...r('fail', code[3]), ...r('pass', ...review)]), null);
    assert.equal(verdictOf([...r('fail', ...code.slice(0, 2)), ...r('pass', ...review)]), 'review');
    assert.equal(verdictOf([...r('fail', ...code.slice(0, 2)), ...r('pass', review[0])]), null);
    assert.equal(verdictOf([...r('fail', ...code.slice(0, 2), review[1])]), 'none');
    assert.equal(verdictOf([...r('error', ...code), ...r('pass', ...review)]), null);
});
