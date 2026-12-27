import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lintBrief } from './brieflint.mjs';
import { proveFile } from './prove-brief.mjs';

const HEAD = '---\nrepo: r\nissue: 5\nmaxLines: 40\nallow: a.mjs,a.test.mjs\ntest: docker run {wt} a.test.mjs\nlint: docker run l a.mjs\n---\n## The fix\nWhy.\n\n';
const EDIT = '1. In `a.mjs`, find:\n~~~\nexport const a = 1;\n~~~\nand replace it with:\n~~~\nexport const a = 2;\n~~~\n';
const FULL = `${HEAD}${EDIT}2. Create \`a.test.mjs\` with exactly this content:\n~~~\n// t\n~~~\n`;

function prove(text, status = () => 0) {
    const root = mkdtempSync(join(tmpdir(), 'prove-test-')), up = join(root, 'up'), ran = [];
    const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
    try {
        mkdirSync(up); git(up, 'init', '-q', '-b', 'main'); git(up, 'config', 'user.name', 't'); git(up, 'config', 'user.email', 't@t');
        writeFileSync(join(up, 'a.mjs'), 'export const a = 1;\n'); git(up, 'add', '.'); git(up, 'commit', '-qm', 'base');
        execFileSync('git', ['clone', '-q', up, join(root, 'r')]);
        writeFileSync(join(root, 'b.md'), text);
        const shell = (wt, cmd) => { ran.push([cmd.replace(wt.replaceAll('\\', '/'), 'WT'), existsSync(join(wt, 'a.test.mjs'))]); return { status: status(cmd), stdout: 'boom', stderr: '' }; };
        const r = proveFile(join(root, 'b.md'), { codeDir: root, shell });
        return { ...r, ran, left: git(join(root, 'r'), 'worktree', 'list').trim().split('\n').length, dirty: git(join(root, 'r'), 'status', '--short') };
    } finally { rmSync(root, { recursive: true, force: true }); }
}

test('a complete brief is applied, then its test and lint run; nothing is left behind', () => {
    const r = prove(FULL);
    assert.equal(r.verdict, 'PROVEN');
    assert.deepEqual(r.ran, [['docker run WT a.test.mjs', true], ['docker run l a.mjs', true]]);
    assert.deepEqual([r.left, r.dirty], [1, '']);
});

test('a failing test or lint, or an edit that does not fit, is broken', () => {
    assert.match(prove(FULL, () => 1).why, /^test exit 1\n[\s\S]*boom/);
    const lint = prove(FULL, (c) => (c.includes(' l ') ? 2 : 0));
    assert.equal(lint.verdict, 'BROKEN'); assert.match(lint.why, /^lint exit 2/);
    const miss = prove(FULL.replace('a = 1', 'b = 1'));
    assert.equal(miss.verdict, 'BROKEN'); assert.equal(miss.ran.length, 0);
    assert.equal(prove(FULL.replace('repo: r', 'repo: ../x')).verdict, 'BROKEN');
    assert.match(prove(FULL.replace('Create `a.test.mjs`', 'Create `b.mjs`')).why, /cannot create b\.mjs: not in allow:/);
});

test('a brief that leaves work to a model says so and runs nothing', () => {
    const part = prove(`${HEAD}${EDIT}2. Write the test.\n`);
    assert.equal(part.verdict, 'PARTIAL'); assert.equal(part.ran.length, 0);
    assert.equal(prove(`${HEAD}1. Change a to 2.\n`).verdict, 'NOCODE');
});

test('brieflint accepts a test file the brief creates, and names a step a model would retype', () => {
    const opts = { exists: (p) => p === 'a.mjs' };
    assert.deepEqual(lintBrief(FULL, opts).problems, []);
    assert.ok(lintBrief(`${HEAD}${EDIT}`, opts).warnings.some((w) => w.startsWith('test file not on origin/main')));
    assert.ok(lintBrief(`${HEAD}1. At the end of \`a.mjs\` add:\n~~~\nx\n~~~\n`, {}).warnings.some((w) => w.startsWith('step 1 shows code')));
});
