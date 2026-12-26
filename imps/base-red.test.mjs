import { test, describe } from 'node:test';
import { strictEqual, deepStrictEqual, ok } from 'node:assert';
import { awaitedFiles, awaitsNewTest, baseKey, baseRedProblem, baseTail, failingFiles, failingTests, heldBase, preflightProblem, MAIN_RED } from './base-red.mjs';

describe('baseRedProblem', () => {
    test('status 0 returns null', () => {
        strictEqual(baseRedProblem(0), null);
    });

    test('status null returns null', () => {
        strictEqual(baseRedProblem(null), null);
    });

    test('status undefined returns null', () => {
        strictEqual(baseRedProblem(undefined), null);
    });

    test('status 1 and no test file returns string containing exit 1', () => {
        const result = baseRedProblem(1, { test: 'npm test' });
        ok(result);
        ok(result.includes('exit 1'));
    });

    test('status 1 with test file that exists returns string', () => {
        const result = baseRedProblem(1, {
            test: 'node --test imps/x.test.mjs',
            exists: (f) => true
        });
        ok(result);
        ok(result.includes('exit 1'));
    });

    test('status 1 with test file that does not exist returns null', () => {
        const result = baseRedProblem(1, {
            test: 'node --test imps/x.test.mjs',
            exists: (f) => false
        });
        strictEqual(result, null);
    });

    test('two test files, one missing returns null', () => {
        const result = baseRedProblem(1, {
            test: 'node --test tests/a.test.mjs tests/b.test.mjs',
            exists: (f) => f.includes('a.test')
        });
        strictEqual(result, null);
    });

    test('a missing new test file does not hide existing tests that already fail', () => {
        const o = { test: 'node --test imps/a.test.mjs imps/new.test.mjs', exists: (f) => !f.includes('new') };
        ok(baseRedProblem(1, { ...o, output: 'ok 1 - fine\nnot ok 2 - size guard\nnot ok 3 - /app/imps/new.test.mjs' }).startsWith(MAIN_RED));
        strictEqual(baseRedProblem(1, { ...o, output: 'ok 1 - fine\nnot ok 2 - /app/imps/new.test.mjs' }), null);
        strictEqual(baseRedProblem(1, { ...o, expectRed: 'true', output: 'not ok 2 - size guard' }), null);
        strictEqual(failingTests(' FAIL  src/a.test.ts\n FAIL  src/a.test.ts').length, 1);
    });

    test('failingTests counts leaves only: no TODO tests, no suite that failed because of a missing file', () => {
        deepStrictEqual(failingTests('not ok 1 - planned # TODO\nok 2 - fine'), []);
        deepStrictEqual(failingTests('    not ok 1 - new.test.mjs\nnot ok 1 - suite', ['imps/new.test.mjs']), []);
        deepStrictEqual(failingTests('    ok 1 - a\n    not ok 2 - b\nnot ok 1 - suite'), ['b']);
        deepStrictEqual(failingTests('    not ok 1 - later # TODO\nok 1 - suite\nnot ok 2 - real'), ['real']);
    });

    test('expectRed true returns null', () => {
        const result = baseRedProblem(1, {
            test: 'npm test',
            expectRed: 'true'
        });
        strictEqual(result, null);
    });

    test('output containing npm error ENOTEMPTY returns null', () => {
        const result = baseRedProblem(1, {
            test: 'npm test',
            output: 'npm error ENOTEMPTY'
        });
        strictEqual(result, null);
    });

    test('pytest path recognized (red, exists true: string)', () => {
        const result = baseRedProblem(1, {
            test: 'pytest tests/test_a.py',
            exists: (f) => true
        });
        ok(result);
        ok(result.includes('exit 1'));
    });
});

describe('preflightProblem', () => {
    const out = 'ERROR: file or directory not found: tests/test_new.py\n\nno tests ran in 0.01s';
    const cmd = 'python -m pytest -q tests/test_new.py tests/test_old.py';
    const exists = (f) => f === 'tests/test_old.py';

    test('"no tests ran" is expected while the brief has yet to create the test file', () => {
        strictEqual(preflightProblem(4, out, { test: cmd, allow: 'src/a.py, tests/test_new.py' }, exists), null);
        strictEqual(preflightProblem(4, out, { test: cmd, allow: 'tests/' }, exists), null);
    });

    test('a missing test file the brief may not create is still a broken command', () => {
        ok(/selects no tests/.test(preflightProblem(4, out, { test: cmd, allow: 'src/a.py' }, exists)));
        ok(/selects no tests/.test(preflightProblem(5, 'no tests ran in 0.01s', { test: cmd, allow: 'tests/test_new.py' }, () => true)));
        strictEqual(awaitsNewTest({ test: cmd, allow: 'tests/test_new.pyc', exists }), false);
    });

    test('other broken commands stay broken even with a new test file', () => {
        ok(preflightProblem(127, '', { test: cmd, allow: 'tests/test_new.py' }, exists));
    });
});

