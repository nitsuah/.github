import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import {
    codeRabbitStatus, parseBugbotMarker, bugbotVerdictFor, rightSideLines, buildBugbotReview,
    shouldDismissCodeRabbit, shouldApproveInPlace, reviewGate, sweepCandidates, reviewsInLastDay, CR_STALL_TEXT,
    THREAD_MARK, ACCEPTED_MARK, threadsAwaitingBugbot, parseThreadJudgement, bugbotPassed,
    alwaysEnabled, shouldReviewHead, prioritizeCandidates, isDependabot, isLockfileOnly, isImpPr, BUGBOT_DEFAULTS,
    canAutoFix, patchStats, extractPatch, autofixAttempts, buildHandoffComment, parseHandoffComment, alreadyHandedBack, findingsFromThreads, HANDOFF_MARK, AUTOFIX_MAX_LINES,
    latestPassedVerdict, ownChanges, sameOwnChanges, excerptLines, citedLocations, decodeContents, diffPaths,
    splitDiff, mergeReviews, shouldSupersedePartial, REFUSED_ANCHORS_HEADING, staleWriteReason,
    settledFindings, matchesSettled,
} from './bugbot-lib.mjs';

const HEAD = 'a'.repeat(40);
const NOW = Date.parse('2026-11-21T12:00:00Z');
const minsAgo = (m) => new Date(NOW - m * 60_000).toISOString();

test('codeRabbitStatus: a CodeRabbit review of the head means it is working', () => {
    const s = codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(60), now: NOW, reviews: [{ author: 'coderabbitai[bot]', commit: HEAD, state: 'COMMENTED' }] });
    assert.equal(s.state, 'reviewed');
    assert.equal(s.stalled, false);
});

test('codeRabbitStatus: a review of an older commit does not count for the head', () => {
    const s = codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(60), now: NOW, reviews: [{ author: 'coderabbitai', commit: 'b'.repeat(40), state: 'CHANGES_REQUESTED' }] });
    assert.equal(s.state, 'silent');
    assert.equal(s.stalled, true);
});

test('codeRabbitStatus: its rate-limit notices after the head mean stalled at once', () => {
    for (const body of [
        'Review rate limited.',
        '## Review limit reached\nYou\'ve used all free OSS reviews for now.',
        '### Rate Limit Exceeded\n@nitsuah have exceeded the limit for the number of chat messages per hour.',
        '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->',
    ]) {
        const s = codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(2), now: NOW, comments: [{ author: 'coderabbitai', createdAt: minsAgo(1), body }] });
        assert.equal(s.state, 'rate-limited', body);
        assert.equal(s.stalled, true);
    }
});

test('codeRabbitStatus: a rate-limit notice from before the head push does not count', () => {
    const s = codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(3), now: NOW, comments: [{ author: 'coderabbitai', createdAt: minsAgo(30), body: 'Review rate limited.' }] });
    assert.equal(s.state, 'waiting');
    assert.equal(s.stalled, false);
});

test('codeRabbitStatus: a pending CodeRabbit check gets time, then counts as stalled', () => {
    const checks = [{ name: 'CodeRabbit', state: 'PENDING' }];
    assert.equal(codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(8), now: NOW, checks }).state, 'working');
    assert.equal(codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(15), now: NOW, checks }).state, 'silent');
});

test('codeRabbitStatus: grace period, then silent; never-present CodeRabbit is absent', () => {
    const touched = [{ author: 'coderabbitai', createdAt: minsAgo(200), body: 'Walkthrough …' }];
    assert.equal(codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(3), now: NOW, comments: touched }).state, 'waiting');
    assert.equal(codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(8), now: NOW, comments: touched }).state, 'silent');
    assert.equal(codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(25), now: NOW }).state, 'absent');
});

test('codeRabbitStatus: "already reviewed the last commit" means reviewed', () => {
    const s = codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(40), now: NOW, comments: [{ author: 'coderabbitai', createdAt: minsAgo(1), body: 'Already reviewed the last commit.' }] });
    assert.equal(s.state, 'reviewed');
});

test('CR_STALL_TEXT does not match an ordinary review', () => {
    assert.equal(CR_STALL_TEXT.test('Actionable comments posted: 3'), false);
});

test('parseBugbotMarker reads sha, verdict and scope (full by default)', () => {
    assert.deepEqual(parseBugbotMarker(`<!-- bugbot sha=${HEAD} verdict=approve -->\nbody`), { sha: HEAD, verdict: 'approve', scope: 'full' });
    assert.deepEqual(parseBugbotMarker(`<!-- bugbot sha=${HEAD} verdict=comment scope=partial -->`), { sha: HEAD, verdict: 'comment', scope: 'partial' });
    assert.equal(parseBugbotMarker('<!-- imp-review -->'), null);
});

test('bugbotVerdictFor: latest verdict for the head, only from a trusted author on the head commit', () => {
    const t = { trustedAuthors: ['nitsuah'] };
    const reviews = [
        { author: 'nitsuah', commit: HEAD, body: `<!-- bugbot sha=${HEAD} verdict=request_changes -->`, submittedAt: minsAgo(30), url: 'u1' },
        { author: 'nitsuah', commit: 'b'.repeat(40), body: `<!-- bugbot sha=${'b'.repeat(40)} verdict=approve -->`, submittedAt: minsAgo(20), url: 'u2' },
        { author: 'nitsuah', commit: HEAD, body: `<!-- bugbot sha=${HEAD} verdict=approve -->`, submittedAt: minsAgo(10), url: 'u3' },
    ];
    assert.deepEqual(bugbotVerdictFor(reviews, HEAD, t), { sha: HEAD, verdict: 'approve', scope: 'full', url: 'u3' });
    assert.equal(bugbotVerdictFor(reviews, 'c'.repeat(40), t), null);
    // a pasted marker from someone else, or a marker on a review of another commit, does not count
    const forged = [{ author: 'mallory', commit: HEAD, body: `<!-- bugbot sha=${HEAD} verdict=approve -->`, submittedAt: minsAgo(1) }];
    assert.equal(bugbotVerdictFor(forged, HEAD, t), null);
    const wrongCommit = [{ author: 'nitsuah', commit: 'b'.repeat(40), body: `<!-- bugbot sha=${HEAD} verdict=approve -->`, submittedAt: minsAgo(1) }];
    assert.equal(bugbotVerdictFor(wrongCommit, HEAD, t), null);
    assert.equal(bugbotVerdictFor(reviews, HEAD), null, 'no trusted authors means nothing counts');
});

test('a partial (truncated) bugbot review never passes the gate or lifts CodeRabbit', () => {
    const stalled = { state: 'silent', stalled: true };
    const partial = { verdict: 'approve', scope: 'partial' };
    assert.equal(bugbotPassed(partial), false);
    assert.equal(reviewGate({ crStatus: stalled, bugbot: partial, checksGreen: true }).ok, false);
    assert.equal(shouldDismissCodeRabbit({ crLatestState: 'CHANGES_REQUESTED', crStatus: stalled, bugbot: partial, checksGreen: true }).ok, false);
    const out = buildBugbotReview({ verdict: 'approve', findings: [] }, { diff: DIFF, headSha: HEAD, partial: true });
    assert.equal(out.statusState, 'failure');
    assert.match(out.body, /scope=partial/);
});

