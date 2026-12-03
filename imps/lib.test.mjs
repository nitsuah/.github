// node --test imps/*.test.mjs   (no deps)
// The lib.mjs surface for the groups split out earlier: claim leases and merge attribution.
// Tests for each other group sit in the file named after its module (gate.test.mjs, queue.test.mjs, ...).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatMergedByAgentTrailer, mergedByAgentCommitBody, claimBody, COMMIT_RECOVERY_FAILED_MARK, commitRecoveryFailureBlocksReclaim, COMMIT_RECOVERY_IN_PROGRESS, lockIsStale, parseClaim, claimExpired, foreignLiveClaim, CLAIM_MARK } from './lib.mjs';

test('formatMergedByAgentTrailer produces correct trailer for normal machine names', () => {
    assert.equal(formatMergedByAgentTrailer('build-box-01'), 'Merged-by-agent: imp-build-box-01');
    assert.equal(formatMergedByAgentTrailer('ci-runner-42'), 'Merged-by-agent: imp-ci-runner-42');
    assert.equal(formatMergedByAgentTrailer('my-machine'), 'Merged-by-agent: imp-my-machine');
});

test('mergedByAgentCommitBody preserves commit headlines and unique coauthor trailers', () => {
    const body = mergedByAgentCommitBody([
        { messageHeadline: 'first change', messageBody: 'Details\nCo-Authored-By: Agent <agent@example.com>' },
        { messageHeadline: 'second change', messageBody: 'Co-Authored-By: Agent <agent@example.com>\nCo-Authored-By: Human <human@example.com>' },
    ], 'build-box');
    assert.match(body, /\* first change/);
    assert.match(body, /\* second change/);
    assert.equal((body.match(/Co-Authored-By:/g) || []).length, 2);
    assert.match(body, /Merged-by-agent: imp-build-box$/);
});

test('formatMergedByAgentTrailer handles whitespace and empty input safely', () => {
    assert.equal(formatMergedByAgentTrailer('  build-box  '), 'Merged-by-agent: imp-build-box');
    assert.equal(formatMergedByAgentTrailer('\tci-runner\n'), 'Merged-by-agent: imp-ci-runner');
    assert.equal(formatMergedByAgentTrailer(''), null);
    assert.equal(formatMergedByAgentTrailer('   '), null);
    assert.equal(formatMergedByAgentTrailer(null), null);
    assert.equal(formatMergedByAgentTrailer(undefined), null);
});

test('commit-recovery failure blocks stale requeue until a newer claim exists', () => {
    const oldClaim = {
        body: claimBody({ machine: 'box', startedAt: '2026-11-03T10:00:00Z', heartbeatAt: '2026-11-03T10:01:00Z' }),
        createdAt: '2026-11-03T10:00:00Z',
    };
    const failure = { body: COMMIT_RECOVERY_FAILED_MARK + '\\nRecovery failed.', createdAt: '2026-11-03T10:02:00Z' };
    assert.equal(commitRecoveryFailureBlocksReclaim([oldClaim, failure]), true);
    assert.equal(commitRecoveryFailureBlocksReclaim([failure]), true);
    const newClaim = {
        body: claimBody({ machine: 'box', startedAt: '2026-11-03T10:03:00Z', heartbeatAt: '2026-11-03T10:03:00Z' }),
        createdAt: '2026-11-03T10:03:00Z',
    };
    assert.equal(commitRecoveryFailureBlocksReclaim([oldClaim, failure, newClaim]), false);
    assert.equal(COMMIT_RECOVERY_IN_PROGRESS, 'commit-recovery-in-progress');
});

