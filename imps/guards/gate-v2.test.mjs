import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { diffGuardReasons, smokeFiles, smokeReasons, importSmoke, readDiffInputs, gateV2Reasons } from './gate-v2.mjs';
import { failurePoint } from '../diagnostics.mjs';
import { gateFailureSignatures } from '../telemetry.mjs';
import { classify } from '../felguard-lib.mjs';

const base = { paths: ['imps/tier.mjs', 'imps/dispatch.mjs', 'imps/guards/size-baseline.json', 'package.json', 'README.md'] };
const guard = (over) => diffGuardReasons({ base, ...over });

test('deleting more than 40% of a touched file fails; a small rewrite, a split brief and tests do not', () => {
    const r = guard({ files: [{ path: 'imps/tier.mjs', added: 5, deleted: 60, before: 100 }] });
    assert.equal(r.length, 1);
    assert.match(r[0], /^guard: deletes 60 of 100 lines \(60%\) of imps\/tier\.mjs/);
    assert.deepEqual(guard({ files: [{ path: 'imps/tier.mjs', added: 30, deleted: 30, before: 100 }] }), []);
    assert.deepEqual(guard({ files: [{ path: 'imps/tier.mjs', added: 0, deleted: 10, before: 12 }] }), []); // tiny file
    assert.deepEqual(guard({ files: [{ path: 'imps/tier.mjs', added: 5, deleted: 60, before: 100 }], move: true }), []);
    assert.deepEqual(guard({ files: [{ path: 'imps/tier.test.mjs', added: 5, deleted: 60, before: 100 }] }), []);
});

test('size baselines and allowlists are never edited unless allow: names them', () => {
    const f = [{ path: 'imps/guards/size-baseline.json', added: 1, deleted: 1, before: 8 }, { path: 'imps/foo-allowlist.json', added: 1, deleted: 0, before: null }];
    assert.equal(guard({ files: f }).length, 2);
    assert.equal(guard({ files: f, allow: ['imps/guards/', 'imps/foo-allowlist.json'] }).length, 0);
});

test('package.json and lockfiles need allow: to name them', () => {
    const f = [{ path: 'package.json', added: 1, deleted: 0, before: 20 }, { path: 'package-lock.json', added: 9, deleted: 2, before: 90 }];
    assert.equal(guard({ files: f }).length, 2);
    assert.equal(guard({ files: f, allow: ['package'] }).length, 0);
});

test('a new CHANGELOG is refused where none existed, and fine where one did', () => {
    const f = [{ path: 'CHANGELOG.md', added: 3, deleted: 0, before: null }];
    assert.match(guard({ files: f })[0], /has no CHANGELOG/);
    assert.deepEqual(guard({ files: f, base: { paths: [...base.paths, 'docs/CHANGELOG.md'] } }), []);
});

test('a new module named like an existing one elsewhere is a second system; generic names, tests and splits are fine', () => {
    const r = guard({ files: [{ path: 'imps/guards/tier.mjs', added: 40, deleted: 0, before: null }] });
    assert.match(r[0], /same name as existing imps\/tier\.mjs/);
    assert.deepEqual(guard({ files: [{ path: 'imps/guards/new-thing.mjs', added: 40, deleted: 0, before: null }] }), []);
    assert.deepEqual(guard({ files: [{ path: 'imps/guards/tier.test.mjs', added: 40, deleted: 0, before: null }] }), []);
    assert.deepEqual(guard({ files: [{ path: 'imps/guards/tier.mjs', added: 40, deleted: 0, before: null }], move: true }), []);
    assert.deepEqual(guard({ files: [{ path: 'imps/x/index.mjs', added: 4, deleted: 0, before: null }], base: { paths: ['imps/index.mjs'] } }), []);
});

test('import smoke: only runtime JS is imported, only load errors count, a missing bare dependency does not', () => {
    assert.deepEqual(smokeFiles(['a.mjs', 'b.test.mjs', 'c.md', 'x/d.js', 'e.ts', 'node_modules/f.js', 'tests/g.js']), ['a.mjs', 'x/d.js']);
    const out = [
        "SMOKE-FAIL imps/a.mjs: SyntaxError: Unexpected token | x",
        "SMOKE-FAIL imps/b.mjs: Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/app/imps/gone.mjs' imported from /app/imps/b.mjs",
        "SMOKE-FAIL imps/c.mjs: Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'zod' imported from /app/imps/c.mjs",
        "SMOKE-FAIL imps/d.mjs: Error: boom at runtime",
        "SMOKE-FAIL imps/e.mjs: SyntaxError: The requested module './x.mjs' does not provide an export named 'nope'",
    ].join('\n');
    assert.deepEqual(smokeReasons(out).map((s) => s.split(':')[2].trim()), ['imps/a.mjs', 'imps/b.mjs', 'imps/e.mjs']);
});

