// A provider's 429 or quota refusal is not the brief's failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { infraKind, isRateLimitError, providerLimited } from './infra.mjs';
import { autofixAttempts, recentOutage } from './bugbot-autofix.mjs';

const limited = (finalText, extra = {}) => ({ isError: true, toolTurns: 12, served: ['m'], end: 'success', finalText, ...extra });

test('a provider 429 or quota refusal after tool use is infrastructure, not an attempt', () => {
    for (const t of ['API Error: 429 {"error":"rate_limit_error"}', 'API Error: 402 insufficient credits', 'API Error: 403 you exceeded your current quota', 'Claude AI usage limit reached|1796980000']) {
        assert.equal(infraKind(limited(t)), 'api-error', t);
        assert.ok(isRateLimitError(t) || /402/.test(t), t);
    }
    assert.equal(infraKind(limited('API Error: 429', { firstEditTurn: 3 })), null, 'a run with edits is gated first');
    assert.equal(providerLimited(limited('API Error: 400 prompt is too long')), false);
    assert.equal(providerLimited(limited('I added a rate limit to the handler', { isError: false })), false);
    assert.equal(providerLimited(limited('The test for the quota exceeded path fails')), false);
});

test('an auto-fix the model never answered is no attempt, and is left alone for half an hour', () => {
    const now = Date.parse('2026-12-30T10:00:00Z');
    const ev = (event, extra = {}) => ({ event, pr: 'u', sha: 's', at: '2026-12-30T09:50:00Z', ...extra });
    const events = [ev('bugbot-autofix-attempt'), ev('bugbot-autofix-failed', { outage: true })];
    assert.deepEqual(autofixAttempts(events, 'u', 's', now), { today: 0, thisHead: 0 });
    assert.equal(recentOutage(events, 'u', now), true);
    assert.equal(recentOutage(events, 'u', now + 3600_000), false);
    assert.deepEqual(autofixAttempts([ev('bugbot-autofix-attempt'), ev('bugbot-autofix-failed')], 'u', 's', now), { today: 1, thisHead: 1 });
});

