// node --test imps/*.test.mjs   (no deps)
// Tests for infra.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTransientNetworkError, isApiInfraError, infraRuns, INFRA_RETRY_CAP, infraCooling, isRateLimitError, isReadOnlyGh, runGhWithReadRetry } from './lib.mjs';

test('isTransientNetworkError separates network blips from real run failures', () => {
    assert.equal(isTransientNetworkError("fatal: unable to access 'https://github.com/x/y.git/': Failed to connect to github.com port 443 after 22131 ms"), true);
    assert.equal(isTransientNetworkError('Post "https://api.github.com/graphql": dial tcp 140.82.113.5:443: connectex: A connection attempt failed'), true);
    assert.equal(isTransientNetworkError('getaddrinfo EAI_AGAIN api.github.com'), true);
    assert.equal(isTransientNetworkError('ssh: connect to host github.com port 22: Connection refused'), true);
    assert.equal(isTransientNetworkError('ssh: connect to host github.com port 22: Connection timed out'), true);
    assert.equal(isTransientNetworkError('git@github.com: Permission denied (publickey).'), false);
    assert.equal(isTransientNetworkError('Error: brief front matter needs repo and issue'), false);
    assert.equal(isTransientNetworkError('gh: Something went wrong. Check https://www.githubstatus.com for more info'), true);
    assert.equal(isTransientNetworkError('HTTP 502: Bad Gateway (https://api.github.com/graphql)'), true);
    assert.equal(isTransientNetworkError("fatal: unable to access 'https://github.com/x/y.git/': The requested URL returned error: 503"), true);
    assert.equal(isTransientNetworkError("fatal: unable to access 'https://github.com/x/y.git/': The requested URL returned error: 403"), false);
    assert.equal(isTransientNetworkError('HTTP 404: Not Found'), false);
    assert.equal(isTransientNetworkError('dial tcp: connectex: A connection attempt failed'), true);
    assert.equal(isTransientNetworkError('read tcp 10.0.0.2:52000->140.82.113.6:443: i/o timeout'), true);
    assert.equal(isTransientNetworkError('error connecting to api.github.com'), true);
    assert.equal(isTransientNetworkError(''), false);
    assert.equal(isTransientNetworkError(undefined), false);
});

test('isApiInfraError flags a run that died on a router/provider error before any tool use, and nothing else', () => {
    const run = (finalText, extra = {}) => ({ isError: true, toolTurns: 0, finalText, ...extra });
    assert.equal(isApiInfraError(run('API Error: upstream connection lost')), true);
    assert.equal(isApiInfraError(run('API Error: 503 Service Unavailable')), true);
    assert.equal(isApiInfraError(run('API Error: Overloaded, try again later')), true);
    assert.equal(isApiInfraError(run('API Error: 429 Too Many Requests')), true);
    assert.equal(isApiInfraError(run('API Error: 400 prompt is too long')), false);
    assert.equal(isApiInfraError(run('API Error: 400 prompt is too long; try again with a shorter prompt')), false);
    assert.equal(isApiInfraError(run('API Error: 401 invalid x-api-key, try again')), false);
    assert.equal(isApiInfraError(run('API Error: upstream connection lost', { toolTurns: 3 })), false);
    assert.equal(isApiInfraError(run('API Error: upstream connection lost', { isError: false })), false);
    assert.equal(isApiInfraError(run('I could not find the file')), false);
    assert.equal(isApiInfraError(undefined), false);
});

test('infraRuns counts only infra-flagged runs of this issue inside the window', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const row = (id, startedAt, extra = {}) => ({ id, repo: 'r', issue: 1, startedAt, ...extra });
    const rows = [
        row('imp_1', '2026-10-29T11:00:00Z', { infra: 'api-error' }),
        row('imp_2', '2026-10-29T10:00:00Z', { infra: 'api-error' }),
        row('imp_3', '2026-10-29T03:00:00Z', { infra: 'api-error' }),
        row('imp_4', '2026-10-29T11:30:00Z'),
        { ...row('imp_5', '2026-10-29T11:30:00Z', { infra: 'api-error' }), issue: 2 },
    ];
    assert.equal(infraRuns(rows, 'r', 1, now - 6 * 3600_000), 2);
    assert.equal(infraRuns(rows, 'r', 1, 0), 3);
    assert.ok(INFRA_RETRY_CAP >= 2);
});

