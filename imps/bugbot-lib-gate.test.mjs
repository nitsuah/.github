// review gate, sweep and stale-write guard (split from bugbot-lib.test.mjs, #583).
import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import {
    shouldDismissCodeRabbit, shouldApproveInPlace, reviewGate, sweepCandidates, alwaysEnabled, shouldReviewHead, prioritizeCandidates, isImpPr, BUGBOT_DEFAULTS, staleWriteReason,
} from './bugbot-lib.mjs';

const HEAD = 'a'.repeat(40);
const NOW = Date.parse('2026-11-21T12:00:00Z');
const minsAgo = (m) => new Date(NOW - m * 60_000).toISOString();

test('shouldDismissCodeRabbit: only when stalled, bugbot passed the head, no threads, green', () => {
    const base = { crLatestState: 'CHANGES_REQUESTED', crStatus: { state: 'rate-limited', stalled: true }, bugbot: { verdict: 'approve' }, openThreads: 0, checksGreen: true };
    assert.equal(shouldDismissCodeRabbit(base).ok, true);
    assert.equal(shouldDismissCodeRabbit({ ...base, crStatus: { state: 'reviewed', stalled: false } }).ok, false);
    assert.equal(shouldDismissCodeRabbit({ ...base, crStatus: { state: 'working', stalled: false } }).ok, false);
    assert.equal(shouldDismissCodeRabbit({ ...base, bugbot: null }).ok, false);
    assert.equal(shouldDismissCodeRabbit({ ...base, bugbot: { verdict: 'request_changes' } }).ok, false);
    assert.equal(shouldDismissCodeRabbit({ ...base, openThreads: 1 }).ok, false);
    assert.equal(shouldDismissCodeRabbit({ ...base, checksGreen: false }).ok, false);
    assert.equal(shouldDismissCodeRabbit({ ...base, crLatestState: 'APPROVED' }).ok, false);
});

test('reviewGate: CodeRabbit approval, or bugbot sign-off while CodeRabbit is stalled', () => {
    assert.equal(reviewGate({ crApprovedHead: true, checksGreen: true }).ok, true);
    assert.equal(reviewGate({ crApprovedHead: true, checksGreen: false }).ok, false);
    assert.equal(reviewGate({ crApprovedHead: true, checksGreen: true, openThreads: 2 }).ok, false);
    assert.equal(reviewGate({ crStatus: { state: 'silent', stalled: true }, bugbot: { verdict: 'comment' }, checksGreen: true }).ok, true);
    assert.equal(reviewGate({ crStatus: { state: 'silent', stalled: true }, bugbot: { verdict: 'request_changes' }, checksGreen: true }).ok, false);
    assert.equal(reviewGate({ crStatus: { state: 'silent', stalled: true }, checksGreen: true }).ok, false);
    // a working CodeRabbit is waited for; bugbot does not review alongside it
    assert.equal(reviewGate({ crStatus: { state: 'working', stalled: false }, bugbot: { verdict: 'approve' }, checksGreen: true }).ok, false);
    assert.equal(reviewGate({ bugbotApprovedHead: true, crStatus: { state: 'silent', stalled: true }, checksGreen: true }).ok, true);
    assert.equal(reviewGate({ bugbotApprovedHead: true, checksGreen: false }).ok, false);
});

test('reviewGate: a CodeRabbit review of the head that requests nothing passes (approvals disabled)', () => {
    const reviewed = { state: 'reviewed', stalled: false };
    assert.equal(reviewGate({ crStatus: reviewed, checksGreen: true }).ok, true);
    // ...but not with a thread still open, red checks, or changes requested on the head itself
    assert.equal(reviewGate({ crStatus: reviewed, checksGreen: true, openThreads: 1 }).ok, false);
    assert.equal(reviewGate({ crStatus: reviewed, checksGreen: false }).ok, false);
    assert.equal(reviewGate({ crStatus: reviewed, crBlocksHead: true, checksGreen: true }).ok, false);
    // a review of an older commit does not count: CodeRabbit is still waited for
    assert.equal(reviewGate({ crStatus: { state: 'waiting', stalled: false }, checksGreen: true }).ok, false);
});