test('lockIsStale checks pid-dead before before-boot, uses >= for expiry', () => {
    const host = 'myhost';
    const bootTimeMs = Date.parse('2026-10-23T12:00:00Z');
    const now = bootTimeMs + 10 * 60_000; // 10 min after boot
    const maxAgeMs = 5 * 60_000; // 5 min
    const alive = (p) => p === 9999; // only 9999 is alive

    // pid-dead: same host, pid not alive
    assert.equal(lockIsStale({
        text: JSON.stringify({ pid: 123, host, startedAt: '2026-10-23T12:05:00Z' }),
        mtimeMs: 0, now, bootTimeMs, host, alive, maxAgeMs
    }), 'pid-dead');

    // before-boot: started before boot
    assert.equal(lockIsStale({
        text: JSON.stringify({ pid: 9999, host, startedAt: '2026-10-23T11:00:00Z' }),
        mtimeMs: 0, now, bootTimeMs, host, alive, maxAgeMs
    }), 'before-boot');

    // expired: now - started >= maxAgeMs (exact boundary)
    assert.equal(lockIsStale({
        text: JSON.stringify({ pid: 9999, host, startedAt: '2026-10-23T12:00:00Z' }),
        mtimeMs: 0, now: bootTimeMs + 5 * 60_000, bootTimeMs, host, alive, maxAgeMs
    }), 'expired');

    // legacy '1234' lock older than boot (mtime used, no startedAt, no host)
    assert.equal(lockIsStale({
        text: '1234',
        mtimeMs: bootTimeMs - 1_000, now, bootTimeMs, host, alive, maxAgeMs
    }), 'before-boot');

    // live same-host lock returns null (age 4 min < maxAgeMs)
    assert.equal(lockIsStale({
        text: JSON.stringify({ pid: 9999, host, startedAt: '2026-10-23T12:06:00Z' }),
        mtimeMs: 0, now, bootTimeMs, host, alive, maxAgeMs
    }), null);
});

test('parseClaim / claimExpired', () => {
    const now = new Date('2026-10-27T12:00:00Z').getTime();

    const valid = `<!-- imp-claim -->\n<!-- {"machine":"M1","startedAt":"2026-10-27T10:00:00Z","heartbeatAt":"2026-10-27T10:29:00Z","pr":123} -->\nhuman`;
    const parsed = parseClaim(valid);
    assert.ok(parsed);
    assert.equal(parsed.machine, 'M1');
    assert.equal(parsed.pr, 123);
    assert.equal(parseClaim('garbage'), null);
    assert.equal(parseClaim('<!-- other -->\n<!-- {} -->'), null);
    assert.equal(parseClaim('<!-- imp-claim -->\n<!-- not-json -->'), null);
    assert.equal(claimExpired(parsed, now), true);  // 91 min elapsed
    assert.equal(claimExpired({ ...parsed, heartbeatAt: '2026-10-27T11:30:00Z' }, now), false); // 30 min
    assert.equal(claimExpired(null, now), false);
});

