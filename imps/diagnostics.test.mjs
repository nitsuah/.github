// node --test imps/*.test.mjs   (no deps)
// Tests for diagnostics.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tailOutput, outputSection, redactSecrets, lastLines, extractFailureDiagnostic, formatFailureDiagnostic, failureDiagnosticSummary, sanitizeDiagnostic } from './lib.mjs';

test('tailOutput keeps the end of the output, strips ANSI and cuts at a line boundary', () => {
    const noisy = '\u001b[31mFAIL\u001b[0m a\r\n' + Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
    const t = tailOutput(noisy, 100);
    assert.ok(t.length <= 100);
    assert.match(t, /line 199$/);
    assert.doesNotMatch(t, /\u001b|\r/);
    assert.match(t, /^line \d+/, 'starts on a whole line');
    assert.equal(tailOutput('  short  '), 'short');
    assert.equal(tailOutput(undefined), '');
});

test('outputSection fences a failing step output and is empty otherwise', () => {
    const s = outputSection('Test', 1, 'FAIL x\n``` nested');
    assert.match(s, /^\n\nTest output \(tail\):\n```\nFAIL x\n''' nested\n```$/);
    assert.equal(outputSection('Test', 0, 'FAIL x'), '');
    assert.equal(outputSection('Test', 1, ''), '');
    assert.equal(outputSection('Lint', 1, undefined), '');
});

test('redactSecrets blanks tokens, keys and credential assignments but leaves ordinary output', () => {
    const out = redactSecrets([
        'token ghp_abcdefghijklmnopqrstuv1234 used',
        'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123',
        'ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwx',
        'password: "hunter2hunter2"',
        'NINEROUTER_KEY=abc123',
        'AKIAABCDEFGHIJKLMNOP', // nosemgrep: generic.secrets.security.detected-aws-access-key-id-value.detected-aws-access-key-id-value -- made-up AWS key id used to test redaction gitleaks:allow
        'FAIL src/a.test.ts > renders 3 rows',
    ].join('\n'));
    assert.doesNotMatch(out, /ghp_abc|abcdefghijklmnopqrstuvwxyz0123|sk-ant|hunter2|abc123|AKIAABC/);
    assert.match(out, /FAIL src\/a\.test\.ts > renders 3 rows/);
    assert.match(tailOutput('x token=supersecretvalue'), /token=\[redacted\]/);
});

test('lastLines keeps the tail and says how much was cut', () => {
    assert.equal(lastLines('a\nb\nc', 5), 'a\nb\nc', 'shorter than n is unchanged');
    assert.equal(lastLines('a\nb\nc', 3), 'a\nb\nc', 'exactly n is unchanged');
    assert.equal(lastLines('1\n2\n3\n4\n5', 2), '... 3 earlier lines omitted\n4\n5');
    assert.equal(lastLines('x\r\ny\r\nz\r\n', 2), '... 1 earlier lines omitted\ny\nz', 'CRLF and a trailing newline');
    assert.equal(lastLines('', 3), '');
    const def = lastLines(Array.from({ length: 200 }, (_, k) => 'l' + k).join('\n')).split('\n');
    assert.equal(def[0], '... 140 earlier lines omitted', 'default marker');
    assert.deepEqual(def.slice(1), Array.from({ length: 60 }, (_, k) => 'l' + (140 + k)), 'default keeps exactly the final 60 lines');
});

