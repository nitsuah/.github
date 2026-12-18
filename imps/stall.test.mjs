// node --test imps/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watchdogLimits, stallVerdict, appendTail, stderrForLedger, transientText, FIRST_REPLY_SEC, IDLE_SEC, noModelReason } from './stall.mjs';
import { summarizeRun } from './lib.mjs';

test('watchdogLimits: defaults, env beats config, 0 disables, junk falls back', () => {
    assert.deepEqual(watchdogLimits({}, {}), { firstReplySec: FIRST_REPLY_SEC, idleSec: IDLE_SEC });
    assert.deepEqual(watchdogLimits({ IMPS_FIRST_REPLY_SEC: '90' }, { firstReplySec: 30, idleSec: 40 }), { firstReplySec: 90, idleSec: 40 });
    assert.deepEqual(watchdogLimits({ IMPS_FIRST_REPLY_SEC: '0', IMPS_IDLE_SEC: '0' }), { firstReplySec: 0, idleSec: 0 });
    assert.deepEqual(watchdogLimits({ IMPS_FIRST_REPLY_SEC: 'soon', IMPS_IDLE_SEC: '-5' }), { firstReplySec: FIRST_REPLY_SEC, idleSec: IDLE_SEC });
});

test('stallVerdict: first-reply limit before any assistant event, idle limit after', () => {
    const t0 = 1_000_000;
    assert.equal(stallVerdict({ now: t0 + 59_000, startedAt: t0, firstReplySec: 60, idleSec: 60 }), null);
    assert.deepEqual(stallVerdict({ now: t0 + 60_000, startedAt: t0, firstReplySec: 60, idleSec: 60 }), { kind: 'first-reply', sec: 60 });
    assert.equal(stallVerdict({ now: t0 + 100_000, startedAt: t0, firstReplyAt: t0 + 50_000, lastEventAt: t0 + 90_000, firstReplySec: 60, idleSec: 60 }), null);
    assert.deepEqual(stallVerdict({ now: t0 + 200_000, startedAt: t0, firstReplyAt: t0 + 50_000, lastEventAt: t0 + 90_000, firstReplySec: 60, idleSec: 60 }), { kind: 'idle', sec: 60 });
    assert.equal(stallVerdict({ now: t0 + 9e9, startedAt: t0, firstReplySec: 0, idleSec: 0 }), null);
    // A long-running tool call (Bash, tests) is not idleness.
    assert.equal(stallVerdict({ now: t0 + 200_000, startedAt: t0, firstReplyAt: t0 + 50_000, lastEventAt: t0 + 90_000, pendingTools: 1, firstReplySec: 60, idleSec: 60 }), null);
});

test('appendTail keeps only the last N characters; stderrForLedger redacts and strips ANSI', () => {
    assert.equal(appendTail('abc', 'def', 4), 'cdef');
    const kept = stderrForLedger('\u001b[31mAPI Error: 429\u001b[0m ANTHROPIC_API_KEY=sk-abcdefghijklmnopqrstu retrying in 8s');
    assert.match(kept, /API Error: 429/);
    assert.doesNotMatch(kept, /sk-abc|\u001b/);
    // A colour reset between the name and the value must not defeat redaction.
    const coloured = stderrForLedger('\u001b[32mAPI_KEY\u001b[0m=router-credential-123');
    assert.doesNotMatch(coloured, /router-credential-123/);
});

test('transientText: rate limits, 5xx and resets are transient; permanent request errors are not', () => {
    for (const t of ['API Error: 429 Too Many Requests', '503 Service Unavailable', 'ECONNRESET', 'socket hang up', 'Request timed out, retrying in 4s', 'fetch failed'])
        assert.equal(transientText(t), true, t);
    for (const t of ['', 'API Error: 400 prompt is too long, retrying', 'invalid_request_error', 'all good'])
        assert.equal(transientText(t), false, t);
});

test('noModelReason: null when a model served the run, otherwise why none did', () => {
    assert.equal(noModelReason({ served: ['<synthetic>', 'vendor/model'], end: 'success' }), null);
    assert.equal(noModelReason({ end: 'spawn-failed' }), 'claude did not start');
    assert.match(noModelReason({ served: ['<synthetic>'] }), /only API-error turns/);
    assert.equal(noModelReason({ end: 'router-stall', watchdog: { kind: 'first-reply', sec: 60 } }), 'watchdog: no first reply in 60s');
    assert.equal(noModelReason({ end: 'router-stall', watchdog: { kind: 'idle', sec: 90 } }), 'watchdog: no model event in 90s');
    assert.equal(noModelReason({ end: 'killed-timeout' }), 'no assistant event before killed-timeout');
    assert.equal(noModelReason({ end: 'success', firstReplyMs: 5 }), 'assistant events carried no model id');
});

test('a model id only at the top level of an assistant event counts as served', () => {
    const s = summarizeRun([{ type: 'assistant', model: 'vendor/model', message: { content: [] } }]);
    assert.deepEqual(s.served, ['vendor/model']);
    assert.equal(noModelReason(s), null);
});
