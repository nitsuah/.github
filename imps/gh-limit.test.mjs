import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeBackoff, githubCycleGate, isGithubRateLimit, isGithubUnavailable, noteGithubLimit, startJitterMs, MAX_BACKOFF_MS, PRIMARY_BACKOFF_MS, SECONDARY_BACKOFF_MS } from './gh-limit.mjs';

const PRIMARY = 'gh: API rate limit exceeded for user ID 1. (HTTP 403)';
const SECONDARY = 'HTTP 403: You have exceeded a secondary rate limit. Please wait';
const home = () => mkdtempSync(join(tmpdir(), 'gh-limit-'));
const T = Date.parse('2026-12-30T10:00:00Z');

test('rate limits are told apart from not-found and permission errors', () => {
    for (const s of [PRIMARY, SECONDARY, 'HTTP 429: too many', 'GraphQL: API rate limit already exceeded for user ID 1', 'was submitted too quickly']) assert.ok(isGithubRateLimit(s), s);
    for (const s of ['HTTP 404: Not Found', 'HTTP 403: Resource not accessible by integration', 'no checks reported', '']) assert.ok(!isGithubRateLimit(s), s);
    assert.ok(isGithubUnavailable('dial tcp: i/o timeout'));
    assert.ok(!isGithubUnavailable('HTTP 404: Not Found'));
});

test('a limit starts a jittered backoff that doubles, is not extended by the same burst, and is capped', () => {
    const h = home();
    assert.equal(noteGithubLimit(h, 'HTTP 404', { now: T }), null);
    assert.equal(activeBackoff(h, { now: T }), null);
    const first = noteGithubLimit(h, PRIMARY, { now: T, rand: () => 0 });
    assert.equal(Date.parse(first.until), T + PRIMARY_BACKOFF_MS);
    assert.equal(noteGithubLimit(h, PRIMARY, { now: T + 1000, rand: () => 1 }).until, first.until);
    const later = T + PRIMARY_BACKOFF_MS + 1000;
    assert.equal(activeBackoff(h, { now: later }), null);
    assert.equal(Date.parse(noteGithubLimit(h, PRIMARY, { now: later, rand: () => 0 }).until), later + 2 * PRIMARY_BACKOFF_MS);
    const s = home();
    assert.equal(Date.parse(noteGithubLimit(s, SECONDARY, { now: T, rand: () => 1 }).until), T + SECONDARY_BACKOFF_MS * 1.5);
    let now = T;
    for (let i = 0; i < 12; i++) now = Date.parse(noteGithubLimit(s, PRIMARY, { now: now + 1, rand: () => 0 }).until);
    assert.ok(now - Date.parse(noteGithubLimit(s, PRIMARY, { now: now - 1 }).until) <= MAX_BACKOFF_MS);
    assert.equal(activeBackoff(s, { now: now - 1, env: { IMPS_GH_BACKOFF: '0' } }), null);
});

test('start jitter is bounded and can be turned off', () => {
    assert.equal(startJitterMs({}, () => 0.5), 10_000);
    assert.equal(startJitterMs({ IMPS_START_JITTER: '0' }), 0);
    assert.equal(startJitterMs({ IMPS_START_JITTER: '1000' }, () => 0.5), 500);
});

test('the cycle gate skips on a held backoff or a spent budget, and not otherwise', async () => {
    const env = { IMPS_START_JITTER: '0' };
    const rate = (core, graphql) => () => JSON.stringify({ resources: { core: { remaining: core, reset: T / 1000 + 600 }, graphql: { remaining: graphql, reset: T / 1000 + 600 } } });
    const h = home();
    assert.equal((await githubCycleGate({ home: h, gh: rate(5000, 5000), env, now: () => T })).skip, false);
    assert.match((await githubCycleGate({ home: h, gh: rate(5000, 0), env, now: () => T })).why, /graphql budget 0/);
    assert.match((await githubCycleGate({ home: h, gh: rate(3, 5000), env, now: () => T })).why, /core budget 3/);
    noteGithubLimit(h, SECONDARY, { now: T, rand: () => 0 });
    let calls = 0;
    const held = await githubCycleGate({ home: h, gh: () => { calls++; return ''; }, env, now: () => T });
    assert.deepEqual([held.skip, calls], [true, 0]);
});