test('codeRabbitStatus: rate-limit text stalls immediately, even with a pending check', () => {
    const s = codeRabbitStatus({
        headSha: HEAD, headAt: minsAgo(1), now: NOW,
        checks: [{ name: 'CodeRabbit', state: 'PENDING' }],
        comments: [{ author: 'coderabbitai', createdAt: minsAgo(1), body: 'Rate Limit Exceeded: exceeded the limit for the number of chat messages' }],
    });
    assert.equal(s.state, 'rate-limited');
    assert.equal(s.stalled, true);
});

test('codeRabbitStatus: CHANGES_REQUESTED on an older head stalls after grace, not before', () => {
    const reviews = [{ author: 'coderabbitai', commit: 'b'.repeat(40), state: 'CHANGES_REQUESTED' }];
    const early = codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(3), now: NOW, reviews });
    assert.equal(early.state, 'waiting');
    assert.equal(early.stalled, false);
    const late = codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(8), now: NOW, reviews });
    assert.equal(late.state, 'silent');
    assert.equal(late.stalled, true);
    assert.match(late.reason, /older head/);
});

test('rightSideLines: hunk content starting with +++ is not a file header', () => {
    const diff = ['diff --git a/doc.md b/doc.md', '--- a/doc.md', '+++ b/doc.md', '@@ -1,1 +1,3 @@', ' title', '+++ heading', '+text'].join('\n');
    assert.deepEqual([...rightSideLines(diff).get('doc.md')], [1, 2, 3]);
    assert.equal(rightSideLines(diff).has('heading'), false);
});