test('sweepCandidates drops drafts, bot authors, skipped repos, forks and skip-labelled PRs', () => {
    const prs = [
        { number: 1, repository: { name: 'fire' }, author: { login: 'nitsuah' }, labels: [] },
        { number: 2, repository: { name: 'fire' }, author: { login: 'nitsuah' }, isDraft: true, labels: [] },
        { number: 3, repository: { name: 'fire' }, author: { login: 'app/dependabot' }, labels: [] },
        { number: 4, repository: { name: 'security-program' }, author: { login: 'nitsuah' }, labels: [] },
        { number: 5, repository: { name: 'vhs' }, author: { login: 'nitsuah' }, labels: [{ name: 'bugbot:skip' }] },
        { number: 6, repository: { name: 'fire' }, author: { login: 'renovate[bot]' }, labels: [] },
        { number: 7, repository: { name: 'fire' }, author: { login: 'outsider' }, isCrossRepository: true, labels: [] },
        { number: 8, repository: { name: 'fire' }, author: { login: 'dependabot[bot]' }, files: ['package-lock.json', 'yarn.lock'], labels: [] },
    ];
    assert.deepEqual(sweepCandidates(prs).map((p) => p.number), [1, 3]);
});

test('alwaysEnabled: default off; config or IMPS_BUGBOT_ALWAYS=1 is the non-default opt-in', () => {
    assert.equal(BUGBOT_DEFAULTS.always, false);
    assert.equal(BUGBOT_DEFAULTS.graceMinutes, 5);
    assert.equal(BUGBOT_DEFAULTS.pendingMaxMinutes, 10);
    assert.equal(alwaysEnabled({}), false);
    assert.equal(alwaysEnabled({ always: true }), true);
    assert.equal(alwaysEnabled({ always: false }), false);
    assert.equal(alwaysEnabled({ always: true }, { IMPS_BUGBOT_ALWAYS: '0' }), false);
    assert.equal(alwaysEnabled({}, { IMPS_BUGBOT_ALWAYS: '0' }), false);
    assert.equal(alwaysEnabled({ always: false }, { IMPS_BUGBOT_ALWAYS: '1' }), false);
    assert.equal(alwaysEnabled({}, { IMPS_BUGBOT_ALWAYS: '1' }), true);
});

test('shouldReviewHead: always mode reviews a CodeRabbit-reviewed head; fallback-only does not', () => {
    const reviewed = { state: 'reviewed', stalled: false };
    const stalled = { state: 'silent', stalled: true };
    const working = { state: 'working', stalled: false };
    assert.equal(shouldReviewHead({ bugbot: null, crStatus: reviewed, always: true }), true);
    assert.equal(shouldReviewHead({ bugbot: null, crStatus: working, always: true }), true);
    assert.equal(shouldReviewHead({ bugbot: null, crStatus: reviewed, always: false }), false);
    assert.equal(shouldReviewHead({ bugbot: null, crStatus: working, always: false }), false);
    assert.equal(shouldReviewHead({ bugbot: null, crStatus: stalled, always: false }), true);
    assert.equal(shouldReviewHead({ bugbot: { verdict: 'approve' }, crStatus: reviewed, always: true }), false);
    assert.equal(shouldReviewHead({ bugbot: null, crStatus: reviewed, always: false, force: true }), true);
});

