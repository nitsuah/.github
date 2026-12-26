import { test, describe } from 'node:test';
import { strictEqual, deepStrictEqual, ok } from 'node:assert';
import { awaitsNewTest, baseRedProblem, failingTests, preflightProblem, MAIN_RED } from './base-red.mjs';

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