const DIFF = [
    'diff --git a/src/a.js b/src/a.js',
    'index 1..2 100644',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -10,3 +10,4 @@ function x() {',
    ' keep10',
    '-old11',
    '+new11',
    '+new12',
    ' keep13',
    '\\ No newline at end of file',
    'diff --git a/gone.js b/gone.js',
    '--- a/gone.js',
    '+++ /dev/null',
    '@@ -1,1 +0,0 @@',
    '-x',
].join('\n');

test('rightSideLines maps the new-side lines of each hunk and skips deleted files', () => {
    const m = rightSideLines(DIFF);
    assert.deepEqual([...m.get('src/a.js')], [10, 11, 12, 13]);
    assert.equal(m.has('gone.js'), false);
});

test('rightSideLines handles several hunks, context-only hunks and new files', () => {
    const diff = [
        'diff --git a/m.js b/m.js', '--- a/m.js', '+++ b/m.js',
        '@@ -1,2 +1,2 @@', ' a', ' b',
        '@@ -20,3 +20,4 @@', ' c', '-d', '+e', '+f', ' g',
        'diff --git a/new.js b/new.js', 'new file mode 100644', '--- /dev/null', '+++ b/new.js',
        '@@ -0,0 +1,2 @@', '+x', '+y',
    ].join('\n');
    const m = rightSideLines(diff);
    assert.deepEqual([...m.get('m.js')], [1, 2, 20, 21, 22, 23]);
    assert.deepEqual([...m.get('new.js')], [1, 2]);
});

test('buildBugbotReview: inline threads only on diff lines, no imp- marker, nits summarised', () => {
    const rv = {
        verdict: 'request_changes', summary: 'S',
        findings: [
            { severity: 'major', file: 'src/a.js', line: 11, title: 'Off by one', detail: 'D1' },
            { severity: 'minor', file: 'src/a.js', line: 99, title: 'Outside diff', detail: 'D2' },
            { severity: 'nit', file: 'src/a.js', line: 12, title: 'Naming', detail: '' },
        ],
    };
    const out = buildBugbotReview(rv, { diff: DIFF, headSha: HEAD, reason: 'rate-limited' });
    assert.equal(out.comments.length, 1);
    assert.deepEqual({ path: out.comments[0].path, line: out.comments[0].line, side: out.comments[0].side }, { path: 'src/a.js', line: 11, side: 'RIGHT' });
    assert.doesNotMatch(out.comments[0].body, /<!-- imp-/);
    assert.match(out.body, new RegExp(`<!-- bugbot sha=${HEAD} verdict=request_changes scope=full -->`));
    assert.match(out.body, /Outside diff/);
    assert.match(out.body, /Nits: Naming/);
    assert.equal(out.statusState, 'failure');
    assert.equal(buildBugbotReview({ verdict: 'approve', findings: [] }, { diff: DIFF, headSha: HEAD }).statusState, 'success');
});

test('inline comments carry the bugbot thread mark', () => {
    const out = buildBugbotReview({ verdict: 'comment', findings: [{ severity: 'minor', file: 'src/a.js', line: 12, title: 'T', detail: 'D' }] }, { diff: DIFF, headSha: HEAD });
    assert.match(out.comments[0].body, new RegExp(THREAD_MARK));
});

test('threadsAwaitingBugbot: only open bugbot threads where someone replied last', () => {
    const mine = { body: `${THREAD_MARK}\n**major** · X` };
    const threads = [
        { id: 'waiting', isResolved: false, comments: [mine, { body: '<!-- imp-fix -->\n**Pushing back:** covered by test Y' }] },
        { id: 'answered', isResolved: false, comments: [mine, { body: 'reply' }, { body: `${THREAD_MARK}\nStill applies.` }] },
        { id: 'fresh', isResolved: false, comments: [mine] },
        { id: 'resolved', isResolved: true, comments: [mine, { body: 'fixed' }] },
        { id: 'coderabbit', isResolved: false, comments: [{ body: 'CodeRabbit finding' }, { body: 'reply' }] },
    ];
    assert.deepEqual(threadsAwaitingBugbot(threads).map((t) => t.id), ['waiting']);
});

test('parseThreadJudgement reads accept/keep and rejects anything else', () => {
    assert.deepEqual(parseThreadJudgement('ok\n```json\n{"decision":"accept","reply":"Right, the test covers it."}\n```'), { decision: 'accept', reply: 'Right, the test covers it.' });
    assert.equal(parseThreadJudgement('```json\n{"decision":"keep"}\n```').decision, 'keep');
    assert.ok(parseThreadJudgement('```json\n{"decision":"maybe"}\n```').error);
    assert.ok(parseThreadJudgement('no block').error);
    assert.equal(parseThreadJudgement('Looks fixed. {"decision":"accept","reply":"ok"}').decision, 'accept', 'bare object');
});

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

test('canAutoFix: refuses forks, the default branch, oversize patches, outside files, and caps', () => {
    const finding = { severity: 'blocker', file: 'src/a.js', line: 10, title: 'bug' };
    const base = { findings: [finding], prPaths: ['src/a.js'] };
    assert.equal(canAutoFix(base).ok, true);
    assert.equal(canAutoFix({ ...base, fork: true }).reason, 'fork');
    assert.equal(canAutoFix({ ...base, isDefaultBranch: true }).reason, 'default branch');
    assert.equal(canAutoFix({ ...base, attemptsThisHead: 1 }).reason, 'already tried this head');
    assert.equal(canAutoFix({ ...base, attemptsToday: 2 }).ok, false);
    assert.equal(canAutoFix({ ...base, findings: [{ ...finding, file: 'src/b.js' }] }).reason, 'finding is outside the PR diff');
    const small = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1,2 @@\n keep\n+new\n';
    assert.equal(canAutoFix({ ...base, patch: small }).ok, true);
    assert.equal(canAutoFix({ ...base, patch: '' }).reason, 'empty patch');
    const big = 'diff --git a/src/a.js b/src/a.js\n+++ b/src/a.js\n' + Array.from({ length: 31 }, (_, i) => `+L${i}`).join('\n') + '\n';
    assert.equal(canAutoFix({ ...base, patch: big }).ok, false);
    assert.equal(canAutoFix({ ...base, patch: 'diff --git a/src/b.js b/src/b.js\n+++ b/src/b.js\n+x\n' }).reason, 'patch touches a file outside the PR');
    assert.equal(canAutoFix({ ...base, findings: [{ severity: 'minor', file: 'src/a.js' }] }).reason, 'no blocking findings');
    assert.equal(AUTOFIX_MAX_LINES, 30);
    assert.deepEqual(patchStats(small).files, ['src/a.js']);
    assert.equal(patchStats(small).lines, 1);
    assert.match(extractPatch('intro\n```diff\n' + small + '```\n'), /diff --git a\/src\/a\.js/);
});

test('canAutoFix: blocks findings on template sources', () => {
    const finding = { severity: 'blocker', file: 'templates/.github/workflows/x.yml', line: 10, title: 'bug' };
    const base = { findings: [finding], prPaths: ['templates/.github/workflows/x.yml', 'src/a.js'] };
    const out = canAutoFix(base);
    assert.equal(out.ok, false);
    assert.match(out.reason, /template/);
});

test('canAutoFix: blocks patch touching template sources', () => {
    const finding = { severity: 'blocker', file: 'templates/a.md', line: 10, title: 'bug' };
    const base = { findings: [finding], prPaths: ['templates/a.md', 'src/a.js'] };
    const patch = 'diff --git a/templates/a.md b/templates/a.md\n--- a/templates/a.md\n+++ b/templates/a.md\n@@ -1 +1,2 @@\n keep\n+new\n';
    const out = canAutoFix({ ...base, patch });
    assert.equal(out.ok, false);
    assert.match(out.reason, /template/);
});

test('canAutoFix: allows normal source file with patch', () => {
    const finding = { severity: 'blocker', file: 'src/a.js', line: 10, title: 'bug' };
    const base = { findings: [finding], prPaths: ['src/a.js'] };
    const patch = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1,2 +1,4 @@\n keep\n+new1\n+new2\n+new3\n';
    const out = canAutoFix({ ...base, patch });
    assert.equal(out.ok, true);
});

test('matchesSettled drops a reworded repeat on the same file from findings list', () => {
    const pushback = { path: '.github/workflows/deploy.yml', isResolved: true, comments: [
        { body: `${THREAD_MARK}\n**blocker** · Invalid concurrency option 'queue: max'\n\nwhy` },
        { body: '<!-- imp-reply -->\nNot a bug: queue is documented.' },
        { body: `${THREAD_MARK}${ACCEPTED_MARK}\n**Resolved:** ok` },
    ] };
    const settled = settledFindings([pushback]);
    const findings = [
        { severity: 'blocker', file: '.github/workflows/deploy.yml', line: 47, title: "Invalid concurrency option 'queue: max'", detail: '' },
        { severity: 'minor', file: '.github/workflows/deploy.yml', line: 85, title: 'Smoke check retries 10 times', detail: '' },
    ];
    const open = findings.filter((f) => !matchesSettled(f, settled));
    assert.equal(open.length, 1);
    assert.equal(open[0].title, 'Smoke check retries 10 times');
});

test('autofixAttempts counts this head and this PR today, ignoring dry-run', () => {
    const ev = [
        { event: 'bugbot-autofix-attempt', pr: 'p1', sha: HEAD, at: minsAgo(60) },
        { event: 'bugbot-autofix-attempt', pr: 'p1', sha: 'b'.repeat(40), at: minsAgo(30) },
        { event: 'bugbot-autofix-attempt', pr: 'p1', sha: HEAD, at: minsAgo(10), dryRun: true },
        { event: 'bugbot-autofix-attempt', pr: 'p2', sha: HEAD, at: minsAgo(10) },
        { event: 'bugbot-review', pr: 'p1', sha: HEAD, at: minsAgo(5) },
    ];
    assert.deepEqual(autofixAttempts(ev, 'p1', HEAD, NOW), { today: 2, thisHead: 1 });
});

test('hand-back comment is machine-readable and once per head', () => {
    const findings = [{ severity: 'major', file: 'src/a.js', line: 12, title: 'off-by-one', quote: 'n + 1', detail: 'wraps', fix: 'use n - 1' }];
    const body = buildHandoffComment({ sha: HEAD, findings, autoFixReason: 'fork', isImp: true });
    assert.match(body, new RegExp(HANDOFF_MARK));
    const parsed = parseHandoffComment(body);
    assert.equal(parsed.sha, HEAD);
    assert.equal(parsed.findings[0].file, 'src/a.js');
    assert.equal(parsed.findings[0].line, 12);
    assert.equal(parsed.findings[0].fix.includes('n - 1'), true);
    assert.equal(alreadyHandedBack([{ body }], HEAD), true);
    assert.equal(alreadyHandedBack([{ body }], 'c'.repeat(40)), false);
    const threads = [{ isResolved: false, path: 'src/a.js', line: 12, comments: [{ body: '<!-- bugbot-thread -->\n**major** · off-by-one\n\nwraps' }] }];
    assert.deepEqual(findingsFromThreads(threads).map((f) => f.title), ['off-by-one']);
});

test('isLockfileOnly: known lockfiles only; empty or mixed lists are not skipped', () => {
    assert.equal(isDependabot('app/dependabot'), true);
    assert.equal(isDependabot('dependabot[bot]'), true);
    assert.equal(isDependabot('nitsuah'), false);
    assert.equal(isLockfileOnly(['package-lock.json', 'yarn.lock']), true);
    assert.equal(isLockfileOnly(['pnpm-lock.yaml']), true);
    assert.equal(isLockfileOnly(['src/index.js', 'package-lock.json']), false);
    assert.equal(isLockfileOnly([]), false);
    assert.equal(isLockfileOnly([{ filename: 'Cargo.lock' }]), true);
});

test('reviewsInLastDay counts only this PR in the last 24 h', () => {
    const ev = [
        { event: 'bugbot-review', pr: 'p1', at: minsAgo(60) },
        { event: 'bugbot-review', pr: 'p1', at: minsAgo(25 * 60) },
        { event: 'bugbot-review', pr: 'p2', at: minsAgo(60) },
        { event: 'bugbot-skip', pr: 'p1', at: minsAgo(10) },
        { event: 'bugbot-review', pr: 'p1', at: minsAgo(5), dryRun: true },
    ];
    assert.equal(reviewsInLastDay(ev, 'p1', NOW), 1);
});

test('acceptedButOpen finds bugbot threads it accepted that are still unresolved', async () => {
    const { acceptedButOpen, ACCEPTED_MARK } = await import('./bugbot-lib.mjs');
    const mine = { body: `${THREAD_MARK}\n**major** · X` };
    const threads = [
        { id: 'stuck', isResolved: false, comments: [mine, { body: 'pushback' }, { body: `${THREAD_MARK}${ACCEPTED_MARK}\n**Resolved:** ok` }] },
        { id: 'kept', isResolved: false, comments: [mine, { body: 'pushback' }, { body: `${THREAD_MARK}\n**Still open:** no` }] },
        { id: 'done', isResolved: true, comments: [mine, { body: 'x' }, { body: `${THREAD_MARK}${ACCEPTED_MARK}` }] },
    ];
    assert.deepEqual(acceptedButOpen(threads).map((t) => t.id), ['stuck']);
});

test('headArrival takes the later of the commit date and first sighting', async () => {
    const { headArrival } = await import('./bugbot-lib.mjs');
    assert.equal(headArrival({ committedAt: minsAgo(120), firstSeenAt: minsAgo(3) }), minsAgo(3), 'old commit pushed now gets the grace period');
    assert.equal(headArrival({ committedAt: minsAgo(5), firstSeenAt: minsAgo(10) }), minsAgo(5));
});

test('canClearVerdict: only request_changes, full scope, every bugbot thread answered, no unplaced blocker/major', async () => {
    const { canClearVerdict } = await import('./bugbot-lib.mjs');
    assert.equal(canClearVerdict({ verdict: 'request_changes', openBugbotThreads: 0, reviewBody: 'all inline' }), true);
    assert.equal(canClearVerdict({ verdict: 'request_changes', openBugbotThreads: 1 }), false);
    assert.equal(canClearVerdict({ verdict: 'request_changes', scope: 'partial' }), false);
    assert.equal(canClearVerdict({ verdict: 'comment' }), false);
    const unplaced = 'x\n**Findings outside the diff lines:**\n\n| | Finding | Where |\n| --- | --- | --- |\n| **major** | Bad | `a.js:9` |';
    assert.equal(canClearVerdict({ verdict: 'request_changes', reviewBody: unplaced }), false);
    assert.equal(canClearVerdict({ verdict: 'request_changes', reviewBody: unplaced.replace('**major**', '**minor**') }), true);
});

test('shouldAskCodeRabbitApproval: once per head, only when CodeRabbit reviewed it and nothing is open', async () => {
    const { shouldAskCodeRabbitApproval, APPROVE_ASK_MARK } = await import('./bugbot-lib.mjs');
    const base = { crStatus: { state: 'reviewed' }, crLatestState: 'CHANGES_REQUESTED', openThreads: 0, checksGreen: true, headSha: HEAD, comments: [], historyComplete: true };
    // the default is conservative: a caller that omits historyComplete never triggers a second ask
    const { historyComplete: _h, ...noHistory } = base;
    assert.equal(shouldAskCodeRabbitApproval(noHistory).ok, false);
    assert.equal(shouldAskCodeRabbitApproval(base).ok, true);
    assert.equal(shouldAskCodeRabbitApproval({ ...base, comments: [{ body: `@coderabbitai approve\n\n${APPROVE_ASK_MARK(HEAD)}` }] }).ok, false, 'asked already');
    assert.equal(shouldAskCodeRabbitApproval({ ...base, comments: [{ body: APPROVE_ASK_MARK('b'.repeat(40)) }] }).ok, true, 'an ask for an older head does not count');
    assert.equal(shouldAskCodeRabbitApproval({ ...base, crStatus: { state: 'silent' } }).ok, false);
    assert.equal(shouldAskCodeRabbitApproval({ ...base, crLatestState: 'APPROVED' }).ok, false);
    assert.equal(shouldAskCodeRabbitApproval({ ...base, openThreads: 1 }).ok, false);
    assert.equal(shouldAskCodeRabbitApproval({ ...base, checksGreen: false }).ok, false);
    assert.equal(shouldAskCodeRabbitApproval({ ...base, isImpPr: true }).ok, false);
    // more than one page of comments and no marker in the page read: do not risk a second ask
    assert.equal(shouldAskCodeRabbitApproval({ ...base, historyComplete: false }).ok, false);
});

// ── Carry-over across base-branch merges ──────────────────────────────────

const OLD = 'b'.repeat(40);
const marker = (sha, verdict, scope = 'full') => `<!-- bugbot sha=${sha} verdict=${verdict} scope=${scope} -->`;

test('latestPassedVerdict: latest trusted passing verdict on any commit, else null', () => {
    const t = { trustedAuthors: ['bot'] };
    const reviews = [
        { author: 'bot', commit: OLD, submittedAt: minsAgo(30), body: marker(OLD, 'approve'), url: 'u1' },
        { author: 'mallory', commit: HEAD, submittedAt: minsAgo(20), body: marker(HEAD, 'approve'), url: 'u2' },
        { author: 'bot', commit: OLD, submittedAt: minsAgo(10), body: marker(HEAD, 'approve'), url: 'u3' },
    ];
    // u2 is untrusted; u3's marker names a commit other than the one it was posted on.
    assert.deepEqual(latestPassedVerdict(reviews, t), { sha: OLD, verdict: 'approve', scope: 'full', url: 'u1' });
    const failing = [...reviews, { author: 'bot', commit: OLD, submittedAt: minsAgo(5), body: marker(OLD, 'request_changes'), url: 'u4' }];
    assert.equal(latestPassedVerdict(failing, t), null, 'a later request_changes is the latest word');
    assert.equal(latestPassedVerdict([{ author: 'bot', commit: OLD, submittedAt: minsAgo(1), body: marker(OLD, 'approve', 'partial') }], t), null);
});

test('ownChanges/sameOwnChanges: same edits against a moved base compare equal', () => {
    const before = ownChanges([{ filename: 'a.js', status: 'modified', patch: '@@ -10,3 +10,4 @@\n ctx\n-old\n+new\n+added' }]);
    const after = ownChanges([{ filename: 'a.js', status: 'modified', patch: '@@ -40,3 +40,4 @@\n other ctx\n-old\n+new\n+added' }]);
    assert.ok(sameOwnChanges(before, after));
    const edited = ownChanges([{ filename: 'a.js', status: 'modified', patch: '@@ -40,3 +40,4 @@\n-old\n+new\n+changed during the merge' }]);
    assert.equal(sameOwnChanges(before, edited), false, 'a merge that alters the PR lines does not carry');
    const extra = ownChanges([...[{ filename: 'a.js', status: 'modified', patch: '-old\n+new\n+added' }], { filename: 'b.js', status: 'added', patch: '+x' }]);
    assert.equal(sameOwnChanges(before, extra), false, 'a new file does not carry');
});

test('ownChanges: fails closed on a missing patch or a possibly truncated file list', () => {
    assert.equal(ownChanges([{ filename: 'big.js', status: 'modified', changes: 5000 }]), null);
    assert.equal(ownChanges(Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, status: 'modified', patch: '+x' }))), null);
    assert.equal(sameOwnChanges(null, null), false);
});

