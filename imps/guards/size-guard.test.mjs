// node --test imps/*.test.mjs. This file is also the kit's CI size check: it fails when a source file grows
// past the limit without a baseline entry, or a baselined file grows. No workflow change needed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ratchetReasons, guardProblems, staleBaseline, isSizedSource, countLines, changedSizes, ratchetOn, ratchetLimits, repoSizes, SPLIT_MARK } from './size-ratchet.mjs';
import { failurePoint } from '../lib.mjs';
import { classify } from '../felguard-lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('CI: no kit source file is over the limit unless baselined, and none grew past its baseline', () => {
    const baseline = JSON.parse(readFileSync(join(ROOT, 'imps', 'guards', 'size-baseline.json'), 'utf8')).files;
    assert.deepEqual(guardProblems(repoSizes(ROOT), baseline), []);
});

test('only source code is sized: tests, docs, data, vendored office validators are exempt', () => {
    for (const p of ['imps/lib.mjs', 'src/a.ts', 'app/x.py', 'run.ps1']) assert.equal(isSizedSource(p), true, p);
    for (const p of ['imps/lib.test.mjs', 'tests/a.js', 'test_x.py', 'README.md', 'a.json', 'x.min.js', 'types.d.ts', 'skills/pptx/scripts/office/validators/base.py', 'App.css'])
        assert.equal(isSizedSource(p), false, p);
    assert.equal(countLines('a\nb\n'), 2); assert.equal(countLines('a\nb'), 2); assert.equal(countLines(''), 0);
});

