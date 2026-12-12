import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSignature, signatureCounts, KILLED, SIG_FIX } from './run-signature.mjs';

// no-tests: baseTest.tail
test('no-tests from baseTest.tail', () => {
    const row = {
        endedAt: '2026-01-01T00:00:00Z',
        baseTest: { tail: 'No test files found' },
        metrics: {}
    };
    const res = runSignature(row);
    assert.deepEqual(res, { sig: 'no-tests', why: 'test selected no tests' });
});

// no-tests: gate.testTail
test('no-tests from gate.testTail', () => {
    const row = {
        endedAt: '2026-01-01T00:00:00Z',
        gate: { testTail: 'collected 0 items' },
        metrics: {}
    };
    const res = runSignature(row);
    assert.deepEqual(res, { sig: 'no-tests', why: 'test selected no tests' });
});

// hook-fail
test('hook-fail with 2 hook failures', () => {
    const row = {
        endedAt: '2026-01-01T00:00:00Z',
        metrics: { errorKinds: { 'hook-fail': 2 } }
    };
    const res = runSignature(row);
    assert.deepEqual(res, { sig: 'hook-fail', why: '2 hook failures' });
});

// denial-loop
test('denial-loop with killed-timeout and 6 denials', () => {
    const row = {
        endedAt: '2026-01-01T00:00:00Z',
        metrics: { end: 'killed-timeout', denials: 6 }
    };
    const res = runSignature(row);
    assert.deepEqual(res, { sig: 'denial-loop', why: '6 denied commands, then killed-timeout' });
});

// background-wait
test('background-wait with killed-timeout and long turnMs.max', () => {
    const row = {
        endedAt: '2026-01-01T00:00:00Z',
        metrics: { end: 'killed-timeout', turnMs: { max: 240_000 } }
    };
    const res = runSignature(row);
    assert.deepEqual(res, { sig: 'background-wait', why: 'one turn waited 4 min' });
});

// model-churn
test('model-churn with 10 modelSwitches and gate.pass not true', () => {
    const row = {
        endedAt: '2026-01-01T00:00:00Z',
        gate: { pass: false },
        metrics: { modelSwitches: 10 }
    };
    const res = runSignature(row);
    assert.deepEqual(res, { sig: 'model-churn', why: '10 model switches' });
});

// order: no-tests wins over denial-loop
test('order: no-tests wins over denial-loop', () => {
    const row = {
        endedAt: '2026-01-01T00:00:00Z',
        baseTest: { tail: 'no tests ran' },
        metrics: { end: 'killed-timeout', denials: 10 }
    };
    const res = runSignature(row);
    assert.deepEqual(res, { sig: 'no-tests', why: 'test selected no tests' });
});

// killed-timeout with 2 denials and turnMs.max 30000 returns null
test('killed-timeout with 2 denials and turnMs.max 30000 returns null', () => {
    const row = {
        endedAt: '2026-01-01T00:00:00Z',
        metrics: { end: 'killed-timeout', denials: 2, turnMs: { max: 30000 } }
    };
    const res = runSignature(row);
    assert.equal(res, null);
});

// row without endedAt returns null
test('row without endedAt returns null', () => {
    const row = {
        metrics: { end: 'killed-timeout', denials: 10 }
    };
    const res = runSignature(row);
    assert.equal(res, null);
});

// signatureCounts
test('signatureCounts filters by window and returns sorted repos', () => {
    const now = Date.parse('2026-12-12T12:00:00Z');
    const rows = [
        { endedAt: '2026-12-12T10:00:00Z', startedAt: '2026-12-12T09:00:00Z', repo: 'b', metrics: { end: 'killed-timeout', denials: 6 } },
        { endedAt: '2026-12-12T11:00:00Z', startedAt: '2026-12-12T10:00:00Z', repo: 'a', metrics: { end: 'killed-timeout', denials: 6 } },
        { endedAt: '2026-12-11T10:00:00Z', startedAt: '2026-12-11T09:00:00Z', repo: 'c', metrics: { end: 'killed-timeout', denials: 6 } }, // 30 hours old
    ];
    const res = signatureCounts(rows, { now, windowMs: 24 * 3600_000 });
    assert.deepEqual(res, {
        'denial-loop': { n: 2, repos: ['a', 'b'] }
    });
});

test('KILLED and SIG_FIX exports exist', () => {
    assert.ok(KILLED.has('killed-timeout'));
    assert.ok(KILLED.has('killed-max-turns'));
    assert.ok(KILLED.has('no-edit-timeout'));
    assert.ok(KILLED.has('length'));
    assert.equal(SIG_FIX['no-tests'], 'the brief test command selects no tests: fix its path filter');
    assert.equal(SIG_FIX['hook-fail'], 'the repo commit hook fails inside imp worktrees: fix the hook or its worktree setup');
    assert.equal(SIG_FIX['denial-loop'], 'the imp kept retrying denied commands: check bash-guard and the brief test command');
    assert.equal(SIG_FIX['background-wait'], 'the test run went to the background and the imp waited: speed up the test or cache its install');
    assert.equal(SIG_FIX['model-churn'], 'the router switched models mid-run: treat as infra and retry');
});