// ── Judge context ─────────────────────────────────────────────────────────

test('excerptLines: numbered window around a line, clamped to the file', () => {
    const text = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n');
    const ex = excerptLines(text, 140, 2).split('\n');
    assert.deepEqual(ex, ['138  line 138', '139  line 139', '140  line 140', '141  line 141', '142  line 142']);
    assert.equal(excerptLines('a\nb', null, 5), '1  a\n2  b');
});

test('citedLocations: repo paths with a line, deduped, no URLs or escapes', () => {
    const reply = 'On main, `app/lib/db.js:140` already checks it (see app/lib/db.js:140 and tests/unit/rotate.test.mjs:12). '
        + 'Not https://example.com/x.js:9, not ../secret.txt:1, not /etc/passwd.txt:2.';
    assert.deepEqual(citedLocations(reply), [
        { path: 'app/lib/db.js', line: 140 },
        { path: 'tests/unit/rotate.test.mjs', line: 12 },
    ]);
    assert.equal(citedLocations('a.js:1 b.js:2 c.js:3 d.js:4').length, 3);
});

test('citedLocations: a backticked path with no line is cited from the top, after path:line ones', () => {
    // nitsuah/.github#438: the fix was a new test file named in the reply, not the thread's file.
    const reply = 'Fixed: added `claude/install.test.ps1` covering it; see `lib/x.js:9`, `lib/x.js` and `../etc/passwd.txt`.';
    assert.deepEqual(citedLocations(reply), [
        { path: 'lib/x.js', line: 9 },
        { path: 'claude/install.test.ps1', line: null },
    ]);
    assert.deepEqual(citedLocations('`./a.md` and `b.md`', 1), [{ path: 'a.md', line: null }]);
    assert.deepEqual(citedLocations('a.js:1 b.js:2 c.js:3 `d.js`'), citedLocations('a.js:1 b.js:2 c.js:3'));
});

