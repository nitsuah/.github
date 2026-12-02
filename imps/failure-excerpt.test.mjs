import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ciLogExcerpt, failureExcerpt, failureTail, gateTail, impOutput } from './failure-excerpt.mjs';

const ok = (n) => `# Subtest: passes ${n}\nok ${n} - passes ${n}\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...`;
const TAP = [ok(1), '# Subtest: rounds to 5000\nnot ok 2 - rounds to 5000\n  ---\n  error: |-\n    Expected values to be strictly equal:\n    \n    45000 !== 50000\n  ...',
    ...Array.from({ length: 20 }, (_, i) => ok(i + 3)), '1..22\n# pass 21\n# fail 1'].join('\n');

test('a failure early in a long run is shown, not only the passes after it (ats-fill#336)', () => {
    assert.ok(!TAP.split('\n').slice(-60).join('\n').includes('45000'), 'the old 60-line tail missed it');
    const out = impOutput(TAP, 1);
    assert.match(out, /not ok 2 - rounds to 5000/);
    assert.match(out, /45000 !== 50000/);
    assert.match(out, /# fail 1$/);
    assert.ok(!failureExcerpt(TAP).includes('ok 3 - passes'));
});

test('the failure shapes of the tools the briefs use are recognised', () => {
    for (const line of [
        "# Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'vitest' imported from /app/tests/job-text.test.mjs",
        'E   TypeError: f() missing 1 required positional argument',
        'FAILED tests/test_x.py::test_y - TypeError: nope',
        ' FAIL  tests/a.test.ts > suite > case',
        'FAIL tests/server.test.js',
        "    SyntaxError: /w/src/a.js: Unexpected reserved word 'await'. (26:21)",
        'a.test.ts(7,1): error TS2593: Cannot find name',
        "  1:32  error  'vi' is defined but never used  no-unused-vars",
        'I001 [*] Import block is un-sorted or un-formatted',
        'atlassian/x.py:3:1: F401 imported but unused',
        'gcp/copy_folder.py:20:0: W0611: Unused MIME_ALIASES imported from gcp.mime_filters (unused-import)',
        '##[error]Process completed with exit code 1.',
        '  ● Test suite failed to run',
    ]) assert.ok(failureExcerpt(`fine\n\u001b[31m${line}\u001b[0m\nmore`).includes(line.trim()), line);
    for (const line of ['tests/t.py::TestErr::test_handle_copy_error PASSED', 'ok 3 - errors are reported', 'npm notice', '✓ shows the Error: text'])
        assert.equal(failureExcerpt(line), '', line);
});

test('errors a passing test logs do not push out a later failure', () => {
    const noise = Array.from({ length: 200 }, (_, i) => `# Error: expected ${i}`).join('\n');
    const out = failureExcerpt(`${noise}\nok 1 - logs errors\nnot ok 2 - the real one\n  boom`);
    assert.match(out, /not ok 2 - the real one\n {2}boom/);
    assert.ok(out.split('\n').length < 30);
});

test('a pass is short, unknown output falls back to the tail, and everything is bounded', () => {
    const long = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
    assert.equal(impOutput(long, 0).split('\n').length, 16);
    assert.equal(impOutput(long, 1).split('\n').length, 61);
    const many = Array.from({ length: 500 }, (_, i) => `not ok ${i} - ${'x'.repeat(200)}`).join('\n');
    assert.ok(failureExcerpt(many).length <= 6000);
    assert.match(failureExcerpt(many), /^not ok 0 /, 'the first failures are kept');
    assert.ok(failureTail(many, 500).length <= 500);
    assert.match(failureTail('plain words', 500), /plain words/);
    assert.doesNotMatch(failureTail('not ok 1 - x\n API_KEY=abcdef123456', 500), /abcdef123456/);
});

test('gateTail keeps the failure from each stream, and a plain tail on a pass', () => {
    assert.equal(gateTail({ status: 1, stdout: TAP, stderr: 'npm notice' }).split('\n').at(-1), 'npm notice');
    assert.match(gateTail({ status: 1, stdout: TAP, stderr: 'npm notice' }), /45000 !== 50000/);
    assert.match(gateTail({ status: 0, stdout: TAP, stderr: null }), /# fail 1$/);
});

test('a CI log loses its job/step/time prefix and its clean-up tail', () => {
    const pre = 'test\tRun tests\t2026-12-02T21:00:00.0000000Z ';
    const log = [`${pre}not ok 1 - breaks`, `${pre}  boom`, ...Array.from({ length: 80 }, () => `${pre}Cleaning up orphan processes`)].join('\n');
    assert.match(ciLogExcerpt(log), /^not ok 1 - breaks\n {2}boom/);
});
