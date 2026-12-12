// node --test imps/feed-tiers.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS } from './defaults.mjs';
import { feedOrder, feedPaused, pausedLine } from './feed-tiers.mjs';
import { loadRepoTiers } from './wsjf.mjs';

const T = loadRepoTiers();

test('feeding is paused by default, and each switch resumes it', () => {
    assert.equal(DEFAULTS.feedPaused, true);
    assert.equal(feedPaused({ config: {}, env: {} }).paused, true);
    assert.equal(feedPaused({ config: { feed: true }, env: {} }).paused, true);
    for (const v of ['0', 'false', 'off', 'no', ' 0 ']) assert.equal(feedPaused({ config: {}, env: { IMPS_FEED_PAUSED: v } }).paused, false, v);
    assert.equal(feedPaused({ config: { feedPaused: false }, env: {} }).paused, false);
    assert.equal(feedPaused({ config: {}, env: {}, force: true }).paused, false);
});

test('precedence: --force, then IMPS_FEED_PAUSED, then config, then the default', () => {
    assert.equal(feedPaused({ config: { feedPaused: true }, env: { IMPS_FEED_PAUSED: '0' } }).paused, false);
    assert.equal(feedPaused({ config: { feedPaused: false }, env: { IMPS_FEED_PAUSED: '1' } }).paused, true);
    assert.equal(feedPaused({ config: { feedPaused: false }, env: { IMPS_FEED_PAUSED: '1' }, force: true }).paused, false);
    assert.equal(feedPaused({ config: { feedPaused: 'no' }, env: { IMPS_FEED_PAUSED: 'maybe' } }).paused, true, 'junk values fall through to the default');
});

test('the paused line is one line and says how to resume', () => {
    const line = pausedLine('default');
    assert.equal(line.includes('\n'), false);
    assert.match(line, /^feed: paused/);
    assert.match(line, /IMPS_FEED_PAUSED=0/);
    assert.match(line, /--force/);
});

test('feedOrder: Tier 1 then Tier 2 (fair order kept inside a tier), Tier 3 last as fallback, Tier 0 never', () => {
    const r = feedOrder(['kryptos', 'stash', '.github', 'fire', 'vhs', 'Nitsuah-Labs/nitsuah-io', 'security-program', 'unlisted'], T);
    assert.deepEqual(r.order, ['fire', 'Nitsuah-Labs/nitsuah-io', 'stash', 'vhs', 'unlisted', 'kryptos']);
    assert.deepEqual([...r.fallback], ['kryptos']);
    assert.deepEqual(r.dropped, ['.github', 'security-program']);
    const none = feedOrder(['games', 'osrs'], T);
    assert.deepEqual(none.order, ['games', 'osrs']);
    assert.equal(none.fallback.size, 2, 'with no upper-tier repo at all, Tier 3 is fed');
    assert.deepEqual(feedOrder([], T).order, []);
});

test('feed.mjs prints one line and exits 0 when paused, even when opted in; --force and --dry-run get past it', () => {
    const home = mkdtempSync(join(tmpdir(), 'feed-paused-'));
    try {
        writeFileSync(join(home, 'config.json'), JSON.stringify({ feed: true }));
        const run = (args = [], env = {}) => spawnSync(process.execPath, [fileURLToPath(new URL('./feed.mjs', import.meta.url)), ...args], { cwd: home, encoding: 'utf8', timeout: 20_000, env: { ...process.env, IMPS_HOME: home, IMPS_FEED_PAUSED: '', ...env } });
        const paused = run();
        assert.equal(paused.status, 0);
        assert.equal(paused.stdout.trim().split('\n').length, 1);
        assert.match(paused.stdout, /^feed: paused \(default\)/);
        const off = run([], { IMPS_FEED_PAUSED: '1' });
        assert.match(off.stdout, /paused \(IMPS_FEED_PAUSED=1\)/);
        assert.doesNotMatch(run(['--force']).stdout, /paused/);
        assert.doesNotMatch(run([], { IMPS_FEED_PAUSED: '0' }).stdout, /paused/);
    } finally { rmSync(home, { recursive: true, force: true }); }
});

test('feed.mjs wires the tier order and the Tier 3 fallback, and keeps an explicit --repo', () => {
    const src = readFileSync(new URL('./feed.mjs', import.meta.url), 'utf8');
    assert.match(src, /o\.repo \? \{ order: fair, fallback: new Set\(\) \} : feedOrder\(fair\)/);
    assert.match(src, /if \(upper > 0 && tiered\.fallback\.has\(repo\)\)/);
    assert.match(src, /if \(r\.filed\) \{ filed\+\+; if \(!tiered\.fallback\.has\(repo\)\) upper\+\+; \}/, 'only Tier 1-2 filings hold Tier 3 back');
});
