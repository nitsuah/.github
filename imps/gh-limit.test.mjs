import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isGithubRateLimit, isGithubUnavailable } from './gh-limit.mjs';

const PRIMARY = 'gh: API rate limit exceeded for user ID 1. (HTTP 403)';
const SECONDARY = 'HTTP 403: You have exceeded a secondary rate limit. Please wait';

test('rate limits are told apart from not-found and permission errors', () => {
    for (const s of [PRIMARY, SECONDARY, 'HTTP 429: too many', 'GraphQL: API rate limit already exceeded for user ID 1', 'was submitted too quickly']) assert.ok(isGithubRateLimit(s), s);
    for (const s of ['HTTP 404: Not Found', 'HTTP 403: Resource not accessible by integration', 'no checks reported', '']) assert.ok(!isGithubRateLimit(s), s);
    assert.ok(isGithubUnavailable('dial tcp: i/o timeout'));
    assert.ok(!isGithubUnavailable('HTTP 404: Not Found'));
});

