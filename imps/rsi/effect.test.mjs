import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewFixes, rearmed, retryBody, summary } from './effect.mjs';
import { proposeRsiIssues } from './rsi-lib.mjs';

const DAY = 86400_000;
const NOW = Date.parse('2026-12-26T00:00:00Z');
const ago = (d) => new Date(NOW - d * DAY).toISOString();
const KEY = 'gate:no commits', URL = 'https://github.com/o/k/issues/1';
/** `n` gated runs `d` days ago, the first `bad` of them failing with "no commits". */
const runs = (d, n, bad) => Array.from({ length: n }, (_, i) => ({ repo: i % 2 ? 'fire' : 'vhs', issue: i, startedAt: ago(d), gate: { reasons: i < bad ? ['no commits'] : [] } }));
const filed = [{ at: ago(20), key: KEY, url: URL }];
const judge = (rows, over = {}) => reviewFixes({ filed, closed: { [URL]: ago(10) }, rows, now: NOW, ...over })[0];
const before = runs(25, 100, 30);

test('reviewFixes: compares the rate before the issue was filed with the rate since it closed', () => {
    const r = judge([...before, ...runs(5, 100, 28)]);
    assert.equal(r.verdict, 'still-failing');
    assert.deepEqual([r.before.rate, r.after.rate], [0.3, 0.28]);
    assert.deepEqual(r.after.repos, { vhs: 14, fire: 14 });
    assert.equal(judge([...before, ...runs(5, 100, 10)]).verdict, 'better');
    assert.equal(judge([...before, ...runs(5, 100, 2)]).verdict, 'quiet');
    // Runs between filing and closing belong to neither side.
    assert.equal(judge([...before, ...runs(15, 100, 100), ...runs(5, 100, 0)]).verdict, 'quiet');
});

test('reviewFixes: no verdict without enough evidence', () => {
    assert.equal(judge([...before, ...runs(5, 39, 39)]).verdict, 'too-early');
    assert.equal(judge([...before, ...runs(1, 100, 90)], { closed: { [URL]: ago(2) } }).verdict, 'too-early');
    assert.equal(judge(before, { closed: { [URL]: null } }).verdict, 'open');
    assert.equal(judge(before, { closed: {} }).verdict, 'unknown');
});

test('reviewFixes: the newest issue is judged, and it stops after three tries', () => {
    const rows = [...before, ...runs(5, 100, 40)];
    const again = { at: ago(4), key: KEY, url: `${URL}2` };
    assert.equal(judge(rows, { filed: [...filed, again], closed: { [URL]: ago(10), [`${URL}2`]: null } }).verdict, 'open');
    assert.equal(judge(rows, { filed: [filed[0], filed[0], filed[0]] }).verdict, 'gave-up');
});

test('runs whose tests already failed on the base are named, not blamed on the imp', () => {
    const after = runs(5, 100, 28).map((r, i) => (i < 20 ? { ...r, baseTest: { exit: 1 } } : { ...r, baseTest: { exit: 0 } }));
    const r = judge([...before, ...after]);
    assert.equal(r.after.baseRed, 20);
    assert.match(retryBody(r), /In 20 of the 28, .*already failed on the base/);
    assert.match(summary([r])[0], /20 already red on the base/);
    assert.doesNotMatch(retryBody(judge([...before, ...runs(5, 100, 28)])), /base commit/);
});

test('a fix that did not work is filed again without a ready brief; any other filed key stays filed', () => {
    const rows = [...before, ...runs(5, 100, 28)];
    const bad = judge(rows);
    const [p, ...rest] = proposeRsiIssues({ rows, filedKeys: [KEY], retries: rearmed([bad]) });
    assert.equal(rest.length, 0);
    assert.equal(p.brief, null);
    assert.equal(p.key, KEY);
    assert.match(p.body, /30\.0% .* 28\.0% .*28 of 100/s);
    assert.match(retryBody(bad), /By repo: vhs 14, fire 14/);
    assert.match(summary([bad])[0], /^still-failing no commits/);
    assert.equal(proposeRsiIssues({ rows, filedKeys: [KEY], retries: rearmed([{ ...bad, verdict: 'better' }]) }).length, 0);
    assert.equal(proposeRsiIssues({ rows, filedKeys: [KEY] }).length, 0);
});

test('reviewFixes: an issue closed as "not planned" is never filed again', () => {
    const rows = [...before, ...runs(5, 100, 28)];
    const r = judge(rows, { dropped: new Set([URL]) });
    assert.equal(r.verdict, 'dropped');
    assert.deepEqual(rearmed([r]), {});
    assert.match(summary([r])[0], /^dropped/);
    assert.deepEqual(proposeRsiIssues({ rows, filedKeys: [KEY], retries: rearmed([r]), minRecurrence: 3 }).map((p) => p.key), []);
});