test('citedLocations: a known changed path named without backticks counts, but only as a whole path', () => {
    const known = ['claude/install.test.ps1', 'a.js', 'imps/bugbot.mjs'];
    assert.deepEqual(citedLocations('Added claude/install.test.ps1. Also see data.js and imps/bugbot.mjs.bak.', 3, { known }), [
        { path: 'claude/install.test.ps1', line: null },
    ]);
    // A backticked mention and a known one for the same file are one location.
    assert.deepEqual(citedLocations('see `a.js` (a.js)', 3, { known }), [{ path: 'a.js', line: null }]);
    assert.deepEqual(citedLocations('no files here', 3, { known: ['', 'x.js'] }), []);
});

test('diffPaths: the b/ path of every file in a unified diff', () => {
    const diff = 'diff --git a/imps/x.mjs b/imps/x.mjs\n--- a/imps/x.mjs\n+++ b/imps/x.mjs\n@@ -1 +1 @@\n-a\n+b\n'
        + 'diff --git a/old.md b/docs/new.md\nsimilarity index 90%\n'
        + 'diff --git a/claude/install.test.ps1 b/claude/install.test.ps1\nnew file mode 100644\n';
    assert.deepEqual(diffPaths(diff), ['imps/x.mjs', 'docs/new.md', 'claude/install.test.ps1']);
    assert.deepEqual(diffPaths(''), []);
});

test('ownChanges: lines that start with ++ or -- are content, not headers', () => {
    const a = ownChanges([{ filename: 'c.js', status: 'modified', patch: '@@ -1 +1,2 @@\n-reset();\n+++attempts;\n+++failures;' }]);
    const b = ownChanges([{ filename: 'c.js', status: 'modified', patch: '@@ -1 +1,2 @@\n-reset();\n+++attempts;\n+--failures;' }]);
    assert.equal(sameOwnChanges(a, b), false);
});

test('ownChanges: a patchless modified or added file fails closed; a removal compares by status', () => {
    assert.equal(ownChanges([{ filename: 'logo.png', status: 'modified', changes: 0 }]), null);
    assert.equal(ownChanges([{ filename: 'logo.png', status: 'added', changes: 0 }]), null);
    const removed = ownChanges([{ filename: 'old.bin', status: 'removed', changes: 0 }]);
    assert.ok(sameOwnChanges(removed, ownChanges([{ filename: 'old.bin', status: 'removed', changes: 0 }])));
});

test('citedLocations: a leading ./ is the same location', () => {
    assert.deepEqual(citedLocations('see ./src/check.js:140 and src/check.js:140'), [{ path: 'src/check.js', line: 140 }]);
});

