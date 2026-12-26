// node --test imps/statusline-prs.test.mjs   (no deps)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, refresh, refreshIfStale } from './statusline-prs.mjs';
import { readPrCache } from './statusline-pipe.mjs';

delete process.env.IMPS_STATUSLINE_REFRESH;
const home = () => mkdtempSync(join(tmpdir(), 'sl-prs-'));
const T = '2026-12-16T12:00:00Z';
const run = (c) => ({ status: 'COMPLETED', conclusion: 'SUCCESS', ...c });
const pr = (o) => ({ number: 7, repo: 'fire', updatedAt: T, statusCheckRollup: [run()], reviewDecision: '', ...o });

test('classify: no checks is gate, pending is ci since its start, green is merge, review states', () => {
    assert.deepEqual(classify(pr({ statusCheckRollup: [] })), { ref: 'fire#7', since: Date.parse(T), stage: 'gate' });
    const ci = classify(pr({ statusCheckRollup: [run(), { status: 'IN_PROGRESS', startedAt: '2026-12-16T11:30:00Z' }] }));
    assert.deepEqual([ci.stage, ci.since], ['ci', Date.parse('2026-12-16T11:30:00Z')]);
    assert.equal(classify(pr({})).stage, 'merge');
    assert.equal(classify(pr({ reviewDecision: 'REVIEW_REQUIRED' })).stage, 'review');
    assert.equal(classify(pr({ isDraft: true })).stage, 'review');
    const bad = classify(pr({ statusCheckRollup: [run({ conclusion: 'FAILURE' })] }));
    assert.deepEqual([bad.stage, bad.need], ['ci', 'fix']);
    assert.equal(classify(pr({ reviewDecision: 'CHANGES_REQUESTED' })).need, 'fix');
    assert.equal(classify(pr({})).need, undefined);
    for (const name of ['imp:needs-human', 'felguard:needs-austin']) assert.equal(classify(pr({ labels: [{ name }], reviewDecision: 'CHANGES_REQUESTED' })).need, 'owner');
    assert.equal(classify(pr({ statusCheckRollup: [{ state: 'PENDING' }] })).stage, 'ci');
});

test('refresh: unions the imp and swarm searches, views each PR once, writes a cache the status line reads', () => {
    const h = home();
    const calls = [];
    const repo = (n) => ({ name: n, nameWithOwner: `nitsuah/${n}` });
    const fake = (args) => {
        calls.push(args.join(' '));
        if (args[0] === 'search') return args.includes('imp') ? [{ repository: repo('fire'), number: 7 }, { repository: repo('vigil'), number: 3 }] : [{ repository: repo('fire'), number: 7 }];
        return pr({ number: Number(args[2]), statusCheckRollup: [] });
    };
    assert.equal(refresh(h, { run: fake, now: 5 }), 2);
    assert.equal(calls.filter((c) => c.startsWith('pr view')).length, 2);
    assert.ok(calls[0].includes('--owner nitsuah --owner Nitsuah-Labs'));
    const c = readPrCache(h);
    assert.deepEqual([c.at, c.prs.map((p) => p.ref)], [5, ['fire#7', 'vigil#3']]);
    assert.ok(!existsSync(join(h, 'statusline-prs.json.tmp')));
});

test('refreshIfStale: starts once when the cache is old or missing, never while fresh or locked, and a failed refresh keeps the old cache', () => {
    const h = home();
    let started = 0;
    const start = () => started++;
    assert.equal(refreshIfStale(h, { start }), true);
    assert.equal(refreshIfStale(h, { start }), false, 'lock held');
    assert.equal(started, 1);
    writeFileSync(join(h, 'statusline-prs.json'), '{"at":1,"prs":[]}');
    const ago = (ms) => { const t = new Date(Date.now() - ms); for (const f of ['statusline-prs.json', 'statusline-prs.lock']) utimesSync(join(h, f), t, t); };
    ago(60_000);
    assert.equal(refreshIfStale(h, { start }), false, 'fresh');
    ago(200_000);
    assert.equal(refreshIfStale(h, { start }), true, 'old cache and expired lock');
    assert.throws(() => refresh(h, { run: () => { throw new Error('offline'); } }));
    assert.equal(readFileSync(join(h, 'statusline-prs.json'), 'utf8'), '{"at":1,"prs":[]}');
    process.env.IMPS_STATUSLINE_REFRESH = '0';
    ago(500_000);
    assert.equal(refreshIfStale(h, { start }), false, 'kill switch');
    delete process.env.IMPS_STATUSLINE_REFRESH;
});
