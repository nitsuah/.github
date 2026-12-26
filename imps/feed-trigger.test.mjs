import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseVerdict } from './feed-lib.mjs';
import { feedDue, startFeeder } from './feed-trigger.mjs';
import { guessedPathReasons } from './groom/groom-promote.mjs';

const now = Date.parse('2026-12-03T12:00:00Z');
const base = { config: { feed: true, feedPaused: false }, ready: 0, state: {}, now, env: {} };

test('feedDue: only when opted in, the queue is low, the day has room and the last try is an hour old', () => {
    assert.equal(feedDue(base), true);
    assert.equal(feedDue({ ...base, config: {} }), false);
    assert.equal(feedDue({ ...base, env: { IMPS_FEED: '0' } }), false);
    assert.equal(feedDue({ ...base, ready: 5 }), true);
    assert.equal(feedDue({ ...base, ready: 6 }), false);
    assert.equal(feedDue({ ...base, ready: 6, config: { feed: true, feedPaused: false, feedBelow: 10 } }), true);
    assert.equal(feedDue({ ...base, state: { triedAt: '2026-12-03T11:30:00Z' } }), false);
    assert.equal(feedDue({ ...base, state: { triedAt: '2026-12-03T10:59:00Z' } }), true);
    const fed = Array.from({ length: 16 }, () => ({ at: '2026-12-03T01:00:00Z' }));
    assert.equal(feedDue({ ...base, state: { fed } }), false);
    assert.equal(feedDue({ ...base, state: { fed: fed.map(() => ({ at: '2026-12-02T01:00:00Z' })) } }), true);
});

test('startFeeder starts feed.mjs detached when due, does nothing when not, and never throws', () => {
    const home = mkdtempSync(join(tmpdir(), 'feed-trigger-'));
    try {
        const calls = [];
        const spawnFn = (bin, args, opts) => { calls.push({ args, opts }); return { pid: 7, on() {}, unref() { calls.at(-1).unref = true; } }; };
        const go = (over = {}) => startFeeder({ home, here: '/kit', config: { feed: true, feedPaused: false }, ready: 0, env: {}, spawnFn, ...over });
        assert.equal(go(), 7);
        assert.equal(calls[0].args[0], join('/kit', 'feed.mjs'));
        assert.equal(calls[0].opts.detached && calls[0].unref, true);
        assert.equal(go({ config: {} }), null);
        assert.equal(go({ config: { feed: true } }), null, 'feeding is paused by default');
        assert.equal(go({ env: { IMPS_FEED_PAUSED: '1' } }), null);
        writeFileSync(join(home, 'feed.json'), JSON.stringify({ triedAt: new Date().toISOString() }));
        assert.equal(go(), null);
        assert.equal(calls.length, 1);
        writeFileSync(join(home, 'feed.json'), '{ broken');
        assert.equal(go({ spawnFn: () => { throw new Error('EPERM'); } }), null);
    } finally { rmSync(home, { recursive: true, force: true }); }
});

test('every dispatch cycle, overflow included, starts the feeder, and feed.mjs records the try and skips excluded repos', () => {
    const src = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src('./dispatch.mjs'), /if \(dry\) process\.exit\(0\);\n[^\n]*\nif \(keeper && !o\.only\) \{/);
    assert.doesNotMatch(src('./groom/groom.mjs'), /feed\.mjs/);
    assert.match(src('./feed.mjs'), /triedAt: new Date\(\)\.toISOString\(\)/);
    assert.match(src('./feed.mjs'), /discoverQueueCandidates\(rowsReady, normalizeRepoExclusions\(config\.excludeRepos\)\)/);
});

test('a test-only brief may name a new test file wherever the repo keeps its tests (stash, 2026-12-03)', () => {
    const brief = (allow) => `---\nrepo: stash\nissue: 1\nallow: ${allow}\ntest: pytest\n---\nAdd cases.\n`;
    const exists = (p) => p === 'agent/rank.py';
    for (const p of ['agent/scripts/test_rank.py', 'src/lib/a.test.ts', 'src/__tests__/a.ts', 'tests/a.py']) assert.deepEqual(guessedPathReasons(brief(p), exists), [], p);
    assert.match(guessedPathReasons(brief('agent/guess.py,agent/scripts/test_rank.py'), exists).join(), /no allow: path/);
    assert.match(guessedPathReasons(brief('src/latest.ts'), exists).join(), /no allow: path/);
});

test('parseVerdict keeps a reason given on the verdict line', () => {
    assert.deepEqual(parseVerdict('**VERDICT: reject** - case 2 expects 3, the code gives 4.'), { ok: false, why: 'case 2 expects 3, the code gives 4.' });
    assert.deepEqual(parseVerdict('VERDICT: ok\nAll follow.'), { ok: true, why: 'All follow.' });
    assert.deepEqual(parseVerdict('looks fine to me'), { ok: false, why: 'looks fine to me' });
});
