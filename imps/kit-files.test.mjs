import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { kitFiles, KIT_DIR } from './kit-files.mjs';

const tree = (files) => {
    const dir = mkdtempSync(join(tmpdir(), 'kit-files-'));
    for (const f of files) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        writeFileSync(join(dir, f), '');
    }
    return dir;
};

test('walks subfolders, returns POSIX paths relative to the root, and skips node_modules, fixtures, memory and docs', () => {
    const dir = tree([
        'a.mjs', 'a.test.mjs', 'setup.ps1',
        'sub/b.mjs', 'sub/b.test.mjs', 'sub/deep/c.mjs',
        'node_modules/x/x.mjs', 'sub/node_modules/y.mjs',
        'fixtures/f.mjs', 'fixtures/f.test.mjs', 'memory/m.mjs', 'docs/d.mjs', 'sub/docs/e.mjs',
    ]);
    try {
        assert.deepEqual(kitFiles({ dir, ext: '.mjs' }), ['a.mjs', 'a.test.mjs', 'sub/b.mjs', 'sub/b.test.mjs', 'sub/deep/c.mjs']);
        assert.deepEqual(kitFiles({ dir, ext: '.mjs', tests: false }), ['a.mjs', 'sub/b.mjs', 'sub/deep/c.mjs']);
        assert.deepEqual(kitFiles({ dir, tests: true }), ['a.test.mjs', 'sub/b.test.mjs']);
        assert.deepEqual(kitFiles({ dir, ext: '.ps1' }), ['setup.ps1']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the real kit: every root-level module and test is still listed, with the same names as a flat scan', () => {
    const flat = readdirSync(KIT_DIR, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
    const all = kitFiles();
    for (const f of flat) assert.ok(all.includes(f), `${f} is missing from kitFiles()`);
    assert.ok(all.includes('kit-files.mjs'));
    assert.ok(kitFiles({ ext: '.mjs', tests: true }).includes('kit-files.test.mjs'));
    assert.ok(all.every((f) => !f.includes('\\') && !/^(docs|fixtures|memory)\//.test(f)));
});
