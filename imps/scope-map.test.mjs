import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capLines, outline, scopeMap, scopeMapEnabled } from './scope-map.mjs';

test('outline finds functions, classes, exports, python defs, tests and headings with line numbers', () => {
    const js = 'import x from "y";\nexport async function load(a) {}\nfunction helper() {}\nexport const LIMIT = 3;\nclass Box {}\ntest("loads once", () => {});\n';
    assert.deepEqual(outline(js), [
        { name: 'load', line: 2 }, { name: 'helper', line: 3 }, { name: 'LIMIT', line: 4 }, { name: 'Box', line: 5 }, { name: 'loads once', line: 6 },
    ]);
    assert.deepEqual(outline('class Retry:\n    def call_with_rate_limit_retry(self):\n        pass\n'), [{ name: 'Retry', line: 1 }, { name: 'call_with_rate_limit_retry', line: 2 }]);
    assert.deepEqual(outline('# Title\ntext\n## Part\n'), [{ name: '# Title', line: 1 }, { name: '## Part', line: 3 }]);
});

function tree() {
    const d = mkdtempSync(join(tmpdir(), 'scope-'));
    mkdirSync(join(d, 'src')); mkdirSync(join(d, 'tests'));
    const many = Array.from({ length: 40 }, (_, i) => `export function f${i}() {}`).join('\n') + '\nexport function target() {}\n';
    writeFileSync(join(d, 'src', 'big.mjs'), many);
    writeFileSync(join(d, 'tests', 'a.test.mjs'), 'test("a", () => {});\n');
    return d;
}

test('scopeMap stars brief-named symbols even past the cap, lists dirs, and flags missing files', () => {
    const d = tree();
    try {
        const { text, stats } = scopeMap(d, 'src/big.mjs, tests/, src/new.mjs', 'Fix `target` so it returns early.');
        assert.match(text, /^## Files in scope \(from the runner\)/);
        assert.match(text, /`src\/big\.mjs` \(42 lines\):/);
        assert.match(text, /★ target \(line 41\)/);
        assert.match(text, /and 11 more/);
        assert.match(text, /`tests\/` \(directory\): `a\.test\.mjs`/);
        assert.match(text, /`src\/new\.mjs`: does not exist yet/);
        assert.deepEqual(stats, { entries: 3, missing: 1 });
        assert.match(text, /no GitHub or web access/);
    } finally { rmSync(d, { recursive: true, force: true }); }
});

test('scopeMap never maps outside the worktree and is empty with no allow', (t) => {
    const d = tree();
    try {
        assert.match(scopeMap(d, '../etc/passwd, /etc/hosts', '').text, /outside the repo, not mapped[\s\S]*outside the repo, not mapped/);
        assert.equal(scopeMap(d, '', 'x').text, '');
        const outside = mkdtempSync(join(tmpdir(), 'secret-'));
        writeFileSync(join(outside, 's.mjs'), 'export function secretThing() {}\n');
        // Windows without developer mode may not make symlinks; the imps gate runs this suite there.
        try { symlinkSync(join(outside, 's.mjs'), join(d, 'link.mjs')); } catch (e) { if (e.code === 'EPERM') return t.skip('no symlink permission'); throw e; }
        const viaLink = scopeMap(d, 'link.mjs', 'secretThing').text;
        assert.match(viaLink, /`link\.mjs`: outside the repo, not mapped/);
        assert.doesNotMatch(viaLink, /secretThing/);
        rmSync(outside, { recursive: true, force: true });
        const tiny = scopeMap(d, 'src/big.mjs', '', { symbolsPerFile: 30, filesPerDir: 25, lines: 3 }).text;
        assert.match(tiny, /\(map truncated: some symbols omitted\)/);
    } finally { rmSync(d, { recursive: true, force: true }); }
});

test('kill switch and runner wiring', () => {
    assert.equal(scopeMapEnabled({}), true);
    assert.equal(scopeMapEnabled({ IMPS_SCOPE_MAP: '0' }), false);
    const r = readFileSync(new URL('./runner.mjs', import.meta.url), 'utf8');
    assert.match(r, /if \(scopeMapEnabled\(\)\) map = scopeMap\(wt, fill\(meta\.allow \|\| ''\), body\)\.text/);
    assert.match(r, /\$\{map \? `\$\{map\}\\n\\n` : ''\}/);
});

test('the line cap drops symbol lines, never an allow entry', () => {
    const lines = ['- `a.mjs` (9 lines):', '  - f1 (line 1)', '  - f2 (line 2)', '- `b.mjs` (3 lines):', '  - g1 (line 1)', '- `c.mjs`: does not exist yet.'];
    const out = capLines(lines, 4);
    assert.deepEqual(out.filter((l) => l.startsWith('- `')), ['- `a.mjs` (9 lines):', '- `b.mjs` (3 lines):', '- `c.mjs`: does not exist yet.']);
    assert.deepEqual(out.filter((l) => l.startsWith('  - ')), ['  - f1 (line 1)']);
    assert.match(out.at(-1), /map truncated/);
    assert.deepEqual(capLines(lines, 10), lines);
});

test('directory listings stop at filesPerDir and say how many more', () => {
    const d = mkdtempSync(join(tmpdir(), 'scope-dir-'));
    try {
        mkdirSync(join(d, 'many'));
        for (let i = 0; i < 7; i++) writeFileSync(join(d, 'many', `f${i}.mjs`), '');
        const t = scopeMap(d, 'many', '', { symbolsPerFile: 30, filesPerDir: 3, lines: 80 }).text;
        assert.match(t, /`many` \(directory\): `f0\.mjs`, `f1\.mjs`, `f2\.mjs`, and 4 more/);
        assert.doesNotMatch(t, /f3\.mjs/);
    } finally { rmSync(d, { recursive: true, force: true }); }
});