test('foreignLiveClaim', () => {
    const now = new Date('2026-10-27T12:00:00Z').getTime();
    const machine = 'THIS-MACHINE';

    // 10-minute bare claim -> true (foreign and live)
    const bareFresh = [
        { body: '<!-- imp-claim -->\nClaimed by `OTHER-MACHINE` as `imp_1` at 2026-10-27T11:50:00.000Z', createdAt: '2026-10-27T11:50:00.000Z' },
    ];
    assert.equal(foreignLiveClaim(bareFresh, machine, now), true);

    // >90-minute bare claim -> false (stale)
    const bareStale = [
        { body: '<!-- imp-claim -->\nClaimed by `OTHER-MACHINE` as `imp_1` at 2026-10-27T10:00:00.000Z', createdAt: '2026-10-27T10:00:00.000Z' },
    ];
    assert.equal(foreignLiveClaim(bareStale, machine, now), false);

    // Own JSON claim -> false (not foreign)
    const ownJson = [
        { body: '<!-- imp-claim -->\n<!-- {"machine":"THIS-MACHINE","startedAt":"2026-10-27T11:00:00Z","heartbeatAt":"2026-10-27T11:30:00Z"} -->', createdAt: '2026-10-27T11:00:00.000Z' },
    ];
    assert.equal(foreignLiveClaim(ownJson, machine, now), false);

    // No claim -> false
    assert.equal(foreignLiveClaim([], machine, now), false);

    // Newer unrelated comment after older claim -> still uses latest claim comment
    const mixed = [
        { body: '<!-- imp-claim -->\nClaimed by `OLD-MACHINE` as `imp_1` at 2026-10-27T10:00:00.000Z', createdAt: '2026-10-27T10:00:00.000Z' },
        { body: 'Just a comment', createdAt: '2026-10-27T11:30:00.000Z' },
    ];
    assert.equal(foreignLiveClaim(mixed, machine, now), false); // latest claim is 10:00, stale

    // Fresh foreign JSON claim -> true
    const foreignJsonFresh = [
        { body: '<!-- imp-claim -->\n<!-- {"machine":"OTHER-MACHINE","startedAt":"2026-10-27T11:40:00Z","heartbeatAt":"2026-10-27T11:50:00Z"} -->', createdAt: '2026-10-27T11:40:00.000Z' },
    ];
    assert.equal(foreignLiveClaim(foreignJsonFresh, machine, now), true);

    // Stale foreign JSON claim -> false
    const foreignJsonStale = [
        { body: '<!-- imp-claim -->\n<!-- {"machine":"OTHER-MACHINE","startedAt":"2026-10-27T10:00:00Z","heartbeatAt":"2026-10-27T10:10:00Z"} -->', createdAt: '2026-10-27T10:00:00.000Z' },
    ];
    assert.equal(foreignLiveClaim(foreignJsonStale, machine, now), false);

    // Malformed JSON (fail-closed as bare) fresh -> true
    const malformedFresh = [
        { body: '<!-- imp-claim -->\n<!-- not-valid-json -->', createdAt: '2026-10-27T11:50:00.000Z' },
    ];
    assert.equal(foreignLiveClaim(malformedFresh, machine, now), true);

    // Malformed JSON stale -> false
    const malformedStale = [
        { body: '<!-- imp-claim -->\n<!-- not-valid-json -->', createdAt: '2026-10-27T10:00:00.000Z' },
    ];
    assert.equal(foreignLiveClaim(malformedStale, machine, now), false);
});

test('claimBody format and IMP_MARK.test', () => {
    const c = { machine: 'test-host', startedAt: '2026-01-01T00:00:00.000Z', heartbeatAt: '2026-01-01T00:10:00.000Z', pr: 'https://github.com/owner/repo/pull/42' };
    const body = claimBody(c);
    const lines = body.split('\n');
    assert.equal(lines[0], CLAIM_MARK);
    const meta = JSON.parse(lines[1].slice(5, -4));
    assert.deepEqual(meta, c);
    assert.match(lines[2], /Imp claim: \*\*test-host\*\*, started 2026-01-01T00:00:00.000Z, last heartbeat 2026-01-01T00:10:00.000Z, PR https:\/\/github.com\/owner\/repo\/pull\/42\./);
    assert.ok(CLAIM_MARK.test ? CLAIM_MARK.test(body) : body.startsWith(CLAIM_MARK));
});

test('claimBody without pr omits PR line', () => {
    const c = { machine: 'test-host', startedAt: '2026-01-01T00:00:00.000Z', heartbeatAt: '2026-01-01T00:10:00.000Z' };
    const body = claimBody(c);
    const lines = body.split('\n');
    assert.equal(lines[0], CLAIM_MARK);
    const meta = JSON.parse(lines[1].slice(5, -4));
    assert.deepEqual(meta, c);
    assert.match(lines[2], /Imp claim: \*\*test-host\*\*, started 2026-01-01T00:00:00.000Z, last heartbeat 2026-01-01T00:10:00.000Z\./);
    assert.ok(!lines[2].includes('PR'));
});
