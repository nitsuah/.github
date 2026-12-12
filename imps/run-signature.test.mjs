// node --test imps/run-signature.test.mjs   (no deps)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSignature, signatureCounts } from './run-signature.mjs';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600_000).toISOString();
const row = (extra = {}) => ({ id: 'r', repo: 'a', startedAt: hoursAgo(2), endedAt: hoursAgo(1), ...extra });

test('each signature matches from a minimal row', () => {
    assert.deepEqual(runSignature(row({ baseTest: { tail: 'Error: No test files found' } })), { sig: 'no-tests', why: 'test selected no tests' });
    assert.equal(runSignature(row({ gate: { testTail: 'collected 0 items' } })).sig, 'no-tests');
    assert.deepEqual(runSignature(row({ metrics: { errorKinds: { 'hook-fail': 2 } } })), { sig: 'hook-fail', why: '2 hook failures' });
    assert.deepEqual(runSignature(row({ metrics: { end: 'killed-max-turns', denials: 6 } })), { sig: 'denial-loop', why: '6 denied commands, then killed-max-turns' });
    assert.deepEqual(runSignature(row({ metrics: { end: 'killed-timeout', turnMs: { max: 300_000 } } })), { sig: 'background-wait', why: 'one turn waited 5 min' });
    assert.deepEqual(runSignature(row({ metrics: { modelSwitches: 10 }, gate: { pass: false } })), { sig: 'model-churn', why: '10 model switches' });
});

test('model churn is ignored when the gate passed', () => {
    assert.equal(runSignature(row({ metrics: { modelSwitches: 12 }, gate: { pass: true } })), null);
});

test('the first match wins', () => {
    const both = row({ baseTest: { tail: 'no tests ran' }, metrics: { end: 'killed-timeout', denials: 9 } });
    assert.equal(runSignature(both).sig, 'no-tests');
});

test('a mild killed-timeout row matches nothing', () => {
    assert.equal(runSignature(row({ metrics: { end: 'killed-timeout', denials: 2, turnMs: { max: 30_000 } } })), null);
});

test('a row without endedAt is not classified', () => {
    assert.equal(runSignature({ ...row({ metrics: { end: 'killed-timeout', denials: 9 } }), endedAt: undefined }), null);
});

test('signatureCounts groups by signature, sorts repos, and drops old rows', () => {
    const d = { metrics: { end: 'killed-timeout', denials: 8 } };
    const rows = [row({ repo: 'b', ...d }), row({ repo: 'a', ...d }), row({ repo: 'c', startedAt: hoursAgo(30), endedAt: hoursAgo(29), ...d })];
    assert.deepEqual(signatureCounts(rows, { now: NOW }), { 'denial-loop': { n: 2, repos: ['a', 'b'] } });
});
