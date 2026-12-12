// node --test imps/*.test.mjs   (no deps)
// Tests for pr-guard.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prGuard, closesIssue, duplicateImpPrs } from '../lib.mjs';

test('prGuard refuses a closed issue, merged branch, or open imp PR (#56)', () => {
    assert.deepEqual(prGuard({ issueState: 'CLOSED', issue: 54 }), { ok: false, reason: 'issue #54 is closed' });
    assert.deepEqual(prGuard({ issueState: 'OPEN', issue: 54, branch: 'imp/54-abc', prs: [{ headRefName: 'imp/54-abc', mergedAt: '2026-01-01', number: 10 }] }), { ok: false, reason: 'branch imp/54-abc already merged in #10' });
    assert.deepEqual(prGuard({ issueState: 'OPEN', issue: 54, branch: 'imp/54-abc', prs: [{ state: 'OPEN', headRefName: 'imp/54-xyz', number: 11, title: 'imp: fix #54' }] }), { ok: false, reason: 'issue #54 already has open imp PR #11' });
    // `gh pr list --json` returns no title/body, so any open imp/<n>- PR must refuse on its own.
    assert.deepEqual(prGuard({ issueState: 'OPEN', issue: 54, branch: 'imp/54-abc', prs: [{ state: 'OPEN', headRefName: 'imp/54-xyz', number: 12 }] }), { ok: false, reason: 'issue #54 already has open imp PR #12' });
    assert.deepEqual(prGuard({ issueState: 'OPEN', issue: 54, branch: 'imp/54-abc', prs: [{ state: 'CLOSED', headRefName: 'imp/54-old', number: 9 }] }), { ok: true });
    assert.deepEqual(prGuard({ issueState: 'OPEN', issue: 54, branch: 'imp/54-abc', prs: [] }), { ok: true });
    assert.deepEqual(prGuard({}), { ok: false, reason: 'issue #? is closed' });
});

// ── hardening (2026-10-28 assessment) ─────────────────────────────────────
test('prGuard: one PR per issue (merged imp/<n>-* branch, or a merged PR that closes it)', () => {
    const base = { issueState: 'OPEN', issue: 54, branch: 'imp/54-new' };
    assert.deepEqual(prGuard({ ...base, prs: [{ state: 'MERGED', headRefName: 'imp/54-old', mergedAt: '2026-01-01', number: 7 }] }),
        { ok: false, reason: 'issue #54 already fixed by merged PR #7' });
    assert.deepEqual(prGuard({ ...base, prs: [], mergedPrs: [{ number: 8, body: 'Fixes #54\n\n> Imp PR.' }] }),
        { ok: false, reason: 'issue #54 already fixed by merged PR #8' });
    assert.deepEqual(prGuard({ ...base, prs: [], mergedPrs: [{ number: 9, body: 'Fixes #540' }] }), { ok: true });
    assert.deepEqual(prGuard({ ...base, branch: null, prs: [] }), { ok: true }); // pre-claim: no branch yet
});

test('closesIssue matches Fixes/Closes/Resolves #n exactly', () => {
    assert.ok(closesIssue('Fixes #5', 5));
    assert.ok(closesIssue('Fixes #5\r\n\r\nrest', 5));
    // model-written prose must not count
    assert.ok(!closesIssue('### Imp summary\nThis does not resolve #5 and never fixes #5.', 5));
    assert.ok(!closesIssue('Closes #5', 5));
    assert.ok(!closesIssue('see Fixes #5 above', 5));
    assert.ok(!closesIssue('Fixes #55', 5));
    assert.ok(!closesIssue('see #5', 5));
    assert.ok(!closesIssue(undefined, 5));
});

test('duplicateImpPrs finds open imp PRs whose issue a merged imp PR fixed', () => {
    const open = [{ repo: 'a', url: 'u1', body: 'Fixes #5' }, { repo: 'a', url: 'u2', body: 'Fixes #6' }, { repo: 'b', url: 'u3', body: 'Fixes #5' }];
    const merged = [{ repo: 'a', url: 'm1', body: 'Fixes #5\n\n...' }];
    const d = duplicateImpPrs(open, merged);
    assert.deepEqual(d.map((x) => [x.pr.url, x.mergedPr.url, x.key]), [['u1', 'm1', 'a#5']]);
    assert.deepEqual(duplicateImpPrs(merged, merged), []); // a PR is not its own duplicate
    assert.deepEqual(duplicateImpPrs([{ repo: 'a', url: 'u9', body: 'Fixes #7' }], [{ repo: 'a', url: 'm9', body: 'Fixes #8\n\nThis does not resolve #7' }]), []);
});
