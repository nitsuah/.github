// settled findings, evidence rule and forced re-review (split from bugbot-lib.test.mjs, #583).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    bugbotVerdictFor, buildBugbotReview, THREAD_MARK, ACCEPTED_MARK, REFUSED_ANCHORS_HEADING, settledFindings, matchesSettled,
} from './bugbot-lib.mjs';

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

    test('requireEvidence turns a finding about a test line the PR only moves into a nit', () => {
        const line = "assert.equal(job.title, 'Senior Software Engineer');";
        const diffOf = (path, old) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+  ${line}\ndiff --git a/tests/old.test.mjs b/tests/old.test.mjs\n--- a/tests/old.test.mjs\n+++ b/tests/old.test.mjs\n@@ -1 +0,0 @@\n-${old}\n`;
        const review = (file) => ({ verdict: 'request_changes', findings: [{ severity: 'major', file, line: 1, title: 'Test can be fooled', quote: line, detail: 'x' }] });
        const moved = requireEvidence(review('tests/new.test.mjs'), diffOf('tests/new.test.mjs', `  ${line}`));
        assert.equal(moved.rv.verdict, 'approve');
        assert.match(moved.downgraded[0].why, /only moves/);
        assert.equal(requireEvidence(review('tests/new.test.mjs'), diffOf('tests/new.test.mjs', "  assert.equal(job.title, 'Other title here');")).rv.verdict, 'request_changes', 'a new line still counts');
        assert.equal(requireEvidence(review('lib/auth.mjs'), diffOf('lib/auth.mjs', `  ${line}`)).rv.verdict, 'request_changes', 'moved source still counts');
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
