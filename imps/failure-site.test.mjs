import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { failureSite, failureSites, failureSignature, sameFailureNote } from './failure-site.mjs';

function tree(files) {
    const wt = mkdtempSync(join(tmpdir(), 'site-'));
    for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(wt, name, '..'), { recursive: true });
        writeFileSync(join(wt, name), text);
    }
    return wt;
}

const TAP = `not ok 2 - logs
  ---
  location: '/app/v/a.test.mjs:1:1'
  error: 'content is not defined'
  name: 'ReferenceError'
  stack: |-
    TestContext.<anonymous> (file:///app/v/a.test.mjs:5:24)
    async Test.run (node:internal/test_runner/test:1054:7)`;

test('shows the failing line, not the test start, and says the name is not declared', () => {
    const wt = tree({ 'v/a.test.mjs': 'test("logs", () => {\n  const a = 1;\n\n\n  assert.ok(content.includes("x"));\n});\n' });
    const out = failureSite(wt, TAP);
    assert.match(out, /v\/a\.test\.mjs line 5:/);
    assert.match(out, /> 5: {3}assert\.ok\(content/);
    assert.match(out, /`content` is used in v\/a\.test\.mjs but nothing there declares/);
    rmSync(wt, { recursive: true, force: true });
});

test('a name declared in another block is reported with its line', () => {
    const wt = tree({ 'v/a.test.mjs': '{\n  const content = 1;\n}\n\nassert.ok(content);\n' });
    assert.match(failureSite(wt, TAP), /declared at v\/a\.test\.mjs:2/);
    rmSync(wt, { recursive: true, force: true });
});

test('reads tsc positions and skips node_modules and files outside the worktree', () => {
    const wt = tree({ 'c/Row.tsx': 'a\nb\nc\n', 'node_modules/x/i.js': 'a\n' });
    const out = 'at node_modules/x/i.js:1:1\nat /usr/lib/y.js:1:1\nc/Row.tsx(2,3): error TS2304: Cannot find name \'z\'.';
    assert.deepEqual(failureSites(wt, out), [{ file: 'c/Row.tsx', line: 2 }]);
    assert.equal(failureSite(wt, 'nothing to point at'), '');
    rmSync(wt, { recursive: true, force: true });
});

test('the same message on another line is the same failure', () => {
    const a = failureSignature('c/Row.tsx(83,3): error TS2339: Property \'x\' does not exist.');
    assert.equal(a, failureSignature('c/Row.tsx(99,3): error TS2339: Property \'x\' does not exist.'));
    assert.notEqual(a, failureSignature('c/Row.tsx(83,3): error TS2304: Cannot find name \'x\'.'));
    assert.equal(sameFailureNote(1), '');
    assert.match(sameFailureNote(3), /3 in a row/);
});

test('runtest counts the same failure across edits and says so', () => {
    const home = mkdtempSync(join(tmpdir(), 'site-home-'));
    // .imp/ ignored as in a worktree that has run before: the run log must not change the fingerprint.
    const wt = tree({ 'a.js': 'const x = 1;\nmissing();\n', '.gitignore': '.imp/\n' });
    const git = (...a) => spawnSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a]);
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'x');
    const brief = join(home, 'brief.md');
    writeFileSync(brief, '---\nrepo: r\nissue: 1\ntest: node a.js\nmaxLines: 100\nallow: a.js\n---\n## Issue\nx\n');
    writeFileSync(join(home, 'runs.jsonl'), JSON.stringify({ id: 'imp_1', repo: 'r', issue: 1, worktree: wt, brief }) + '\n');
    const run = () => spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'runtest.mjs')], { cwd: wt, encoding: 'utf8', env: { ...process.env, IMPS_HOME: home } }).stdout;
    const first = run();
    assert.match(first, /> 2: missing\(\);/);
    assert.doesNotMatch(first, /same failure/);
    writeFileSync(join(wt, 'a.js'), 'const x = 2;\nmissing();\n');
    assert.match(run(), /same failure as the last run \(2 in a row\)/);
    rmSync(home, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
});

test('a worktree path with a space or a Windows short name still locates the failure', () => {
    for (const prefix of ['si te-', 'SITE~1-']) {
        const wt = mkdtempSync(join(tmpdir(), prefix));
        writeFileSync(join(wt, 'a.js'), 'missing();\n');
        const file = join(wt, 'a.js');
        for (const line of [`    at Object.<anonymous> (${file}:1:1)`, `${file}:1`, `at file://${wt.startsWith('/') ? '' : '/'}${wt.replaceAll('\\', '/')}/a.js:1:1`]) {
            assert.deepEqual(failureSites(wt, line), [{ file: 'a.js', line: 1 }], line);
        }
        rmSync(wt, { recursive: true, force: true });
    }
});