test('extractFailureDiagnostic strips ANSI and does not guess assertion causes', () => {
    const timeout = extractFailureDiagnostic('\u001b[31mnot ok 1 - request timed out\u001b[0m\r\n  error: TimeoutError', 'run-timeout');
    assert.deepEqual(timeout, { kind: 'test', runId: 'run-timeout', test: 'request timed out', error: 'test failure' });

    const assertion = extractFailureDiagnostic('not ok 2 - rejects invalid input\n  error: AssertionError: expected false to be true', 'run-assert');
    assert.equal(assertion.error, 'assertion failure');

    const lint = extractFailureDiagnostic('\u001b[31m  4:2  error  unused  no-unused-vars\u001b[0m', 'run-lint');
    assert.equal(lint.kind, 'lint');
    assert.equal(lint.rule, 'no-unused-vars');

    assert.equal(lint.message, undefined, 'raw ESLint message text is not retained in the public diagnostic');
    const longToken = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlMTIzNDU2Nzg5MA'; // nosemgrep: generic.secrets.security.detected-jwt-token.detected-jwt-token -- made-up JWT (truncated signature) used to test redaction gitleaks:allow
    const long = extractFailureDiagnostic('not ok 3 - ' + 'x'.repeat(110) + longToken, 'run-long');
    assert.doesNotMatch(long.test, /eyJ|alice/, 'redaction occurs before the test-name cap');

    const unknown = extractFailureDiagnostic('exit code 1', 'run-unknown');
    assert.equal(unknown.kind, 'unknown');
    assert.equal(unknown.note, 'diagnostic summary unavailable');
    assert.equal(formatFailureDiagnostic(unknown), 'diagnostic summary unavailable');
});

test('extractFailureDiagnostic reads indented Vitest FAIL lines and Playwright failures', () => {
    // motor-pool#150 (imp_2611200844_150): Vitest indents FAIL with one space.
    const vitest = extractFailureDiagnostic(
        ' ❯ test/a.test.mjs (6 tests | 2 failed) 10ms\n\n FAIL  test/a.test.mjs > compose contract > networks are isolated\nAssertionError: must have environment',
        'run-vitest',
    );
    assert.deepEqual(vitest, { kind: 'test', runId: 'run-vitest', test: 'networks are isolated', error: 'assertion failure' });

    // fire#482 (imp_2611200843_482): Playwright list reporter, first failure header and summary.
    const pwOutput = [
        '  1) [chromium] › tests/e2e-ui/dashboard-layout.spec.js:623:5 › Summary bar › shows only the bar ───────',
        '',
        '    Error: expect(locator).toBeVisible() failed',
        '',
        '  2 failed',
        '    [chromium] › tests/e2e-ui/dashboard-layout.spec.js:623:5 › Summary bar › shows only the bar',
        '  5 passed (42.8s)',
    ].join('\n');
    assert.deepEqual(extractFailureDiagnostic(pwOutput, 'run-pw'), {
        kind: 'test', runId: 'run-pw', test: 'Summary bar › shows only the bar', error: 'assertion failure',
    });
    const summaryOnly = extractFailureDiagnostic('  1 failed\n    [webkit] › e2e/x.spec.ts:9:3 › loads', 'run-pw2');
    assert.deepEqual(summaryOnly, { kind: 'test', runId: 'run-pw2', test: 'loads', error: 'test failure' });

    // Unnamed project: Playwright omits the "[project] ›" prefix.
    const unnamed = extractFailureDiagnostic('  1) e2e/x.spec.ts:9:3 › loads ───\n\n    Error: expect(page).toHaveTitle() failed\n\n  1 failed\n    e2e/x.spec.ts:9:3 › loads', 'run-pw4');
    assert.deepEqual(unnamed, { kind: 'test', runId: 'run-pw4', test: 'loads', error: 'assertion failure' });

    // Mixed failures: a timeout picked first is not labelled by the second test's expect().
    const mixed = extractFailureDiagnostic([
        '  1) [chromium] › e2e/a.spec.ts:3:1 › times out ───',
        '    Test timeout of 30000ms exceeded.',
        '  2) [chromium] › e2e/b.spec.ts:5:1 › asserts ───',
        '    Error: expect(received).toBe(expected)',
        '  2 failed',
    ].join('\n'), 'run-pw5');
    assert.deepEqual(mixed, { kind: 'test', runId: 'run-pw5', test: 'times out', error: 'test failure' });

    // Passed Playwright lines are not failures.
    const passed = extractFailureDiagnostic('  ✓  1 [chromium] › e2e/x.spec.ts:9:3 › loads (1.2s)\n  1 passed', 'run-pw3');
    assert.equal(passed.kind, 'unknown');
});