test('infraCooling: 2 recent infra rows is false, 3 is true, 3 rows older than 6 hours is false, rows for another issue do not count', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    const row = (id, startedAt, extra = {}) => ({ id, repo: 'r', issue: 1, startedAt, metrics: { finalText: 'API Error: 429' }, ...extra });
    const rows = [
        row('imp_1', '2026-10-29T11:00:00Z', { infra: 'api-error' }),
        row('imp_2', '2026-10-29T10:00:00Z', { infra: 'api-error' }),
        row('imp_3', '2026-10-29T03:00:00Z', { infra: 'api-error' }),
        row('imp_4', '2026-10-29T11:30:00Z', { infra: 'api-error' }),
        { ...row('imp_5', '2026-10-29T11:30:00Z', { infra: 'api-error' }), issue: 2 },
    ];
    assert.equal(infraCooling(rows, 'r', 1, now), true, '4 infra rows in last 6h: cooling');
    // 2 rows in window
    const rows2 = [row('imp_1', '2026-10-29T11:00:00Z', { infra: 'api-error' }), row('imp_2', '2026-10-29T10:00:00Z', { infra: 'api-error' })];
    assert.equal(infraCooling(rows2, 'r', 1, now), false, '2 infra rows in last 6h: not cooling');
    // 3 rows older than 6h
    const rows3 = [
        row('imp_1', '2026-10-29T05:00:00Z', { infra: 'api-error' }),
        row('imp_2', '2026-10-29T04:00:00Z', { infra: 'api-error' }),
        row('imp_3', '2026-10-29T03:00:00Z', { infra: 'api-error' }),
    ];
    assert.equal(infraCooling(rows3, 'r', 1, now), false, '3 infra rows older than 6h: not cooling');
    // rows for another issue
    const rows4 = [
        { ...row('imp_1', '2026-10-29T11:00:00Z', { infra: 'api-error' }), issue: 2 },
        { ...row('imp_2', '2026-10-29T10:00:00Z', { infra: 'api-error' }), issue: 2 },
        { ...row('imp_3', '2026-10-29T09:00:00Z', { infra: 'api-error' }), issue: 2 },
    ];
    assert.equal(infraCooling(rows4, 'r', 1, now), false, '3 infra rows for issue 2: not cooling for issue 1');
    // the latest infra run decides: an outage that is not a rate limit does not hold a re-queue back
    const outage = row('imp_9', '2026-10-29T11:45:00Z', { infra: 'api-error', metrics: { finalText: '503 Service Unavailable' } });
    assert.equal(infraCooling([...rows, outage], 'r', 1, now), false);
    // GitHub refusing the publish leaves the model's successful reply in finalText: the kind cools it
    const publish = row('imp_10', '2026-10-29T11:50:00Z', { infra: 'github', metrics: { finalText: 'Done.' } });
    assert.equal(infraCooling([...rows, publish], 'r', 1, now), true);
});

test('isRateLimitError detects 429 and rate limit language', () => {
    assert.equal(isRateLimitError('429 Too Many Requests'), true);
    assert.equal(isRateLimitError('API Error: 429 Too Many Requests'), true);
    assert.equal(isRateLimitError('rate limit exceeded'), true);
    assert.equal(isRateLimitError('Rate Limit: too many requests'), true);
    assert.equal(isRateLimitError('API Error: 503 [provider/model:free] [429]: Rate limit exceeded'), true);
    assert.equal(isRateLimitError('503 Service Unavailable; Retry-After: 30'), false);
    assert.equal(isRateLimitError('503 Service Unavailable'), false);
    assert.equal(isRateLimitError('upstream connection lost'), false);
    assert.equal(isRateLimitError('401 invalid x-api-key'), false);
    assert.equal(isRateLimitError(''), false);
    assert.equal(isRateLimitError(null), false);
    assert.equal(isRateLimitError(undefined), false);
});

test('isReadOnlyGh allows idempotent reads and excludes writes', () => {
    assert.equal(isReadOnlyGh(['pr', 'view', '12', '--json', 'state']), true);
    assert.equal(isReadOnlyGh(['search', 'issues', '--owner', 'nitsuah']), true);
    assert.equal(isReadOnlyGh(['issue', 'list', '-R', 'nitsuah/.github']), true);
    assert.equal(isReadOnlyGh(['api', 'repos/a/b']), true);
    assert.equal(isReadOnlyGh(['api', '-X', 'GET', 'repos/a/b']), true);
    assert.equal(isReadOnlyGh(['api', 'repos/a/b', '-f', 'body=x']), false);
    assert.equal(isReadOnlyGh(['api', '-X', 'PATCH', 'repos/a/b']), false);
    assert.equal(isReadOnlyGh(['issue', 'comment', '12', '--body', 'x']), false);
    assert.equal(isReadOnlyGh(['pr', 'merge', '12']), false);
});


test('runGhWithReadRetry retries a transient read once but never retries a write', () => {
    let readCalls = 0;
    let pauses = 0;
    const read = runGhWithReadRetry(['pr', 'view', '12'], () => {
        readCalls++;
        return readCalls === 1 ? { status: 1, stderr: 'connectex' } : { status: 0, stdout: 'ok' };
    }, () => pauses++);
    assert.equal(read.status, 0);
    assert.equal(readCalls, 2);
    assert.equal(pauses, 1);

    let writeCalls = 0;
    const write = runGhWithReadRetry(['issue', 'comment', '12', '--body', 'x'], () => {
        writeCalls++;
        return { status: 1, stderr: 'connectex' };
    }, () => pauses++);
    assert.equal(write.status, 1);
    assert.equal(writeCalls, 1);
    assert.equal(pauses, 1);
});
