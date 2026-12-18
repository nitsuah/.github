import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planUnjam, unjamHeads, unjamRecord, checksBesidesRiskGuard, UNJAM_MARK } from './bugbot-lib.mjs';
import { stackedOnBranch } from './stack.mjs';
import { riskMergeGate } from './checks.mjs';

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const stalled = { state: 'rate-limited', stalled: true };
// The state vigil#598 was stuck in: high risk, verdict `comment`, only the risk guard red.
const stuck = {
    headSha: SHA, crStatus: stalled, bugbot: { sha: SHA, verdict: 'comment', scope: 'full' }, openThreads: 0,
    checksGreen: false, otherChecksGreen: true, risk: 'high', labels: [], ackedHeads: [], ownerAcked: false,
    trustedAuthor: true, crossRepository: false, historyComplete: true,
};

test('acknowledges, then merges, a finished high-risk PR that only CodeRabbit holds', () => {
    assert.equal(planUnjam(stuck).action, 'ack');
    assert.equal(planUnjam({ ...stuck, labels: ['risk-ack'], ackedHeads: [SHA], ownerAcked: true, checksGreen: true }).action, 'merge');
});

test('medium and low risk merge without an ack once checks are green', () => {
    assert.equal(planUnjam({ ...stuck, risk: 'medium', checksGreen: true }).action, 'merge');
    assert.equal(planUnjam({ ...stuck, risk: 'medium' }).action, 'none');
});

test('takes the ack back when a new commit arrives, even while CodeRabbit is working', () => {
    const plan = planUnjam({ ...stuck, crStatus: { state: 'working', stalled: false }, labels: [{ name: 'risk-ack' }], ackedHeads: [OLD] });
    assert.equal(plan.action, 'drop-ack');
    assert.equal(planUnjam({ ...stuck, labels: ['risk-ack'], ackedHeads: [OLD], ackAddedAfterHead: true, ownerAcked: true, checksGreen: true }).action, 'merge');
});

test('holds on anything real', () => {
    const holds = {
        disabled: { enabled: false },
        'CodeRabbit working': { crStatus: { state: 'working', stalled: false } },
        'changes requested': { bugbot: { sha: SHA, verdict: 'request_changes', scope: 'full' } },
        partial: { bugbot: { sha: SHA, verdict: 'comment', scope: 'partial' } },
        'verdict for an old head': { bugbot: { sha: OLD, verdict: 'approve', scope: 'full' } },
        'open thread': { openThreads: 1 },
        'red test': { otherChecksGreen: false },
        fork: { crossRepository: true },
        'other author': { trustedAuthor: false },
        'hold label': { labels: ['hold'] },
        'person requested changes': { humanBlocks: true },
        'incomplete history': { historyComplete: false },
        conflict: { conflicting: true },
        'workflow change': { holdReason: 'CI workflow or action' },
    };
    for (const [name, change] of Object.entries(holds)) assert.equal(planUnjam({ ...stuck, ...change }).action, 'none', name);
});

test('only the kit account\'s records count', () => {
    const comments = [{ author: 'stranger', body: UNJAM_MARK(OLD) }, { author: 'Owner', body: unjamRecord({ headSha: SHA, risk: 'high', crStatus: stalled, bugbot: stuck.bugbot }) }];
    assert.deepEqual(unjamHeads(comments, ['owner']), [SHA]);
});

test('only the risk guard is set aside before the ack', () => {
    const names = ['Trusted guard / Risk guard', 'Bootstrap (untrusted) / Risk guard', 'Nitsuah Risk Guard', 'test'];
    assert.deepEqual(checksBesidesRiskGuard(names.map((name) => ({ name }))).map((c) => c.name), ['test']);
});

test('merge gate: bugbot stands in only while CodeRabbit is stalled', () => {
    const base = { risk: 'high', checksGreen: true, headSha: SHA, bugbot: stuck.bugbot, ownerAcked: true };
    assert.equal(riskMergeGate(base).ok, false);
    assert.equal(riskMergeGate({ ...base, crStalled: true }).ok, true);
    assert.equal(riskMergeGate({ ...base, crStalled: true, ownerAcked: false }).ok, false);
    assert.equal(riskMergeGate({ ...base, crStalled: true, bugbot: { ...stuck.bugbot, verdict: 'request_changes' } }).ok, false);
});