test('formatFailureDiagnostic keeps raw HTML and mentions inert', () => {
    const output = formatFailureDiagnostic({
        kind: 'test',
        test: '<img src="https://example.invalid/x" onerror="alert(1)"> @nitsuah',
        error: 'test failure',
    });
    assert.doesNotMatch(output, /<img/i);
    assert.doesNotMatch(output, /@nitsuah/);
    assert.match(output, /&lt;img/i);
    assert.match(output, /&#64;nitsuah/);
});

test('failureDiagnosticSummary includes only recognized diagnostics from failed steps', () => {
    const unknown = failureDiagnosticSummary({
        testExit: 1,
        testEnd: { diagnostic: { kind: 'unknown', exitCode: 1, note: 'non-zero exit' } },
        lintExit: 0,
        lintEnd: { diagnostic: { kind: 'lint', rule: 'no-unused-vars' } },
    });
    assert.match(unknown, /Diagnostic summary unavailable/);
    assert.doesNotMatch(unknown, /no-unused-vars|exit 1/);

    const testOnly = failureDiagnosticSummary({
        testExit: 1,
        testEnd: { diagnostic: { kind: 'test', test: 'fails safely', error: 'test failure' } },
        lintExit: 0,
        lintEnd: { diagnostic: { kind: 'lint', rule: 'no-unused-vars' } },
    });
    assert.match(testOnly, /test:/);
    assert.doesNotMatch(testOnly, /lint:|no-unused-vars/);

    const lintOnly = failureDiagnosticSummary({
        testExit: 0,
        testEnd: { diagnostic: { kind: 'test', test: 'passing test', error: 'test failure' } },
        lintExit: 1,
        lintEnd: { diagnostic: { kind: 'lint', rule: 'no-unused-vars', severity: 'error' } },
    });
    assert.match(lintOnly, /lint:.*no-unused-vars/);
    assert.doesNotMatch(lintOnly, /test:/);
});

test('sanitizeDiagnostic redacts JWTs and normalizes private absolute paths', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlMTIzNDU2Nzg5MA'; // nosemgrep: generic.secrets.security.detected-jwt-token.detected-jwt-token -- made-up JWT (truncated signature) used to test redaction gitleaks:allow
    const unix = sanitizeDiagnostic({
        test: 'not ok 1 - ' + jwt,
        file: '/home/alice/code/repo/src/foo.js',
        message: 'failed at /tmp/private/bar.test.js',
    }, '/home/alice/code/repo');
    assert.equal(unix.file, 'src/foo.js');
    assert.match(unix.message, /<path>/);
    assert.doesNotMatch(JSON.stringify(unix), /alice|eyJ/);

    const outside = sanitizeDiagnostic({ file: '/home/alice/private/file.js' }, '/home/alice/code/repo');
    assert.equal(outside.file, '<path>');
    assert.doesNotMatch(outside.file, /alice|private|file\.js/);

    const relative = sanitizeDiagnostic({ file: 'src/foo.test.ts' }, '/home/alice/code/repo');
    assert.equal(relative.file, 'src/foo.test.ts', 'repository-relative paths must not be treated as absolute');

    const windows = sanitizeDiagnostic({
        file: 'C:\\Users\\alice\\code\\repo\\src\\foo.js',
    }, 'C:\\Users\\alice\\code\\repo');
    assert.equal(windows.file, 'src/foo.js');
});

