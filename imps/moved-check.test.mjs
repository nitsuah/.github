import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { codeLines, copiedFiles, movedCheck } from './moved-check.mjs';

const body = Array.from({ length: 12 }, (_, i) => `    const value${i} = compute(${i}, options);`).join('\n');
const fn = `function payToSlider(options) {\n${body}\n    return value11 + value10;\n}\n`;

test('a copy whose original is still there is reported; a real move is not', () => {
    const added = { 'src/pay.js': `export ${fn}` };
    const found = copiedFiles(added, { 'src/handlers.js': `const keep = somethingElse();\n${fn}` });
    assert.deepEqual(found.map((f) => [f.file, f.source]), [['src/pay.js', 'src/handlers.js']]);
    assert.deepEqual(copiedFiles(added, { 'src/handlers.js': "import { payToSlider } from './pay.js';\nconst keep = somethingElse();" }), []);
});

test('a few shared lines, imports and comments are not a copy', () => {
    assert.deepEqual(codeLines("import { a } from './a.js';\n// a long comment line here\n# another comment line\n}\nshort"), []);
    const shared = body.split('\n').slice(0, 5).join('\n');
    assert.deepEqual(copiedFiles({ 'a.js': shared }, { 'b.js': shared }), []);
    const mostlyNew = `${body}\n${Array.from({ length: 30 }, (_, i) => `const fresh${i} = brandNew(${i});`).join('\n')}`;
    assert.deepEqual(copiedFiles({ 'a.js': mostlyNew }, { 'b.js': body }), []);
});

test('movedCheck reads a worktree: committed or not, only code files, and only against allow:', () => {
    const wt = mkdtempSync(join(tmpdir(), 'moved-'));
    const git = (dir, ...args) => {
        const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
        return { code: r.status, out: String(r.stdout || '').trim() };
    };
    try {
        git(wt, 'init', '-q');
        writeFileSync(join(wt, 'handlers.js'), fn);
        git(wt, 'add', '-A');
        git(wt, 'commit', '-qm', 'base');
        const baseSha = git(wt, 'rev-parse', 'HEAD').out;
        const check = (allow = ['handlers.js', ' pay.js'], env = {}) => movedCheck({ wt, baseSha, allow, git, env });
        assert.equal(check(), '');
        writeFileSync(join(wt, 'pay.test.js'), fn);
        assert.equal(check(), '', 'a test may hold a copy');
        writeFileSync(join(wt, 'pay.js'), `export ${fn}`);
        assert.match(check(), /code copied, not moved: pay\.js repeats \d+ lines that are still in handlers\.js/);
        git(wt, 'add', '-A');
        git(wt, 'commit', '-qm', 'copy');
        assert.match(check(), /pay\.js/, 'committed too');
        assert.equal(check(['pay.js']), '', 'the source is not in scope');
        assert.equal(check(undefined, { IMPS_MOVED_CHECK: '0' }), '');
        writeFileSync(join(wt, 'handlers.js'), "import { payToSlider } from './pay.js';\n");
        assert.equal(check(), '');
    } finally { rmSync(wt, { recursive: true, force: true }); }
});

test('the gate and runtest both use it', () => {
    for (const f of ['./imp-gate.mjs', './runtest.mjs']) assert.match(readFileSync(new URL(f, import.meta.url), 'utf8'), /movedCheck\(\{ wt: /);
});
