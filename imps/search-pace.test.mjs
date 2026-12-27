import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isSecondaryLimit, labelCleanupDue, pacedGh, SEARCH_GAP_MS, SEARCH_RETRIES, SEARCH_WAIT_MS } from './search-pace.mjs';

const LIMITED = { status: 1, stderr: 'HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes' };
const OK = { status: 0, stdout: '[]', stderr: '' };
function harness(replies, env = {}) {
    let t = 0;
    const calls = [];
    const pauses = [];
    const gh = pacedGh((args) => { calls.push(args); return replies.length ? replies.shift() : OK; },
        { now: () => t, pause: (ms) => { pauses.push(ms); t += ms; }, env });
    return { gh, calls, pauses };
}

test('searches are spaced out; other commands are not', () => {
    const h = harness([]);
    h.gh(['search', 'prs']);
    h.gh(['issue', 'view', '1']);
    assert.deepEqual(h.pauses, []);
    h.gh(['search', 'issues']);
    assert.deepEqual(h.pauses, [SEARCH_GAP_MS]);
});

test('a secondary limit is waited out and the search repeated', () => {
    const h = harness([LIMITED, OK]);
    assert.equal(h.gh(['search', 'prs']).status, 0);
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.pauses, [SEARCH_WAIT_MS]);
});

test('the account-wide search limit, spent by another machine, is waited out too', () => {
    const h = harness([{ status: 1, stderr: 'HTTP 403: API rate limit exceeded for user ID 1.' }, OK]);
    assert.equal(h.gh(['search', 'issues']).status, 0);
    assert.deepEqual(h.pauses, [SEARCH_WAIT_MS]);
});

test('retries are bounded, and once they run out later searches do not wait again', () => {
    const h = harness(Array(10).fill(LIMITED));
    assert.equal(h.gh(['search', 'prs']).status, 1);
    assert.equal(h.calls.length, 1 + SEARCH_RETRIES);
    h.gh(['search', 'issues']);
    assert.equal(h.calls.length, 2 + SEARCH_RETRIES);
    assert.equal(h.pauses.filter((ms) => ms === SEARCH_WAIT_MS).length, SEARCH_RETRIES);
});

test('other errors and other commands are never repeated; the kill switch turns it all off', () => {
    const other = harness([{ status: 1, stderr: 'HTTP 422: bad query' }]);
    other.gh(['search', 'prs']);
    assert.equal(other.calls.length, 1);
    const write = harness([LIMITED]);
    write.gh(['issue', 'comment', '1']);
    assert.equal(write.calls.length, 1);
    const off = harness([LIMITED], { IMPS_SEARCH_PACE: '0' });
    off.gh(['search', 'prs']);
    assert.deepEqual([off.calls.length, off.pauses.length], [1, 0]);
    assert.equal(isSecondaryLimit('API rate limit exceeded for user'), false);
});

test('label cleanup runs at most hourly, and when the last time is unknown', () => {
    const now = Date.parse('2026-12-02T20:00:00Z');
    assert.equal(labelCleanupDue('2026-12-02T19:30:00Z', now), false);
    assert.equal(labelCleanupDue('2026-12-02T19:00:00Z', now), true);
    assert.equal(labelCleanupDue('', now), true);
    assert.equal(labelCleanupDue('junk', now), true);
});

test('the dispatcher uses both', () => {
    const src = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src('./dispatch-ctx.mjs'), /pacedGh\(/);
    assert.match(src('./dispatch-sweeps.mjs'), /labelCleanupDue\(/);
    assert.match(src('./dispatch.mjs'), /await clearStaleLabels\(\)/);
});
