// node --test imps/run-signature.test.mjs   (no deps)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSignature, signatureCounts, repoSigCooling, sigHealth, SIG_FIX } from './run-signature.mjs';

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

test('repoSigCooling: three hook-fail runs in a repo return the repo-level signature', () => {
    const hook = { repo: 'k', metrics: { errorKinds: { 'hook-fail': 2 } } };
    const rows = [1, 2, 3].map((h) => row({ ...hook, startedAt: hoursAgo(h), endedAt: hoursAgo(h - 0.5) }));
    const c = repoSigCooling(rows, 'k', { now: NOW });
    assert.equal(c.sig, 'hook-fail');
    assert.equal(c.n, 3);
    assert.equal(c.fix, SIG_FIX['hook-fail']);
    assert.equal(repoSigCooling(rows, 'other', { now: NOW }), null);
});

test('repoSigCooling: a passed gate, a PR, a non-repo signature, too few or old runs give null', () => {
    const mk = (h, extra = {}) => row({ repo: 'k', startedAt: hoursAgo(h), endedAt: hoursAgo(h - 0.5), metrics: { errorKinds: { 'hook-fail': 2 } }, ...extra });
    const three = [mk(1), mk(2), mk(3)];
    assert.equal(repoSigCooling([mk(1, { gate: { pass: true } }), mk(2), mk(3)], 'k', { now: NOW }), null);
    assert.equal(repoSigCooling([mk(1, { pr: 5 }), mk(2), mk(3)], 'k', { now: NOW }), null);
    const noTests = [1, 2, 3].map((h) => mk(h, { metrics: {}, baseTest: { tail: 'no tests ran' } }));
    assert.equal(repoSigCooling(noTests, 'k', { now: NOW }), null);
    assert.equal(repoSigCooling(three.slice(0, 2), 'k', { now: NOW }), null);
    assert.equal(repoSigCooling([mk(8), mk(9), mk(10)], 'k', { now: NOW }), null);
});

test('sigHealth: ok with no repeated signature', () => {
    assert.deepEqual(sigHealth({}), { ok: true, detail: 'no repeated failure signature in 24h' });
    assert.equal(sigHealth({ 'no-tests': { n: 2, repos: ['a'] } }).ok, true);
});

test('sigHealth: fails on a signature at the threshold and names its fix, not the ones below it', () => {
    const h = sigHealth({ 'denial-loop': { n: 3, repos: ['a'] }, 'no-tests': { n: 1, repos: ['b'] } });
    assert.equal(h.ok, false);
    assert.ok(h.detail.startsWith('denial-loop ×3 (a): '));
    assert.ok(h.detail.includes(SIG_FIX['denial-loop']));
    assert.ok(!h.detail.includes('no-tests'));
});

test('sigHealth: the most frequent signature is listed first and repos are capped at three', () => {
    const h = sigHealth({ 'no-tests': { n: 3, repos: ['a'] }, 'hook-fail': { n: 4, repos: ['a', 'b', 'c', 'd'] } });
    assert.ok(h.detail.startsWith('hook-fail ×4 (a, b, c): '));
    assert.ok(h.detail.indexOf('no-tests ×3') > h.detail.indexOf('hook-fail ×4'));
});
