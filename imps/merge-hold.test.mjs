import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergePr, HOLD_LABEL } from './merge.mjs';
import { UNJAM_HOLD_LABELS, planUnjam } from './bugbot-unjam.mjs';
import { assessPr } from './guards/demonguard.mjs';

const attempt = (view) => {
    const calls = [];
    const run = (args) => { calls.push(args); if (/\/issues\?/.test(args[1])) return { code: 0, out: '[]', err: '' }; return args[1] === 'view' ? view : { code: 0, out: '', err: '' }; };
    const res = mergePr({ run, repo: 'nitsuah/fire', pr: 7, headSha: 'abc', body: 'x', config: {}, env: {} });
    return { res, merged: calls.some((c) => c[1] === 'merge') };
};
const labels = (...names) => ({ code: 0, out: JSON.stringify({ labels: names.map((name) => ({ name })), reviews: [], isCrossRepository: false }), err: '' });

test('a PR labelled security-review is held with a reason and never merged', () => {
    const { res, merged } = attempt(labels('imp', HOLD_LABEL));
    assert.equal(merged, false);
    assert.deepEqual([res.code, res.held], [1, true]);
    assert.equal(res.err, 'held by the security-review label');
});

test('labels that cannot be read hold the PR', () => {
    for (const view of [{ code: 1, out: '', err: 'boom' }, { code: 0, out: 'not json', err: '' }]) {
        const { res, merged } = attempt(view);
        assert.equal(merged, false);
        assert.match(res.err, /could not read the PR labels and reviews/);
    }
});

test('other labels merge as before', () => {
    const { res, merged } = attempt(labels('imp', 'risk:low'));
    assert.equal(res.code, 0);
    assert.equal(merged, true);
});

test('bugbot unjam also leaves a held PR alone', () => {
    assert.ok(UNJAM_HOLD_LABELS.includes(HOLD_LABEL));
});

test('needs-human, imp:failed, hold and do-not-merge hold every merge path', () => {
    for (const name of ['needs-human', 'imp:failed', 'hold', 'do-not-merge']) assert.equal(attempt(labels(name)).res.err, `held by the ${name} label`);
});

const reviewed = (...reviews) => ({ code: 0, out: JSON.stringify({ labels: [], isCrossRepository: false, reviews: reviews.map(([login, state]) => ({ author: { login }, state })) }), err: '' });

test('a review still requesting changes holds the merge; a later comment does not lift it, an approval or dismissal does', () => {
    assert.match(attempt(reviewed(['alice', 'CHANGES_REQUESTED'], ['alice', 'COMMENTED'], ['bob', 'APPROVED'])).res.err, /requests changes/);
    for (const lift of ['APPROVED', 'DISMISSED']) assert.equal(attempt(reviewed(['alice', 'CHANGES_REQUESTED'], ['alice', lift])).merged, true);
    assert.equal(attempt({ code: 0, out: '{"labels":[]}', err: '' }).merged, false, 'reviews that were not returned are unknown');
});

test('unjam leaves a parked PR alone; only on high risk is imp:needs-human its own automatic label', () => {
    const ok = { headSha: 'h', crStatus: { state: 'silent', stalled: true }, bugbot: { sha: 'h', verdict: 'approve' }, checksGreen: true, risk: 'low', trustedAuthor: true, crossRepository: false, historyComplete: true };
    assert.equal(planUnjam(ok).action, 'merge');
    for (const name of ['needs-human', 'imp:failed', 'imp:needs-human']) assert.match(planUnjam({ ...ok, labels: [{ name }] }).reason, /held by/);
    assert.equal(planUnjam({ ...ok, risk: 'high', ownerAcked: true, labels: [{ name: 'imp:needs-human' }] }).action, 'merge');
    assert.match(planUnjam({ ...ok, risk: 'high', labels: [{ name: 'needs-human' }] }).reason, /held by/);
});

test('demonguard: an approval of an older commit, or one with no recorded commit, is not an approval of the head', () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const base = { now, createdAt: new Date(now - 3600_000).toISOString(), verdict: 'approve', checks: [{ name: 't', state: 'SUCCESS' }], trust: { ok: true, reason: 't' }, risk: 'low', headSha: 'new' };
    assert.equal(assessPr({ ...base, reviewedSha: 'new' }).action, 'merge');
    for (const reviewedSha of ['old', undefined]) assert.equal(assessPr({ ...base, reviewedSha }).action, 'rereview');
    // A re-review that keeps failing goes to a person instead of running every tick.
    assert.equal(assessPr({ ...base, reviewedSha: 'old', rereviewFailures: 2 }).action, 'rereview');
    assert.equal(assessPr({ ...base, reviewedSha: 'old', rereviewFailures: 3 }).action, 'needs-human');
});

// PMO, demonguard, bugbot, merge-sweep and imp all merge through mergePr (roles.test.mjs), so this covers each of them.
test('a fork PR, or one whose origin was not returned, is never merged', () => {
    for (const isCrossRepository of [true, undefined, null]) {
        const { res, merged } = attempt({ code: 0, out: JSON.stringify({ labels: [], reviews: [], isCrossRepository }), err: '' });
        assert.equal(merged, false);
        assert.match(res.err, /from a fork/);
    }
});

test('demonguard does not dismiss a bot block on the head itself as stale', () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const base = { now, createdAt: new Date(now - 3600_000).toISOString(), botChangesRequested: true, verdict: 'approve', reviewedSha: 'h', headSha: 'h', risk: 'low' };
    assert.equal(assessPr(base).action, 'dismiss-stale-review');
    assert.notEqual(assessPr({ ...base, botBlocksHead: true }).action, 'dismiss-stale-review');
});
