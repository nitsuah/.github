import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { busyMs, daily, fmt, histogram, localDay, pageWith, prRow, summarize, textHistogram, weekly } from './throughput-lib.mjs';

const H = 3600_000;
const at = (iso) => new Date(iso).getTime();
const label = (name, createdAt) => ({ createdAt, label: { name } });
const pr = (over = {}) => ({
    number: 5, createdAt: '2026-12-01T04:00:00Z', mergedAt: '2026-12-01T06:00:00Z', repository: { name: 'fire' },
    closingIssuesReferences: { nodes: [{ number: 9, timelineItems: { nodes: [label('bug', '2026-11-30T00:00:00Z'), label('imp:ready', '2026-12-01T01:00:00Z'), label('imp:ready', '2026-12-01T03:00:00Z'), label('imp:ready', '2026-12-01T05:00:00Z')] } }] },
    ...over,
});

test('prRow: queued at the first imp:ready, started at the first run on that issue after it', () => {
    const run = (startedAt, over = {}) => ({ repo: 'fire', issue: 9, startedAt, ...over });
    const ledger = [run('2026-12-01T03:10:00Z'), run('2026-12-01T01:20:00Z'), run('2026-11-01T00:00:00Z'), run('2026-12-01T01:05:00Z', { repo: 'vhs' }), run('2026-12-01T01:05:00Z', { issue: 8 })];
    assert.deepEqual(prRow(pr(), ledger), { repo: 'fire', pr: 5, queued: '2026-12-01T01:00:00Z', started: '2026-12-01T01:20:00Z', opened: '2026-12-01T04:00:00Z', merged: '2026-12-01T06:00:00Z' });
    const bare = prRow(pr({ closingIssuesReferences: { nodes: [] } }), ledger);
    assert.equal(bare.queued, null);
    assert.equal(bare.started, null);
});

test('histogram: bin edges belong to the upper bin, and unknown or negative times are left out', () => {
    const rows = [0.49, 0.5, 1, 2.5, 200].map((h) => ({ a: '2026-12-01T00:00:00Z', b: new Date(at('2026-12-01T00:00:00Z') + h * H).toISOString() }));
    const h = histogram([...rows, { a: null, b: rows[0].b }, { a: rows[4].b, b: rows[0].b }], 'a', 'b');
    assert.equal(h.n, 5);
    assert.equal(h.median, 1 * H);
    assert.deepEqual(h.bins.map((b) => b.count), [1, 1, 1, 1, 0, 0, 0, 0, 1]);
    assert.deepEqual([histogram([], 'a', 'b').median, histogram([], 'a', 'b').n], [null, 0]);
});

test('busyMs: overlapping runs count once, runs are clipped to the window, and an unfinished run is ignored', () => {
    const r = (a, b) => ({ startedAt: `2026-12-01T${a}:00Z`, endedAt: b && `2026-12-01T${b}:00Z` });
    const [from, to] = [at('2026-12-01T01:00:00Z'), at('2026-12-01T10:00:00Z')];
    assert.equal(busyMs([r('00:00', '02:00'), r('01:30', '03:00'), r('02:00', '02:30'), r('05:00', null), r('09:00', '12:00')], from, to), 3 * H);
    assert.equal(busyMs([], from, to), 0);
});

test('daily: every day from the first merge is there, empty ones too, and the counts add up', () => {
    const now = new Date(2026, 11, 4, 12).getTime();
    const merged = (d, h) => ({ merged: new Date(2026, 11, d, h).toISOString() });
    const rows = [merged(1, 23), merged(2, 0), merged(2, 5), merged(4, 1)];
    const ledger = [{ startedAt: new Date(2026, 11, 3, 23).toISOString(), endedAt: new Date(2026, 11, 4, 1).toISOString() }];
    const d = daily(rows, ledger, now);
    assert.deepEqual(d.map((x) => [x.day, x.merged, x.runs, x.busyHours, x.partial]), [['2026-12-01', 1, 0, 0, false], ['2026-12-02', 2, 0, 0, false], ['2026-12-03', 0, 1, 1, false], ['2026-12-04', 1, 0, 1, true]]);
    assert.deepEqual(daily([], ledger, now), []);
    const open = (h) => [{ startedAt: new Date(2026, 11, 4, h, 30).toISOString(), endedAt: null }];
    assert.equal(daily(rows, open(11), now).at(-1).busyHours, 0.5, 'still running');
    assert.equal(daily(rows, open(6), now).at(-1).busyHours, 0, 'cut off hours ago');
});

test('weekly: full weeks back from now, each merge in exactly one', () => {
    const now = at('2026-12-15T00:00:00Z');
    const rows = ['2026-11-28T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-08T00:00:00Z', '2026-12-14T00:00:00Z', '2026-12-15T00:00:00Z'].map((m) => ({ queued: new Date(at(m) - 2 * H).toISOString(), merged: m }));
    const w = weekly(rows, now);
    assert.deepEqual(w.map((x) => x.merged), [2, 1, 2]);
    assert.equal(w[2].median, 2 * H);
    assert.equal(w[2].to, localDay(now));
    assert.deepEqual(w.map((x) => x.partial), [true, false, false]);
});

test('pageWith puts the numbers in the real template once, and cannot be broken out of', () => {
    const template = readFileSync(new URL('./throughput.html', import.meta.url), 'utf8');
    const html = pageWith(template, { x: '</script><b>$&' });
    assert.ok(html.startsWith('<!doctype html>'));
    assert.ok(html.includes('const S = {"x":"\\u003c/script>\\u003cb>$&"};'));
    assert.equal(html.split('</script>').length, 2);
    assert.throws(() => pageWith('no slot', {}), /exactly one/);
});

test('the dispatcher rebuilds the numbers once a day, and never in a dry run', () => {
    const d = readFileSync(new URL('./dispatch.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const at = d.indexOf("await node(['throughput'], 'throughput.mjs')");
    assert.ok(at > d.indexOf('if (overflow) process.exit(0);'), 'main cycle only');
    assert.match(d, /if \(!dry && process\.env\.IMPS_METRICS !== '0'\) \{/);
});

test('summarize covers all three ranges; text output names the count and the median', () => {
    const now = at('2026-12-03T00:00:00Z');
    const s = summarize([prRow(pr()), prRow(pr({ createdAt: '2026-10-20T00:00:00Z', mergedAt: '2026-10-21T00:00:00Z' }))], [], now);
    assert.deepEqual([s.merged, s.ranges.all.review.n, s.ranges['30d'].review.n, s.ranges['7d'].cycle.n], [2, 2, 1, 1]);
    const text = textHistogram('Cycle time', s.ranges['7d'].cycle);
    assert.match(text, /^Cycle time: 1 PRs, median 5\.0h, 90% within 5\.0h/);
    assert.match(text, / 4-8h #{40} 1/);
    assert.deepEqual([fmt(null), fmt(90_000), fmt(90 * 60_000), fmt(72 * H)], ['-', '2m', '1.5h', '3.0d']);
});
