// bugbot marks, verdicts, review building and diff splitting (split from bugbot-lib.test.mjs, #583).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parseBugbotMarker, bugbotVerdictFor, rightSideLines, buildBugbotReview, shouldDismissCodeRabbit, reviewGate, THREAD_MARK, threadsAwaitingBugbot, parseThreadJudgement, bugbotPassed, splitDiff, mergeReviews, shouldSupersedePartial, REFUSED_ANCHORS_HEADING,
} from './bugbot-lib.mjs';

const HEAD = 'a'.repeat(40);
const NOW = Date.parse('2026-11-21T12:00:00Z');
const minsAgo = (m) => new Date(NOW - m * 60_000).toISOString();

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


const fileDiff = (name, hunks) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n${hunks.join('')}`;
const hunk = (n, size) => `@@ -${n},1 +${n},1 @@\n+${'x'.repeat(size)}\n`;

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