test('unjam never merges a stacked PR into its parent branch', () => {
    const ready = { ...stuck, risk: 'medium', checksGreen: true };
    assert.equal(planUnjam({ ...ready, baseRef: 'main', defaultBranch: 'main' }).action, 'merge');
    const stacked = planUnjam({ ...ready, baseRef: 'imps/split-claims-1', defaultBranch: 'main' });
    assert.equal(stacked.action, 'none');
    assert.match(stacked.reason, /stacked on imps\/split-claims-1: unjam merges only into main/);
    assert.equal(planUnjam({ ...ready, baseRef: 'imps/x', defaultBranch: '' }).action, 'merge', 'unknown default branch fails open');
    assert.equal(planUnjam({ ...ready, baseRef: 'imps/x', defaultBranch: 'main', env: { IMPS_UNJAM_STACK_GUARD: '0' } }).action, 'merge');
    assert.equal(stackedOnBranch({ baseRef: 'imps/x', defaultBranch: 'main', env: {} }), true);
});

const hold = { ...stuck, holdReason: 'CI workflow or action' };

test('a hold-class PR is acked only on a passing risk review of this head', () => {
    assert.equal(planUnjam({ ...hold, riskReview: { ok: true, sha: SHA } }).action, 'ack');
    const failed = planUnjam({ ...hold, riskReview: { ok: false, sha: SHA, reason: 'model verdict fail' } });
    assert.equal(failed.action, 'none');
    assert.match(failed.reason, /model verdict fail/);
    assert.equal(planUnjam({ ...hold, riskReview: { ok: true, sha: OLD } }).action, 'none');
    assert.match(planUnjam(hold).reason, /no risk review on the head/);
});

test('an unreadable file list stays a hard no, even with an ok review', () => {
    assert.equal(planUnjam({ ...stuck, holdReason: 'unreadable file list', riskReview: { ok: true, sha: SHA } }).action, 'none');
});

test('a PR CodeRabbit approved reaches the ack, but not the merge path', () => {
    const approved = { ...stuck, crStatus: { state: 'approved', stalled: false } };
    assert.equal(planUnjam(approved).action, 'ack');
    assert.equal(planUnjam({ ...approved, ownerAcked: true, checksGreen: true }).action, 'none');
    assert.equal(planUnjam({ ...approved, risk: 'medium', checksGreen: true }).action, 'none');
});

test('the decision record quotes the risk review and the 2026-12-12 authority', () => {
    const scan = { files: ['.github/workflows/x.yml'], findings: [] };
    const riskReview = { ok: true, sha: SHA, verdict: 'pass', itemCount: 8 };
    const text = unjamRecord({ headSha: SHA, risk: 'high', crStatus: stalled, bugbot: stuck.bugbot, riskReview, scan });
    for (const s of ['**Risk review:**', '.github/workflows/x.yml', 'rule scan: 0 findings', 'model verdict: pass', 'checklist items: 8', 'YOU OR ONE OF OUR BOTS (IDC WHICH) NEEDS TO DO THE RISK ASSESSMENTS']) assert.ok(text.includes(s), s);
    assert.ok(!unjamRecord({ headSha: SHA, risk: 'high', crStatus: stalled, bugbot: stuck.bugbot }).includes('Risk review:'));
});

test('a label whose record is for an older head is dropped on a hold-class PR, even when it was added after the head arrived', () => {
    const base = { ...stuck, labels: ['risk-ack'], headSha: 'H2', bugbot: { sha: 'H2', verdict: 'comment', scope: 'full' }, ackedHeads: ['H1'], ackAddedAfterHead: true, ownerAcked: true, checksGreen: true };
    for (const holdReason of ['CI workflow or action', 'CODEOWNERS', 'environment file', 'unreadable file list']) assert.equal(planUnjam({ ...base, holdReason }).action, 'drop-ack', holdReason);
    assert.equal(planUnjam({ ...base, holdReason: 'CI workflow or action', ackedHeads: ['H1', 'H2'] }).action, 'merge');
    assert.equal(planUnjam({ ...base, holdReason: null }).action, 'merge');
});
