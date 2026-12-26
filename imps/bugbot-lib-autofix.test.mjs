// autofix and hand-back (split from bugbot-lib.test.mjs, #583).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    reviewsInLastDay, THREAD_MARK, ACCEPTED_MARK, isDependabot, isLockfileOnly, isImpPr, canAutoFix, patchStats, extractPatch, autofixAttempts, buildHandoffComment, parseHandoffComment, alreadyHandedBack, findingsFromThreads, actionableFindings, promptFindings, HANDOFF_MARK, AUTOFIX_MAX_LINES, settledFindings, matchesSettled,
} from './bugbot-lib.mjs';

const HEAD = 'a'.repeat(40);
const NOW = Date.parse('2026-11-21T12:00:00Z');
const minsAgo = (m) => new Date(NOW - m * 60_000).toISOString();

test('canAutoFix: refuses forks, the default branch, oversize patches, outside files, and caps', () => {
    const finding = { severity: 'blocker', file: 'src/a.js', line: 10, title: 'bug' };
    const base = { findings: [finding], prPaths: ['src/a.js'] };
    assert.equal(canAutoFix(base).ok, true);
    assert.equal(canAutoFix({ ...base, fork: true }).reason, 'fork');
    assert.equal(canAutoFix({ ...base, isDefaultBranch: true }).reason, 'default branch');
    // perHead is now 2
    assert.equal(canAutoFix({ ...base, attemptsThisHead: 2 }).reason, 'already tried this head');
    assert.equal(canAutoFix({ ...base, attemptsThisHead: 1 }).ok, true);
    // perPrPerDay is now 6
    assert.equal(canAutoFix({ ...base, attemptsToday: 6 }).ok, false);
    assert.equal(canAutoFix({ ...base, attemptsToday: 5 }).ok, true);
    assert.equal(canAutoFix({ ...base, findings: [{ ...finding, file: 'src/b.js' }] }).reason, 'finding is outside the PR diff');
    const small = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1,2 @@\n keep\n+new\n';
    assert.equal(canAutoFix({ ...base, patch: small }).ok, true);
    assert.equal(canAutoFix({ ...base, patch: '' }).reason, 'empty patch');
    // AUTOFIX_MAX_LINES is now 120
    const big = 'diff --git a/src/a.js b/src/a.js\n+++ b/src/a.js\n' + Array.from({ length: 121 }, (_, i) => `+L${i}`).join('\n') + '\n';
    assert.equal(canAutoFix({ ...base, patch: big }).ok, false);
    assert.equal(canAutoFix({ ...base, patch: 'diff --git a/src/b.js b/src/b.js\n+++ b/src/b.js\n+x\n' }).reason, 'patch touches a file outside the PR');
    // Minor findings are now allowed (when patch < 40 lines)
    const minorFinding = { severity: 'minor', file: 'src/a.js', line: 10, title: 'nit' };
    const baseMinor = { findings: [minorFinding], prPaths: ['src/a.js'] };
    assert.equal(canAutoFix(baseMinor).ok, true);
    assert.equal(canAutoFix({ ...baseMinor, patch: small }).ok, true);
    // Minor-only with patch > 40 lines should be refused
    const minorBigPatch = 'diff --git a/src/a.js b/src/a.js\n+++ b/src/a.js\n' + Array.from({ length: 41 }, (_, i) => `+L${i}`).join('\n') + '\n';
    assert.equal(canAutoFix({ ...baseMinor, patch: minorBigPatch }).ok, false);
    // A minor finding outside the diff never blocks a major one; a minor-only run still needs a file the PR touches.
    assert.equal(canAutoFix({ ...base, findings: [finding, { severity: 'minor', file: 'docs/x.md' }] }).ok, true);
    assert.equal(canAutoFix({ findings: [{ severity: 'minor', file: 'docs/x.md' }], prPaths: ['src/a.js'] }).reason, 'findings name no file');
    assert.equal(AUTOFIX_MAX_LINES, 120);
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

test('patchStats: a added line that reads like a file header still counts inside a hunk', () => {
    const patch = 'diff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n@@ -1 +1,2 @@\n keep\n+++ not a header\n';
    assert.equal(patchStats(patch).lines, 1);
    assert.equal(patchStats('diff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n').lines, 0);
});

test('actionableFindings: CodeRabbit and bugbot threads both become findings; resolved or file-less threads do not', () => {
    const th = (body, extra = {}) => ({ path: 'src/a.js', line: 3, isResolved: false, comments: [{ body }], ...extra });
    const found = actionableFindings([
        th('<!-- coderabbit-ai-generated:v1 -->\n**<img alt=\"\"> Major** · **Functional Correctness**\n\n**Await the call.**'),
        th('<!-- bugbot-thread --> **minor** · Missing trim'),
        th('**Critical** · bad'),
        th('plain note with no heading'),
        th('Major · skipped', { isResolved: true }),
        th('Major · no file', { path: '' }),
    ]);
    assert.deepEqual(found.map((f) => f.severity), ['major', 'minor', 'blocker', 'major']);
    assert.equal(found[0].file, 'src/a.js');
    assert.match(found[0].title, /^Functional Correctness/);
    assert.equal(found[1].title, 'Missing trim');
});

test('promptFindings: minors are listed only when they alone drive the fix', () => {
    const f = (severity, file = 'a.js') => ({ severity, file });
    assert.deepEqual(promptFindings([f('minor'), f('major'), f('nit')], ['a.js']), [f('major')]);
    assert.deepEqual(promptFindings([f('minor'), f('minor', 'other.js'), f('nit')], ['a.js']), [f('minor')]);
});