test('decodeContents: keeps leading blank lines so line numbers stay exact', () => {
    const text = '\n\nconst x = 1;\n';
    const json = JSON.stringify({ type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') });
    assert.equal(decodeContents(json), text);
    assert.equal(excerptLines(decodeContents(json), 3, 0), '3  const x = 1;');
    assert.equal(decodeContents(JSON.stringify({ type: 'file', encoding: 'none', content: '' })), null, 'too large for the contents API');
    assert.equal(decodeContents(JSON.stringify({ type: 'dir' })), null);
    assert.equal(decodeContents('not json'), null);
});

// ── settled findings ──
{
    const { settledFindings, withoutSettled, matchesSettled, THREAD_MARK: TM, ACCEPTED_MARK: AM } = await import('./bugbot-lib.mjs');
    const thread = (path, title, answer, judged = `${TM}${AM}\n**Resolved:** ok`) => ({
        path, isResolved: true,
        comments: [{ body: `${TM}\n**blocker** · ${title}\n\nwhy` }, { body: answer }, { body: judged }],
    });
    const pushback = thread('.github/workflows/deploy.yml', "Invalid concurrency option 'queue: max'", '<!-- imp-reply -->\nNot a bug: queue is documented.');
    const fixed = thread('src/a.js', 'Null check missing', '<!-- imp-reply -->\nFixed in abc123.');
    const kept = thread('src/b.js', 'Leaks handle', 'Not a bug', `${TM}\n**Still open:** no`);

    test('settledFindings: accepted pushbacks only, not fixes or kept threads', () => {
        const s = settledFindings([pushback, fixed, kept, { path: 'x', comments: [{ body: 'human' }] }]);
        assert.equal(s.length, 1);
        assert.equal(s[0].path, '.github/workflows/deploy.yml');
        assert.match(s[0].title, /queue: max/);
        assert.match(s[0].reply, /^Not a bug/);
    });

    test('settledFindings: resolved thread with non-fix reply and no bugbot after is settled', () => {
        const resolved = { path: 'deploy.yml', isResolved: true, comments: [
            { body: `${TM}\n**blocker** · Invalid case pattern\n\nwhy` },
            { body: 'Not changed: case * matches /' },
        ] };
        const s = settledFindings([resolved]);
        assert.equal(s.length, 1);
        assert.equal(s[0].path, 'deploy.yml');
        assert.match(s[0].reply, /^Not changed/);
    });

    test('settledFindings: resolved:false is not settled', () => {
        const notResolved = { path: 'deploy.yml', isResolved: false, comments: [
            { body: `${TM}\n**blocker** · Invalid case pattern\n\nwhy` },
            { body: 'Not changed: case * matches /' },
        ] };
        assert.equal(settledFindings([notResolved]).length, 0);
    });

    test('settledFindings: last reply is a fix is not settled', () => {
        const fixedThread = { path: 'deploy.yml', isResolved: true, comments: [
            { body: `${TM}\n**blocker** · Invalid case pattern\n\nwhy` },
            { body: 'Fixed in abc123.' },
        ] };
        assert.equal(settledFindings([fixedThread]).length, 0);
    });

    test('settledFindings: last comment is bugbot (THREAD_MARK) is not settled', () => {
        const bugbotReplied = { path: 'deploy.yml', isResolved: true, comments: [
            { body: `${TM}\n**blocker** · Invalid case pattern\n\nwhy` },
            { body: 'Not changed: case * matches /' },
            { body: `${TM}\n**Still open:** no` },
        ] };
        assert.equal(settledFindings([bugbotReplied]).length, 0);
    });

    test('settledFindings: kept thread (bugbot Still open after answer) is not settled', () => {
        assert.equal(settledFindings([kept]).length, 0);
    });

    test('withoutSettled drops a reworded repeat on the same file and recomputes the verdict', () => {
        const s = settledFindings([pushback]);
        const rv = { verdict: 'request_changes', counts: { blocker: 1, major: 0, minor: 1, nit: 0 }, findings: [
            { severity: 'blocker', file: '.github/workflows/deploy.yml', line: 47, title: "Invalid concurrency option 'queue: max'", detail: '' },
            { severity: 'minor', file: '.github/workflows/deploy.yml', line: 85, title: 'Smoke check retries 10 times', detail: '' },
        ] };
        const out = withoutSettled(rv, s);
        assert.equal(out.dropped.length, 1);
        assert.equal(out.rv.verdict, 'comment');
        assert.deepEqual(out.rv.counts, { blocker: 0, major: 0, minor: 1, nit: 0 });
    });

    test('matchesSettled ignores other files and unrelated titles', () => {
        const s = settledFindings([pushback]);
        assert.equal(matchesSettled({ file: 'other.yml', title: "Invalid concurrency option 'queue: max'" }, s), null);
        assert.equal(matchesSettled({ file: '.github/workflows/deploy.yml', title: 'Secret printed to the log' }, s), null);
    });

    test('withoutSettled is a no-op with nothing settled', () => {
        const rv = { verdict: 'approve', findings: [] };
        assert.equal(withoutSettled(rv, []).rv, rv);
    });
}

// ── evidence rule ──
{
    const { requireEvidence, diffLineSet } = await import('./bugbot-lib.mjs');
    const diff = ['diff --git a/w.yml b/w.yml', '--- a/w.yml', '+++ b/w.yml', '@@ -1,2 +1,3 @@', ' concurrency:', '+  queue: max', '+  run: rm -rf "$DIR"'].join('\n');
    const f = (severity, title, quote, detail = '') => ({ severity, file: 'w.yml', line: 2, title, quote, detail });

    test('diffLineSet keeps added and context lines, not headers', () => {
        const s = diffLineSet(diff);
        assert.ok(s.has('queue: max'));
        assert.ok(s.has('concurrency:'));
        assert.ok(![...s].some((l) => l.includes('w.yml')));
    });

    test('requireEvidence keeps a quoted, concrete blocker', () => {
        const rv = { verdict: 'request_changes', findings: [f('blocker', 'Deletes the wrong directory when DIR is empty', 'run: rm -rf "$DIR"')] };
        const out = requireEvidence(rv, diff);
        assert.equal(out.downgraded.length, 0);
        assert.equal(out.rv.verdict, 'request_changes');
    });

    test('requireEvidence downgrades a blocker with no or a made-up quote', () => {
        for (const q of ['', 'queue: forever']) {
            const out = requireEvidence({ verdict: 'request_changes', findings: [f('major', 'Something breaks', q)] }, diff);
            assert.equal(out.rv.findings[0].severity, 'minor');
            assert.equal(out.rv.verdict, 'comment');
            assert.match(out.downgraded[0].why, /no quoted/);
        }
    });

    test('requireEvidence downgrades an existence claim even when quoted', () => {
        const out = requireEvidence({ verdict: 'request_changes', findings: [f('blocker', "Invalid concurrency option 'queue: max'", '+  queue: max')] }, diff);
        assert.equal(out.rv.findings[0].severity, 'minor');
        assert.match(out.downgraded[0].why, /existence claim/);
        assert.match(out.rv.findings[0].detail, /Downgraded from blocker/);
    });

    test('requireEvidence leaves minors and nits alone', () => {
        const rv = { verdict: 'comment', findings: [f('minor', 'x', ''), f('nit', 'y', '')] };
        assert.equal(requireEvidence(rv, diff).rv, rv);
    });
}

// ── forced re-review of a comment verdict ──
{
    const { canRerollVerdict, REROLL_MARK, REFUSED_ANCHORS_HEADING, buildBugbotReview: build, bugbotVerdictFor: verdictFor, THREAD_MARK: TM, ACCEPTED_MARK: AM } = await import('./bugbot-lib.mjs');
    const sha = 'c'.repeat(40);
    const diff = ['diff --git a/s.json b/s.json', '--- a/s.json', '+++ b/s.json', '@@ -1 +1,2 @@', ' {', '+  "a": 1'].join('\n');
    const finding = { severity: 'minor', file: 's.json', line: 2, title: 'Missing visual flag', detail: 'why' };
    const reviewOf = (findings, opts = {}, id = 1) => ({
        id, url: `u${id}`, author: 'nitsuah', commit: sha, submittedAt: `2026-11-27T1${id}:00:00Z`,
        body: build({ verdict: 'comment', summary: 'One catalog gap.', findings }, { diff, headSha: sha, reason: 'forced', ...opts }).body,
    });
    const thread = ({ reply = 'This entry is intentional.', judged = `${TM}${AM}\n**Resolved:** ok`, judge = 'nitsuah', reviewId = 1, isResolved = true } = {}) => ({
        path: 's.json', isResolved,
        comments: [
            { author: 'nitsuah', reviewId, body: `${TM}\n**minor** · Missing visual flag\n\nwhy` },
            { author: 'nitsuah', body: reply },
            { author: judge, body: judged },
        ],
    });
    const check = ({ reviews = [reviewOf([finding])], threads = [thread()], historyComplete = true, bugbot } = {}) =>
        canRerollVerdict({ bugbot: bugbot || verdictFor(reviews, sha, { trustedAuthors: ['nitsuah'] }), headSha: sha, reviews, threads, historyComplete, trustedAuthors: ['nitsuah'] });
    const refused = (args, why) => {
        const out = check(args);
        assert.equal(out.ok, false, out.reason);
        assert.match(out.reason, why);
    };

    test('canRerollVerdict: a comment whose every finding was accepted as a pushback', () => {
        assert.equal(check().ok, true);
        assert.equal(check({ threads: [thread({ reply: '<!-- imp-fix -->\n**Pushing back:** the key is optional.' })] }).ok, true);
    });

    test('canRerollVerdict: nits in the summary do not count', () => {
        const nit = { severity: 'nit', file: 's.json', line: 2, title: 'Spacing', detail: '' };
        assert.equal(check({ reviews: [reviewOf([finding, nit])] }).ok, true);
    });

    test('canRerollVerdict: a second re-review of the same head is refused', () => {
        const reroll = reviewOf([finding], { reroll: true }, 2);
        assert.ok(reroll.body.includes(REROLL_MARK(sha)));
        // The re-review raised a new comment that was refuted too: still no third roll.
        refused({ reviews: [reviewOf([finding]), reroll], threads: [thread(), thread({ reviewId: 2 })] }, /already had its one re-review/);
        // The mark counts only from a trusted account.
        const pasted = { id: 3, url: 'u3', author: 'someone', commit: sha, body: REROLL_MARK(sha) };
        assert.equal(check({ reviews: [reviewOf([finding]), pasted] }).ok, true);
    });

    test('buildBugbotReview: only a re-review carries the reroll mark', () => {
        assert.ok(!reviewOf([finding]).body.includes(REROLL_MARK(sha)));
    });

    test('canRerollVerdict: only a full-scope comment', () => {
        for (const verdict of ['approve', 'request_changes'])
            refused({ bugbot: { sha, verdict, scope: 'full', url: 'u1' } }, /only a comment/);
        refused({ reviews: [reviewOf([finding], { partial: true })] }, /part of the diff/);
        refused({ bugbot: { sha: 'd'.repeat(40), verdict: 'comment', scope: 'full', url: 'u1' } }, /no bugbot verdict/);
    });

    test('canRerollVerdict: open, fixed, deferred, kept or hand-resolved findings refuse', () => {
        refused({ threads: [thread({ isResolved: false })] }, /still open/);
        refused({ threads: [thread(), thread({ reviewId: 9, isResolved: false })] }, /still open/);
        for (const reply of ['Fixed in abc123.', '<!-- imp-fix -->\n**Fixed in abc123:** done', '<!-- imp-fix -->\n**Not in this PR:** tracked in #9', '<!-- imp-fix -->\n**Skipped:** later'])
            refused({ threads: [thread({ reply })] }, /not accepted as a pushback/);
        refused({ threads: [thread({ judged: `${TM}\n**Still open:** no` })] }, /did not accept/);
        refused({ threads: [thread({ judged: 'resolving' })] }, /did not accept/);
        refused({ threads: [thread({ judge: 'someone' })] }, /did not accept/);
    });

    test('canRerollVerdict: every finding of the verdict needs its own accepted thread', () => {
        const two = reviewOf([finding, { ...finding, title: 'Another' }]);
        refused({ reviews: [two] }, /found 1 of the verdict's 2/);
        refused({ reviews: [two], threads: [thread(), thread({ reply: 'Fixed in abc123.' })] }, /not accepted as a pushback/);
        // An accepted thread from an earlier review does not stand in for this verdict's finding.
        refused({ threads: [thread({ reviewId: 9 })] }, /found 0 of/);
    });

    test('canRerollVerdict: findings listed only in the summary refuse', () => {
        refused({ reviews: [reviewOf([finding, { ...finding, line: 99, title: 'Off diff' }])] }, /only in its summary/);
        const anchors = reviewOf([finding]);
        anchors.body += `\n\n${REFUSED_ANCHORS_HEADING}\n\n#### s.json:2`;
        refused({ reviews: [anchors] }, /only in its summary/);
    });

    test('canRerollVerdict: cleared or carried-over verdicts and incomplete history refuse', () => {
        const cleared = { id: 1, url: 'u1', author: 'nitsuah', commit: sha, body: `<!-- bugbot sha=${sha} verdict=comment scope=full -->\n### Bugbot review: 💬 Findings answered` };
        refused({ reviews: [cleared] }, /cleared or carried-over/);
        refused({ historyComplete: false }, /incomplete/);
        refused({ bugbot: { sha, verdict: 'comment', scope: 'full', url: 'elsewhere' } }, /not found/);
    });
}

// CodeRabbit edits its first summary comment in place; these are the shapes it uses.
const PRIOR = 'b'.repeat(40);
const limited = (sha) => ['<!-- This is an auto-generated comment: summarize by coderabbit.ai -->',
    '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->', '> ## Review limit reached',
    `> Reviewing files that changed from the base of the PR and between ${PRIOR} and ${sha}.`,
    '<!-- end of auto-generated comment: rate limited by coderabbit.ai -->'].join('\n');
const clean = (sha, kind = 'reviewed') => ['<!-- recent_review_status_start -->', 'No actionable comments were generated in the recent review.',
    '<!-- recent_review_status_end -->', `<!-- final_review_risk_coverage:{"sourceCommitId":"${sha}","coveredCommitId":"${sha}","kind":"${kind}"} -->`].join('\n');
const edited = (body) => [{ author: 'coderabbitai', createdAt: minsAgo(600), body }];
const check = (state) => [{ name: 'CodeRabbit', state }];

test('codeRabbitStatus: a rate-limit block naming the head stalls at once, even in an old comment', () => {
    const s = codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(1), now: NOW, comments: edited(limited(HEAD)), checks: check('NEUTRAL') });
    assert.equal(s.state, 'rate-limited');
    assert.equal(s.stalled, true);
});

test('codeRabbitStatus: a rate-limit block about another commit does not stall the head', () => {
    assert.equal(codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(1), now: NOW, comments: edited(limited('c'.repeat(40))) }).state, 'waiting');
    // The head named outside CodeRabbit's rate-limit block (a quote, a summary of the diff) is not a notice.
    const quoted = `Adds the text "rate limited by coderabbit.ai" between ${PRIOR} and ${HEAD}.`;
    assert.equal(codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(1), now: NOW, comments: edited(quoted) }).state, 'waiting');
    assert.equal(codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(1), now: NOW, comments: [{ author: 'someone', createdAt: minsAgo(1), body: limited(HEAD) }] }).state, 'waiting');
});

