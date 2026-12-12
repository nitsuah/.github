// Tests the inline python of .github/workflows/pr-size.yml (it must stay inline so other repos can call the
// workflow without a checkout). The script is extracted from the workflow and its moved_pairs() run on diffs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const yml = readFileSync(fileURLToPath(new URL('../.github/workflows/pr-size.yml', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const body = yml.split("python3 - <<'PY'\n")[1].split('\n          PY')[0];
const script = body.split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');

const dir = mkdtempSync(join(tmpdir(), 'pr-size-'));
const scriptPath = join(dir, 'script.py');
writeFileSync(scriptPath, script);
const harnessPath = join(dir, 'harness.py');
writeFileSync(harnessPath, `import json, sys
ns = {'__name__': 'pr_size'}
exec(open(sys.argv[1]).read(), ns)
print(json.dumps(ns['moved_pairs'](sys.stdin.read())))
`);

const pairs = (diff) => {
    const r = spawnSync('python3', [harnessPath, scriptPath], { input: diff, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
};

const file = (path, lines, { del = false } = {}) => {
    const sign = del ? '-' : '+';
    const head = del ? `--- a/${path}\n+++ /dev/null` : `--- /dev/null\n+++ b/${path}`;
    const range = del ? `@@ -1,${lines.length} +0,0 @@` : `@@ -0,0 +1,${lines.length} @@`;
    return `diff --git a/${path} b/${path}\n${head}\n${range}\n${lines.map((l) => sign + l).join('\n')}\n`;
};
const L = (n, p = 'const value') => Array.from({ length: n }, (_, i) => `${p}${i} = compute(${i});`);

test('a pure move counts as moved lines on both sides', () => {
    assert.equal(pairs(file('a.js', L(10), { del: true }) + file('b.js', L(10))).length, 10);
});

test('a move plus 5 new lines leaves only the 5 new ones unpaired', () => {
    const d = file('a.js', L(10), { del: true }) + file('b.js', [...L(10), ...L(5, 'const extra')]);
    assert.equal(pairs(d).length, 10);
});

test('a line moved within the same file still counts', () => {
    const d = `diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,2 +1,2 @@\n-const same = computeSomething();\n+const same = computeSomething();\n x\n`;
    assert.equal(pairs(d).length, 0);
});

test('short lines do not pair across unrelated files', () => {
    const short = ['x = 1;', '}', 'return;'];
    assert.equal(pairs(file('a.js', short, { del: true }) + file('b.js', short)).length, 0);
    // 10 long moves between a.js and b.js do not make c.js's short lines pair with a.js's.
    const d = file('a.js', [...L(10), ...short], { del: true }) + file('b.js', L(10)) + file('c.js', short);
    assert.equal(pairs(d).length, 10);
});

test('braces and short lines pair inside a moved file pair, blank lines never do', () => {
    const short = ['x = 1;', '}', 'return;', '', '  '];
    const d = file('a.js', [...L(10), ...short], { del: true }) + file('b.js', [...L(10), ...short]);
    assert.equal(pairs(d).length, 13);
    const few = file('a.js', [...L(9), ...short], { del: true }) + file('b.js', [...L(9), ...short]);
    assert.equal(pairs(few).length, 9);
});

test('one deletion pairs with only one addition', () => {
    const d = file('a.js', ['const shared = compute();'], { del: true }) + file('b.js', ['const shared = compute();']) + file('c.js', ['const shared = compute();']);
    assert.equal(pairs(d).length, 1);
});

test('pairs carry the categories of both files', () => {
    const d = file('a.test.js', L(3), { del: true }) + file('src/b.js', L(3));
    assert.deepEqual(pairs(d), [['tests', 'code'], ['tests', 'code'], ['tests', 'code']]);
});

test('a deleted line starting with dashes is not read as a file header', () => {
    const d = `diff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n@@ -1,2 +1,1 @@\n--- not a header, just text\n keep\n` + file('b.md', ['-- not a header, just text']);
    assert.equal(pairs(d).length, 1);
});