test('failureDiagnosticSummary includes recognized diagnostics for abnormal command termination only', () => {
    const abnormal = failureDiagnosticSummary({
        testExit: null,
        testEnd: { signal: 'SIGTERM', diagnostic: { kind: 'test', test: 'killed test', error: 'test failure' } },
        lintExit: 0,
        lintEnd: { diagnostic: { kind: 'lint', rule: 'no-unused-vars' } },
    });
    assert.match(abnormal, /test:.*killed test/);
    assert.doesNotMatch(abnormal, /lint:|no-unused-vars/);

    const unrun = failureDiagnosticSummary({
        testExit: null,
        testEnd: { diagnostic: { kind: 'test', test: 'stale output', error: 'test failure' } },
    });
    assert.match(unrun, /Diagnostic summary unavailable/);
    assert.doesNotMatch(unrun, /stale output/);
});

test('failureDiagnosticSummary reads the exit from testEnd when the ledger row has no testExit (fire#398)', () => {
    // Real ledger shape before testExit was recorded: lintExit at top level, test exit only on testEnd.
    const ledgerRow = failureDiagnosticSummary({
        pass: false,
        reasons: ['tests exit 1'],
        lintExit: 0,
        testEnd: { exitCode: 1, diagnostic: { kind: 'test', test: 'Quick Start Hub › hidden before consent', error: 'assertion failure' } },
    });
    assert.match(ledgerRow, /test:.*Quick Start Hub/);
    assert.doesNotMatch(ledgerRow, /unavailable/);

    const passed = failureDiagnosticSummary({
        lintExit: 1,
        lintEnd: { exitCode: 1, diagnostic: { kind: 'lint', rule: 'no-undef' } },
        testEnd: { exitCode: 0, diagnostic: { kind: 'test', test: 'stale', error: 'test failure' } },
    });
    assert.match(passed, /lint:.*no-undef/);
    assert.doesNotMatch(passed, /stale/);
});

test('failure diagnostics redact a token that ANSI codes split, in new and stored rows', () => {
    const tok = 'ghp_' + 'A'.repeat(20) + 'B'.repeat(16);
    const split = tok.slice(0, 12) + '\u001b[31m' + tok.slice(12);
    const fresh = extractFailureDiagnostic('not ok 1 - leaks ' + split + '\n', 'run-ansi');
    assert.equal(fresh.kind, 'test');
    assert.doesNotMatch(fresh.test, /ghp_A/);
    assert.match(fresh.test, /\[redacted\]/);

    const stored = failureDiagnosticSummary({ testEnd: { exitCode: 1, diagnostic: { kind: 'test', test: 'leaks ' + tok, error: 'test failure' } } });
    assert.doesNotMatch(stored, /ghp_A/);
});

test('exitHint names the command-not-found / docker-failure classes and nothing for an ordinary failure', async () => {
    const { exitHint } = await import('./lib.mjs');
    assert.match(exitHint(127), /command not found/);
    assert.match(exitHint(125), /docker itself/);
    assert.match(exitHint(null), /signal or timeout/);
    assert.match(exitHint(null, Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' })), /could not start.*ENOENT/);
    assert.equal(exitHint(1), null);
});

test('extractFailureDiagnostic classifies No test files found as brief error', () => {
    const out = 'No test files found, exiting with code 1';
    const d = extractFailureDiagnostic(out, 'run-ntf');
    assert.equal(d.kind, 'brief');
    assert.match(d.error, /test path not collected/);
});

test('No test files found needs the vitest phrase and stays on the test step (#640)', () => {
    assert.equal(extractFailureDiagnostic(' RUN  v2.1.0 /app\n\nNo test files found, exiting with code 1\n', 'r').kind, 'brief');
    assert.notEqual(extractFailureDiagnostic('No test files found in fixtures, skipping\n', 'r').kind, 'brief');
    const brief = { kind: 'brief', error: 'test path not collected' };
    const s = failureDiagnosticSummary({ lintExit: 127, lintEnd: { exitCode: 127, diagnostic: brief } });
    assert.match(s, /lint: /);
    assert.doesNotMatch(s, /unavailable/);
});