test('codeRabbitStatus: a clean review without a review object counts only with full proof', () => {
    const run = (body, state = 'SUCCESS') => codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(90), now: NOW, comments: edited(body), checks: check(state) }).state;
    assert.equal(run(clean(HEAD)), 'reviewed');
    assert.equal(run(clean(PRIOR)), 'silent');
    assert.equal(run(clean(HEAD, 'skipped')), 'silent');
    assert.equal(run(clean(HEAD), 'NEUTRAL'), 'silent');
    assert.equal(run(clean(HEAD).replace('No actionable comments were generated', 'Actionable comments posted: 1')), 'silent');
    assert.equal(run(clean(HEAD).replace(/\{.*\}/, '{broken}')), 'silent');
});

const fileDiff = (name, hunks) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n${hunks.join('')}`;
const hunk = (n, size) => `@@ -${n},1 +${n},1 @@\n+${'x'.repeat(size)}\n`;

test('codeRabbitStatus: a proven clean review of the head outranks a leftover rate-limit block', () => {
    const both = edited([limited(HEAD), clean(HEAD)].join('|'));
    assert.equal(codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(1), now: NOW, comments: both, checks: check('SUCCESS') }).state, 'reviewed');
    assert.equal(codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(1), now: NOW, comments: both, checks: check('NEUTRAL') }).state, 'rate-limited');
});

test('splitDiff: every hunk of an over-limit diff lands in exactly one part', () => {
    const diff = fileDiff('a', [hunk(1, 300)]) + fileDiff('big', [hunk(1, 300), hunk(2, 300), hunk(3, 300)]) + fileDiff('z', [hunk(1, 50)]);
    const { parts, truncated } = splitDiff(diff, 500);
    assert.equal(truncated, false);
    assert.ok(parts.length > 1 && parts.every((p) => p.length <= 500 && p.startsWith('diff --git ')));
    const all = (text) => text.match(/^@@.*\n.*$/gm);
    assert.deepEqual(parts.flatMap(all), all(diff));
});

test('splitDiff: a small diff is one part; a cut line or too many parts is truncated', () => {
    const small = fileDiff('a', [hunk(1, 10)]);
    assert.deepEqual(splitDiff(small, 500), { parts: [small], truncated: false });
    const long = splitDiff(fileDiff('a', [hunk(1, 700)]), 500);
    assert.equal(long.truncated, false);
    assert.ok(long.parts.join('').includes('x'.repeat(700)));
    assert.equal(splitDiff(fileDiff('a', [hunk(1, 1500)]), 500).truncated, true);
    const many = splitDiff([1, 2, 3].map((n) => fileDiff(`f${n}`, [hunk(1, 300)])).join(''), 500, 2);
    assert.equal(many.parts.length, 2);
    assert.equal(many.truncated, true);
});

test('splitDiff: a new file in one huge hunk is split by lines, keeping every line number', () => {
    const body = Array.from({ length: 60 }, (_, i) => `+line ${i} ${'y'.repeat(20)}\n`).join('');
    const diff = `diff --git a/new.md b/new.md\n--- /dev/null\n+++ b/new.md\n@@ -0,0 +1,60 @@\n${body}`;
    const { parts, truncated } = splitDiff(diff, 500, 20);
    assert.equal(truncated, false);
    assert.ok(parts.length > 1 && parts.every((p) => p.length <= 500));
    assert.deepEqual(parts.flatMap((p) => p.match(/^\+line.*$/gm)), diff.match(/^\+line.*$/gm));
    const lines = parts.flatMap((p) => [...(rightSideLines(p).get('new.md') || [])]);
    assert.deepEqual(lines, [...rightSideLines(diff).get('new.md')]);
});

test('splitDiff: removed and context lines keep both sides in step across a cut', () => {
    const body = Array.from({ length: 30 }, (_, i) => ` keep ${i}\n-old ${i}\n+new ${i}\n`).join('');
    const diff = `diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -5,60 +9,60 @@\n${body}`;
    const { parts, truncated } = splitDiff(diff, 300, 20);
    assert.equal(truncated, false);
    let [oldAt, newAt] = [5, 9];
    for (const m of parts.join('').matchAll(/^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/gm)) {
        assert.deepEqual([Number(m[1]), Number(m[3])], [oldAt, newAt]);
        oldAt += Number(m[2]);
        newAt += Number(m[4]);
    }
    assert.deepEqual([oldAt, newAt], [65, 69]);
});

test('mergeReviews: one blocking finding in any part blocks, duplicates count once', () => {
    const f = (severity, title) => ({ severity, file: 'a', line: 1, title });
    const merged = mergeReviews([{ summary: 'one', findings: [f('minor', 'm')] }, { summary: 'two', findings: [f('major', 'M'), f('minor', 'm')] }]);
    assert.equal(merged.verdict, 'request_changes');
    assert.deepEqual(merged.counts, { blocker: 0, major: 1, minor: 1, nit: 0 });
    assert.equal(merged.summary, 'one two');
    // The same finding reported milder first must not hide the blocking copy.
    const worse = mergeReviews([{ findings: [f('minor', 'same')] }, { findings: [f('blocker', 'same')] }]);
    assert.deepEqual([worse.verdict, worse.findings.length, worse.findings[0].severity], ['request_changes', 1, 'blocker']);
    assert.equal(mergeReviews([{ findings: [f('minor', 'm')] }, { findings: [] }]).verdict, 'comment');
    assert.equal(mergeReviews([{ findings: [f('nit', 'n')] }]).verdict, 'approve');
});

test('shouldSupersedePartial: only a failing partial verdict, once CodeRabbit covered the head with nothing open', () => {
    const base = { bugbot: { scope: 'partial', verdict: 'request_changes' }, reviewBody: 'inline only', crStatus: { state: 'reviewed' }, statusState: 'FAILURE' };
    assert.equal(shouldSupersedePartial(base), true);
    for (const change of [{ bugbot: { scope: 'full', verdict: 'request_changes' } }, { crStatus: { state: 'silent' } }, { crBlocksHead: true },
        { openThreads: 1 }, { statusState: 'SUCCESS' }, { reviewBody: '**Findings outside the diff lines:**' }, { reviewBody: REFUSED_ANCHORS_HEADING }])
        assert.equal(shouldSupersedePartial({ ...base, ...change }), false, JSON.stringify(change));
});

test('parseThreadJudgement: a bare object whose reply quotes code with braces', () => {
    const text = 'Checked the head.\n{"decision":"accept","reply":"The JSDoc for `briefRisk` now says `@param {string} meta`, and `{a: 1}` is gone."}';
    assert.deepEqual(parseThreadJudgement(text), { decision: 'accept', reply: 'The JSDoc for `briefRisk` now says `@param {string} meta`, and `{a: 1}` is gone.' });
    assert.equal(parseThreadJudgement('{"other":1} then {"decision":"keep","reply":"Still \\"open\\" {x}"}').decision, 'keep');
    assert.equal(parseThreadJudgement('no object here').error, 'no json block');
});

test('staleWriteReason: no review, approve, dismiss or merge for a head that merged, closed or moved on (.github#516)', () => {
    assert.equal(staleWriteReason({ state: 'OPEN', headRefOid: 'ae239b9aa' }, 'ae239b9aa'), null);
    assert.equal(staleWriteReason({ state: 'MERGED', headRefOid: 'ae239b9aa' }, 'ae239b9aa'), 'PR is merged');
    assert.equal(staleWriteReason({ state: 'CLOSED', headRefOid: 'ae239b9aa' }, 'ae239b9aa'), 'PR is closed');
    assert.match(staleWriteReason({ state: 'OPEN', headRefOid: 'f00ba44cc' }, 'ae239b9aa'), /head moved to f00ba44/);
    assert.equal(staleWriteReason(null, 'ae239b9aa'), 'PR could not be re-read');
});

test('bugbot routes every head-bound write through the stale guard and merges with the agent trailer', () => {
    const src = readFileSync(new URL('./bugbot.mjs', import.meta.url), 'utf8');
    const writes = [...src.matchAll(/\bgh\(\['api', [^\n]*(?:\/reviews`, '-X', 'POST'|\/dismissals`)|\bgh\(\['pr', 'merge'/g)];
    assert.deepEqual(writes.map((m) => m[0]), [], 'no unguarded review post, dismissal or merge');
    assert.ok((src.match(/ghOnHead\(pr, pr\.headSha, \['api', `repos\/\$\{pr\.slug\}\/pulls\/\$\{pr\.number\}\/reviews`, '-X', 'POST'/g) || []).length >= 4);
    assert.match(src, /event: 'bugbot-skip-stale'/);
    assert.match(src, /'pr', 'merge'[^\n]*'--body', mergeBody/);
    assert.match(src, /mergedByAgentCommitBody\(commits, machineName\(\)\)/);
});