// The 29 brief-broken runs of 2026-12-13..26 whose base was red.
describe('new test files the command names another way', () => {
    const miss = () => false;
    const cases = [
        ['from a subfolder, no .test in the name', 'dashboard/tests/exec-inprocess-production.js', 'sh -c "npm ci && node --import ./scripts/test-env.mjs tests/exec-inprocess-production.js && node tests/old.js"', "code: 'ERR_MODULE_NOT_FOUND'"],
        ['as a vitest name filter', 'test/content-gen-nonroot.test.mjs', 'sh -c "npm ci && npx vitest run content-gen-nonroot"', 'No test files found, exiting with code 1'],
        ['as a jest path without extension', 'app/tests/e2e-helpers.test.js', 'sh -c "npm ci && npx jest --runInBand tests/e2e-helpers"', 'No tests found, exiting with code 1'],
    ];
    for (const [how, allow, cmd, output] of cases) {
        test(how, () => {
            strictEqual(preflightProblem(1, output, { test: cmd, allow: `src/a.js,${allow}` }, miss), null);
            ok(preflightProblem(1, output, { test: cmd, allow: 'src/a.js' }, miss));
            ok(preflightProblem(1, output, { test: cmd, allow }, () => true));
        });
    }
    test('a source file or a folder in allow: is not a new test', () => {
        deepStrictEqual(awaitedFiles({ test: 'node src/tool.js && npm run tests', allow: 'src/tool.js,tests/', exists: miss }), []);
    });
});

describe('the install fails on the base', () => {
    const meta = { test: 'npm ci && npx vitest run src/new.test.ts', allow: 'src/new.test.ts' };
    test('a broken manifest is main, not the brief', () => {
        for (const out of ['npm error code ERESOLVE\nnpm error ERESOLVE could not resolve', 'npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync', ' ERR_PNPM_OUTDATED_LOCKFILE  Cannot install'])
            ok(preflightProblem(1, out, meta).startsWith(MAIN_RED), out);
    });
    test('npm ci without a lockfile, and npx of a package with no program, name the mistake', () => {
        ok(/no package-lock\.json/.test(preflightProblem(1, 'npm error code EUSAGE\nnpm error\nnpm error The `npm ci` command can only install with an existing package-lock.json or', { test: 'npm ci && npm test' })));
        ok(/provides no program/.test(preflightProblem(1, 'added 1 package\nnpm error could not determine executable to run', { test: 'npx semgrep' })));
    });
    test('the kept output drops npm notices so the cause survives the tail', () => {
        strictEqual(baseTail(`No tests found\n${'npm notice New major version of npm available!\n'.repeat(40)}npm warn deprecated x`), 'No tests found');
    });
});

describe('heldBase', () => {
    const meta = { test: 'npm test', allow: 'a.js' };
    const row = { id: 'b', repo: 'fire', issue: 7, baseSha: 'abc', kitSha: 'k' };
    const prior = { ...row, id: 'a', baseTest: { key: baseKey(meta), exit: 1, broken: 'why', tail: 't' }, metrics: { end: 'brief-broken', finalText: 'why', durationMs: 9 } };
    test('the same commit and command is not run again', () => {
        const held = heldBase([prior], row, { ...meta, maxLines: '99' }, {});
        strictEqual(held.metrics.finalText, 'why');
        strictEqual(held.baseTest.heldFrom, 'a');
        strictEqual(held.baseTest.tail, 't');
    });
    // `{wt}` is filled with a path holding the run id before the key is taken.
    test('another run of the same brief matches although its worktree path differs', () => {
        const at = (wt) => ({ ...meta, test: `docker run -v ${wt}:/app x npm test` });
        const old = { ...prior, baseTest: { ...prior.baseTest, key: baseKey(at('C:/code/fire-imp_1'), 'C:\\code\\fire-imp_1') } };
        strictEqual(heldBase([old], { ...row, worktree: 'C:\\code\\fire-imp_2' }, at('C:/code/fire-imp_2'), {}).baseTest.heldFrom, 'a');
    });
    test('a new commit, command, allow list, issue or kit releases it', () => {
        for (const [r, m] of [[{ ...row, baseSha: 'def' }, meta], [row, { ...meta, test: 'npm run t' }], [row, { ...meta, allow: 'b.js' }], [{ ...row, issue: 8 }, meta], [{ ...row, kitSha: 'z' }, meta]])
            strictEqual(heldBase([prior], r, m, {}), null);
        strictEqual(heldBase([prior], row, meta, { IMPS_BASE_HOLD: '0' }), null);
        strictEqual(heldBase([prior], row, meta, { IMPS_BASE_PREFLIGHT: '0' }), null);
        strictEqual(heldBase([{ ...prior, baseTest: { ...prior.baseTest, timedOut: true } }], row, meta, {}), null);
    });
});

test('failingFiles names only test files the repo or allow: has, and nothing else from the output', () => {
    const out = ' FAIL  src/a.test.ts > does x\nnot ok 2 - /app/imps/b.test.mjs\n FAIL  ../../etc/c.test.js\n FAIL  made/up-secret.test.js\n ✓ src/passed.test.ts\nFAILED tests/test_new.py::t - token=abc';
    deepStrictEqual(failingFiles(out, 'tests/test_new.py', (p) => !p.includes('made') && !p.includes('new')), ['src/a.test.ts', 'imps/b.test.mjs', 'tests/test_new.py']);
});