test('prioritizeCandidates: imp PRs, then green checks, then oldest head', () => {
    const t = (mins) => minsAgo(mins);
    const prs = [
        { number: 1, labels: [], checksGreen: false, headAt: t(10) },
        { number: 2, labels: [{ name: 'imp' }], checksGreen: false, headAt: t(5) },
        { number: 3, labels: [{ name: 'imp:pr' }], checksGreen: true, headAt: t(1) },
        { number: 4, labels: [], checksGreen: true, headAt: t(30) },
        { number: 5, labels: [{ name: 'imp' }], checksGreen: true, headAt: t(20) },
    ];
    assert.deepEqual(prioritizeCandidates(prs).map((p) => p.number), [5, 3, 2, 4, 1]);
    assert.equal(isImpPr([{ name: 'imp:working' }]), true);
    assert.equal(isImpPr([{ name: 'bug' }]), false);
    const mixed = [
        { number: 1, labels: [{ name: 'imp' }], checksGreen: true, headAt: t(30), stalled: false },
        { number: 9, labels: [], checksGreen: false, headAt: t(1), stalled: true },
    ];
    assert.deepEqual(prioritizeCandidates(mixed).map((p) => p.number), [9, 1]);
});

test('shouldApproveInPlace: approve plus dismiss only on a stalled, fully approved head', () => {
    const base = { crStatus: { state: 'rate-limited', stalled: true }, bugbot: { verdict: 'approve', scope: 'full' }, openThreads: 0, checksGreen: true };
    assert.equal(shouldApproveInPlace(base).ok, true);
    assert.equal(shouldApproveInPlace({ ...base, alreadyApproved: true }).ok, false);
    assert.equal(shouldApproveInPlace({ ...base, crStatus: { state: 'working', stalled: false } }).ok, false);
    assert.equal(shouldApproveInPlace({ ...base, bugbot: { verdict: 'comment', scope: 'full' } }).ok, false);
    assert.equal(shouldApproveInPlace({ ...base, bugbot: { verdict: 'approve', scope: 'partial' } }).ok, false);
    assert.equal(shouldApproveInPlace({ ...base, openThreads: 1 }).ok, false);
    assert.equal(shouldApproveInPlace({ ...base, checksGreen: false }).ok, false);
    // reviewGate accepts the sign-off (GitHub APPROVE or a bugbot pass) while CodeRabbit is stalled
    assert.equal(reviewGate({ ...base, bugbotApprovedHead: true }).ok, true);
    assert.equal(shouldDismissCodeRabbit({ ...base, crLatestState: 'CHANGES_REQUESTED' }).ok, true);
});

test('staleWriteReason: no review, approve, dismiss or merge for a head that merged, closed or moved on (.github#516)', () => {
    assert.equal(staleWriteReason({ state: 'OPEN', headRefOid: 'ae239b9aa' }, 'ae239b9aa'), null);
    assert.equal(staleWriteReason({ state: 'MERGED', headRefOid: 'ae239b9aa' }, 'ae239b9aa'), 'PR is merged');
    assert.equal(staleWriteReason({ state: 'CLOSED', headRefOid: 'ae239b9aa' }, 'ae239b9aa'), 'PR is closed');
    assert.match(staleWriteReason({ state: 'OPEN', headRefOid: 'f00ba44cc' }, 'ae239b9aa'), /head moved to f00ba44/);
    assert.equal(staleWriteReason(null, 'ae239b9aa'), 'PR could not be re-read');
});

test('bugbot routes every head-bound write through the stale guard and merges with the agent trailer', () => {
    const src = ['./bugbot.mjs', './bugbot-head.mjs', './bugbot-review.mjs'].map((f) => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n');
    const writes = [...src.matchAll(/\bgh\(\['api', [^\n]*(?:\/reviews`, '-X', 'POST'|\/dismissals`)|\bgh\(\['pr', 'merge'/g)];
    assert.deepEqual(writes.map((m) => m[0]), [], 'no unguarded review post, dismissal or merge');
    assert.ok((src.match(/ghOnHead\(pr, pr\.headSha, \['api', `repos\/\$\{pr\.slug\}\/pulls\/\$\{pr\.number\}\/reviews`, '-X', 'POST'/g) || []).length >= 4);
    assert.match(src, /event: 'bugbot-skip-stale'/);
    assert.match(src, /mergePr\(\{ run: \(args\) => ghOnHead\(pr, pr\.headSha, args\)[^\n]*body: mergeBody/);
    assert.match(src, /mergedByAgentCommitBody\(commits, machineName\(\)\)/);
});