test('gate ratchet: crossing the limit, or growing an over-limit file past the allowance, says split first', () => {
    const r = ratchetReasons([
        { path: 'src/a.js', before: 640, after: 660 },
        { path: 'src/big.js', before: 1076, after: 1090 },
        { path: 'src/big2.js', before: 1076, after: 1100 },
        { path: 'src/new.js', before: null, after: 900 },
        { path: 'src/small.js', before: 100, after: 300 },
        { path: 'tests/huge.test.js', before: 10, after: 2000 },
        { path: 'src/shrunk.js', before: 1500, after: 1200 },
    ]);
    assert.equal(r.length, 3);
    assert.match(r[0], /^split first: src\/a\.js would grow 640 -> 660 lines, past the 650-line limit/);
    assert.match(r[1], /^split first: src\/big2\.js is already 1076 lines and grew by 24 \(max 20/);
    assert.match(r[2], /^split first: src\/new\.js would grow 0 -> 900/);
    assert.deepEqual(ratchetReasons([{ path: 'src/a.js', before: 790, after: 805 }], { threshold: 1000, growth: 20 }), []);
});

test('baseline ratchet: growth fails, unlisted big files fail, shrink is flagged for tightening', () => {
    const sizes = { 'a.mjs': 900, 'b.mjs': 1200, 'c.mjs': 700, 'd.mjs': 850 };
    const p = guardProblems(sizes, { 'a.mjs': 900, 'b.mjs': 1100, 'c.mjs': 950 });
    assert.equal(p.length, 2);
    assert.match(p[0], /b\.mjs: 1200 lines, up from its baseline of 1100/);
    assert.match(p[1], /d\.mjs: 850 lines .* not in the size baseline \(imps\/guards\/size-baseline\.json, or \.size-baseline\.json in other repos\)/);
    assert.deepEqual(staleBaseline(sizes, { 'a.mjs': 950, 'b.mjs': 1200, 'c.mjs': 950, 'gone.mjs': 900 }), ['a.mjs', 'c.mjs', 'gone.mjs']);
});

test('changedSizes reads base and head from git without touching the worktree', () => {
    const d = mkdtempSync(join(tmpdir(), 'ratchet-'));
    const g = (...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8' });
    try {
        g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
        writeFileSync(join(d, 'a.js'), 'x\n'.repeat(640)); writeFileSync(join(d, 'n.md'), 'x\n'); g('add', '.'); g('commit', '-qm', 'base');
        const base = g('rev-parse', 'HEAD').stdout.trim();
        writeFileSync(join(d, 'a.js'), 'x\n'.repeat(660)); writeFileSync(join(d, 'b.js'), 'y\n'); g('add', '.'); g('commit', '-qm', 'head');
        const sizes = changedSizes(d, base, 'HEAD', ['a.js', 'b.js', 'n.md']);
        assert.deepEqual(sizes, [{ path: 'a.js', before: 640, after: 660 }, { path: 'b.js', before: null, after: 1 }]);
        assert.match(ratchetReasons(sizes)[0], /a\.js would grow 640 -> 660/);
    } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a split-first failure is phase size, and felguard names the file to split', () => {
    const reason = `${SPLIT_MARK} vhs/src/server.js would grow 790 -> 830 lines, past the 800-line limit. Split it by responsibility before adding to it.`;
    assert.equal(failurePoint({ gate: { reasons: [reason] }, metrics: { firstEditTurn: 3, tools: { Edit: 2 } } }).phase, 'size');
    const c = classify({ kind: 'issue', repo: 'vhs', title: 'fix: x', labels: ['imp:failed'], comments: [`The gate failed: ${reason}\n<!-- imp-run {"v":1,"phase":"size","end":"success","firstEditTurn":3} -->`] });
    assert.equal(c.cls, 'too-big');
    assert.match(c.why, /vhs\/src\/server\.js is over the size limit: split that file/);
});

test('switches and tuning', () => {
    assert.equal(ratchetOn({}), true);
    assert.equal(ratchetOn({ IMPS_SIZE_RATCHET: '0' }), false);
    assert.deepEqual(ratchetLimits({}), { threshold: 650, growth: 20 });
    assert.deepEqual(ratchetLimits({ IMPS_SIZE_THRESHOLD: '1000', IMPS_SIZE_GROWTH: 'x' }), { threshold: 1000, growth: 20 });
    const imp = readFileSync(join(ROOT, 'imps', 'imp-gate.mjs'), 'utf8');
    // The gate's ratchet now runs from gate v2 (guards/gate-v2.mjs), which reads the same files and limits.
    assert.match(imp, /gateV2Reasons\(\{ wt: r\.worktree, base: r\.baseSha, head: impHead, files: g\.files/);
    const v2 = readFileSync(join(ROOT, 'imps', 'guards', 'gate-v2.mjs'), 'utf8');
    assert.match(v2, /if \(ratchetOn\(env\)\) \{[^]*?const named = spawnSync\('git', \['diff', '--name-only', '-z', '--no-renames'[^]*?ratchetReasons\(changedSizes\(wt, base, head, named\.length \? named : files\), ratchetLimits\(env\)\)/);
});

test('felguard: a size failure wins over the no-edit fallback and names the file from the latest run', () => {
    const run = (file, extra = '') => `The gate failed: split first: ${file} would grow 790 -> 805 lines, past the 800-line limit\n<!-- imp-run {"v":1,"phase":"size","end":"success"${extra}} -->`;
    // firstEditTurn null: the imp committed through Bash. Still too-big, not slow-explore.
    const c = classify({ kind: 'issue', repo: 'vhs', title: 'fix: x', labels: ['imp:failed'], comments: [run('src/a.js'), run('src/b.js', ',"firstEditTurn":null')] });
    assert.equal(c.cls, 'too-big');
    assert.deepEqual(c.paths, ['src/b.js']);
});

test('C and C++ sources are sized; a repo scan that cannot list files fails instead of passing', () => {
    for (const p of ['src/parser.cpp', 'lib/x.cts', 'a.c', 'b.cc', 'inc/x.h', 'inc/y.hpp']) assert.equal(isSizedSource(p), true, p);
    const notRepo = mkdtempSync(join(tmpdir(), 'size-norepo-'));
    try { assert.throws(() => repoSizes(join(notRepo, 'missing')), /git ls-files failed/); } finally { rmSync(notRepo, { recursive: true, force: true }); }
});

test('default boundary: a new file at 650 lines passes, 651 is rejected, an over file may grow only 20', () => {
    assert.deepEqual(ratchetReasons([{ path: 'src/new.js', before: null, after: 650 }]), []);
    assert.equal(ratchetReasons([{ path: 'src/new.js', before: null, after: 651 }]).length, 1);
    assert.deepEqual(ratchetReasons([{ path: 'src/a.js', before: 660, after: 680 }]), []);
    assert.equal(ratchetReasons([{ path: 'src/a.js', before: 660, after: 681 }]).length, 1);
});

test('repoSizes still scans when git cannot read the checkout (container worktree), and a missing root stays fatal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'size-nogit-'));
    try {
        writeFileSync(join(dir, '.git'), 'gitdir: /no/such/host/path\n'); // a worktree pointer git cannot follow
        writeFileSync(join(dir, 'big.js'), 'x\n'.repeat(700));
        writeFileSync(join(dir, 'small.js'), 'x\n');
        const sizes = repoSizes(dir);
        assert.equal(sizes['big.js'], 700);
        assert.equal(sizes['small.js'], 2 - 1);
        assert.ok(guardProblems(sizes, {}).length > 0);
        assert.throws(() => repoSizes(join(dir, 'missing')), /git ls-files failed/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});