test('importSmoke runs docker once for the touched modules, and fails open when docker is not usable', () => {
    const calls = [];
    const ok = importSmoke('/wt', ['imps/a.mjs', 'README.md'], { run: (...a) => (calls.push(a), { status: 0, stdout: 'SMOKE-FAIL imps/a.mjs: SyntaxError: bad\n' }) });
    assert.equal(ok.length, 1);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][1].slice(0, 6), ['run', '--rm', '-v', '/wt:/app', '-w', '/app']);
    assert.equal(calls[0][1].at(-1), '["imps/a.mjs"]');
    const log = console.log; console.log = () => {};
    try {
        assert.deepEqual(importSmoke('/wt', ['imps/a.mjs'], { run: () => ({ status: 125, stdout: '' }) }), []);
        assert.deepEqual(importSmoke('/wt', ['imps/a.mjs'], { run: () => ({ error: new Error('ENOENT') }) }), []);
    } finally { console.log = log; }
    assert.deepEqual(importSmoke('/wt', ['README.md'], { run: () => assert.fail('no modules, no docker') }), []);
});

function repo() {
    const dir = mkdtempSync(join(tmpdir(), 'gate-v2-'));
    const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8' });
    const put = (p, t) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), t); };
    git('init', '-q');
    return { dir, git, put };
}

test('gateV2Reasons on a real diff: deletions, a second module, a baseline edit, and the full suite', () => {
    const { dir, git, put } = repo();
    try {
        put('lib/tier.mjs', Array.from({ length: 50 }, (_, i) => `export const a${i} = ${i};`).join('\n') + '\n');
        put('lib/size-baseline.json', '{"a":1}\n');
        git('add', '.'); git('commit', '-qm', 'base');
        const baseSha = git('rev-parse', 'HEAD').trim();
        put('lib/tier.mjs', 'export const a0 = 0;\n');
        put('lib/deeper/tier.mjs', 'export const b = 1;\n');
        put('lib/size-baseline.json', '{"a":2}\n');
        git('add', '.'); git('commit', '-qm', 'imp');
        const head = git('rev-parse', 'HEAD').trim();
        const env = { IMPS_SIZE_RATCHET: '0', IMPS_GATE_SMOKE: '0' };
        const inputs = readDiffInputs(dir, baseSha, head);
        assert.deepEqual(inputs.files.map((f) => [f.path, f.before]).sort(), [['lib/deeper/tier.mjs', null], ['lib/size-baseline.json', 1], ['lib/tier.mjs', 50]]);
        let ran = 0;
        const r = gateV2Reasons({ wt: dir, base: baseSha, head, meta: { allow: 'lib/', fullTest: 'npm test', test: 'node --test x' }, fullTest: () => (ran++, 3), env });
        assert.equal(ran, 1);
        assert.ok(r.some((x) => /^guard: deletes 49 of 50/.test(x)));
        assert.ok(r.some((x) => /same name as existing lib\/tier\.mjs/.test(x)));
        assert.ok(r.some((x) => /^guard: full test suite exit 3/.test(x)));
        assert.equal(r.some((x) => /size baseline/.test(x)), false); // allow: names lib/
        assert.deepEqual(gateV2Reasons({ wt: dir, base: baseSha, head, meta: {}, env: { ...env, IMPS_GATE_V2: '0' } }), []);
        const same = gateV2Reasons({ wt: dir, base: baseSha, head, meta: { allow: 'lib/', fullTest: 'npm test', test: 'npm test' }, fullTest: () => assert.fail('same as test:'), env });
        assert.equal(same.some((x) => /full test/.test(x)), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a guard failure is routed: the failure point is phase guard, felguard classifies it, telemetry has a kind', () => {
    const reasons = ['guard: deletes 60 of 100 lines (60%) of imps/tier.mjs; keep it'];
    const fp = failurePoint({ gate: { reasons }, metrics: { firstEditTurn: 2, tools: { Edit: 3 } } });
    assert.equal(fp.phase, 'guard');
    assert.deepEqual(gateFailureSignatures(reasons).map((s) => s.kind), ['gate-guard']);
    assert.equal(classify({ title: 't', body: '', comments: ['<!-- imp-run {"v":1,"phase":"guard","end":"success"} -->\nguard: deletes 60 of 100'] }).cls, 'guard');
});
