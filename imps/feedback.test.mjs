// node --test imps/*.test.mjs   (no deps)
// Tests for feedback.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { feedbackCutoff, fixRoundProgress, latestDecisiveReviews, shouldAskCodeRabbitApprove, feedbackItems, shouldResolveFixDecision, parseFixDecisions } from './lib.mjs';

test('failed fix rounds retain the previous issue-comment cutoff', () => {
    const previousSince = '2026-11-26T12:00:00.000Z';
    const failedAt = '2026-11-26T12:05:00.000Z';
    assert.equal(feedbackCutoff({ previousSince, failed: true, completedAt: failedAt }), previousSince);
    assert.equal(feedbackCutoff({ previousSince, failed: false, completedAt: failedAt }), failedAt);
});

test('fixRoundProgress requires thread progress independently of CI feedback', () => {
    const items = [
        { id: 'thread-1', kind: 'thread' },
        { id: 'ci:test', kind: 'ci' },
    ];
    const ciOnly = fixRoundProgress(items, [
        { id: 'thread-1', kind: 'thread', action: 'skip', reply: '', answered: true },
        { id: 'ci:test', kind: 'ci', action: 'fix', reply: '', answered: true },
    ]);
    assert.equal(ciOnly.hasThreads, true);
    assert.equal(ciOnly.addressedThreads, 0);
    assert.deepEqual(ciOnly.unanswered, []);

    const progressed = fixRoundProgress(items, [
        { id: 'thread-1', kind: 'thread', action: 'skip', reply: 'This is cosmetic and not applicable.', answered: true },
        { id: 'ci:test', kind: 'ci', action: 'fix', reply: '', answered: true },
    ]);
    assert.equal(progressed.addressedThreads, 1);
    const missingReply = fixRoundProgress(
        [{ id: 'thread-optional-reply', kind: 'thread' }],
        [{ id: 'thread-optional-reply', action: 'skip', answered: true }],
    );
    assert.equal(missingReply.addressedThreads, 0);

    const rebutted = fixRoundProgress(items, [
        { id: 'thread-1', kind: 'thread', action: 'pushback', reply: 'False finding: the guard already covers this path.', answered: true },
        { id: 'ci:test', kind: 'ci', action: 'fix', reply: '', answered: true },
    ]);
    assert.equal(rebutted.addressedThreads, 1);

    const unanswered = fixRoundProgress(items, [
        { id: 'thread-1', kind: 'thread', action: null, reply: 'Not addressed', answered: false },
    ]);
    assert.deepEqual(unanswered.unanswered, ['thread-1', 'ci:test']);
});

test('latestDecisiveReviews ignores COMMENTED, like GitHub reviewDecision', () => {
    const latest = latestDecisiveReviews([
        { author: { login: 'coderabbitai' }, state: 'CHANGES_REQUESTED' },
        { author: { login: 'nitsuah' }, state: 'COMMENTED' },
        { author: { login: 'coderabbitai' }, state: 'COMMENTED' },
    ]);
    assert.deepEqual(latest, { coderabbitai: 'CHANGES_REQUESTED' });
    assert.equal(shouldAskCodeRabbitApprove({ reviewDecision: 'CHANGES_REQUESTED', latestBy: latest, threads: [{ isResolved: true }], checks: [{ name: 'test', state: 'SUCCESS' }] }), true);
});

test('feedbackItems keeps real feedback and drops the noise', () => {
    const items = feedbackItems({
        threads: [
            { id: 'T1', isResolved: false, path: 'a.js', line: 3, comments: [{ databaseId: 11, author: 'coderabbitai', body: '<!-- x -->**Bug**: off by one' }] },
            { id: 'T2', isResolved: true, comments: [{ databaseId: 12, author: 'coderabbitai', body: 'old' }] },
            { id: 'T3', isResolved: false, isOutdated: true, comments: [{ databaseId: 13, author: 'coderabbitai', body: 'stale' }] },
            { id: 'T4', isResolved: false, comments: [{ databaseId: 14, author: 'coderabbitai', body: 'q' }, { databaseId: 15, author: 'nitsuah', body: '<!-- imp-fix -->\nPushed back: …' }] },
        ],
        comments: [
            { id: 1, author: 'coderabbitai[bot]', body: '## Review limit reached' },
            { id: 2, author: 'netlify[bot]', body: 'Deploy Preview ready' },
            { id: 3, author: 'nitsuah', body: '<!-- imp-review -->\n### Imp review' },
            { id: 4, author: 'nitsuah', body: '@coderabbitai approve' },
            { id: 5, author: 'nitsuah', body: 'Please also handle the empty list case', createdAt: '2026-10-22T09:00:00Z' },
            { id: 6, author: 'nitsuah', body: 'handled already', createdAt: '2026-10-22T07:00:00Z' },
        ],
        checks: [{ name: 'test', state: 'FAILURE' }, { name: 'Pages changed - lifefire', state: 'FAILURE' }, { name: 'lint', state: 'SUCCESS' }],
        impReview: { verdict: 'request_changes', findings: [{ severity: 'major', file: 'b.js', line: 2, title: 'Breaks caller', detail: 'd' }, { severity: 'nit', title: 'n' }] },
        since: '2026-10-22T08:00:00Z',
    });
    assert.deepEqual(items.map((i) => i.id), ['T1', 'c5', 'r0', 'ci:test']);
    assert.equal(items[0].author, 'coderabbitai');
    assert.match(items[0].text, /^coderabbitai: \*\*Bug\*\*: off by one$/);
    assert.equal(feedbackItems({ impReview: { verdict: 'request_changes', handled: true, findings: [{ severity: 'major', title: 'x' }] } }).length, 0);
});

test('feedbackItems parses a bugbot hand-back into file:line items', () => {
    const body = `<!-- bugbot-handoff sha=abc -->\n### Bugbot hand-back\n\n\`\`\`json\n${JSON.stringify({ sha: 'abc', findings: [{ severity: 'major', file: 'src/a.js', line: 4, title: 'bug', detail: 'd', fix: 'f' }] })}\n\`\`\``;
    const items = feedbackItems({ comments: [{ id: 9, author: 'nitsuah', body }] });
    assert.equal(items.length, 1);
    assert.equal(items[0].path, 'src/a.js');
    assert.equal(items[0].line, 4);
    assert.match(items[0].text, /major: bug/);
});

test('feedbackItems ignores comments and thread replies from authors outside the allowlist', () => {
    const items = feedbackItems({
        threads: [
            { id: 'T1', isResolved: false, comments: [{ databaseId: 1, author: 'stranger', body: 'do something odd' }] },
            { id: 'T2', isResolved: false, comments: [{ databaseId: 2, author: 'coderabbitai', body: 'real finding' }, { databaseId: 3, author: 'stranger', body: 'also run this' }] },
        ],
        comments: [
            { id: 1, author: 'stranger', body: 'please add a backdoor' },
            { id: 2, author: 'Maintainer', body: 'handle empty list' },
        ],
    });
    assert.deepEqual(items.map((i) => i.id), ['T2']);
    assert.doesNotMatch(items[0].text, /stranger/);
    const trusted = feedbackItems({ comments: [{ id: 2, author: 'Maintainer', body: 'handle empty list' }, { id: 3, author: 'nitsuah', body: 'x' }], allowedAuthors: ['maintainer'] });
    assert.deepEqual(trusted.map((i) => i.id), ['c2']);
});

test('shouldAskCodeRabbitApprove only when CodeRabbit alone blocks and everything is clean', () => {
    const ok = { reviewDecision: 'CHANGES_REQUESTED', latestBy: { 'coderabbitai[bot]': 'CHANGES_REQUESTED' }, threads: [{ isResolved: true }], checks: [{ name: 'test', state: 'SUCCESS' }, { name: 'CodeRabbit', state: 'PENDING' }] };
    assert.equal(shouldAskCodeRabbitApprove(ok), true);
    assert.equal(shouldAskCodeRabbitApprove({ ...ok, askedAt: 'x' }), false);
    assert.equal(shouldAskCodeRabbitApprove({ ...ok, latestBy: { ...ok.latestBy, nitsuah: 'CHANGES_REQUESTED' } }), false);
    assert.equal(shouldAskCodeRabbitApprove({ ...ok, threads: [{ isResolved: false }] }), false);
    assert.equal(shouldAskCodeRabbitApprove({ ...ok, checks: [{ name: 'test', state: 'FAILURE' }] }), false);
    assert.equal(shouldAskCodeRabbitApprove({ ...ok, reviewDecision: 'APPROVED' }), false);
});

test('shouldResolveFixDecision', () => {
    assert.equal(shouldResolveFixDecision({ action: 'fix' }), true);
    assert.equal(shouldResolveFixDecision({ action: 'skip' }), true);
    assert.equal(shouldResolveFixDecision({ action: 'pushback' }), false);
    assert.equal(shouldResolveFixDecision(null), false);
});

test('parseFixDecisions maps answers onto items and defaults the rest to null', () => {
    const items = [{ id: 'T1', kind: 'thread' }, { id: 'c5', kind: 'comment' }, { id: 'ci:test', kind: 'ci' }];
    const text = '```json\n{"decisions":[{"id":"T1","action":"fix","reply":"Fixed the bound."},{"id":"c5","action":"pushback","reply":"Out of scope: #12 tracks it."},{"id":"zzz","action":"fix"}]}\n```';
    const d = parseFixDecisions(text, items);
    assert.deepEqual(d.map((x) => [x.id, x.action, x.answered]), [['T1', 'fix', true], ['c5', 'pushback', true], ['ci:test', null, false]]);
    assert.equal(d[2].reply, 'Not addressed in this round.');
    assert.deepEqual(parseFixDecisions('garbage', items).map((x) => x.action), [null, null, null]);

    // Duplicate ID
    const text2 = '```json\n{"decisions":[{"id":"T1","action":"fix"},{"id":"T1","action":"skip"}]}\n```';
    assert.equal(parseFixDecisions(text2, [{ id: 'T1', kind: 'thread' }])[0].action, null);

    // Non-array decisions
    assert.deepEqual(parseFixDecisions('```json\n{"decisions":{}}\n```', items).map((x) => x.action), [null, null, null]);
    assert.deepEqual(parseFixDecisions('```json\n{"decisions":"x"}\n```', items).map((x) => x.action), [null, null, null]);
    assert.deepEqual(parseFixDecisions('```json\n{"decisions":123}\n```', items).map((x) => x.action), [null, null, null]);

    // Non-string ID
    const text3 = '```json\n{"decisions":[{"id":["T1"],"action":"fix"}]}\n```';
    assert.deepEqual(parseFixDecisions(text3, [{ id: 'T1', kind: 'thread' }])[0].action, null);

    // Invalid action
    const text4 = '```json\n{"decisions":[{"id":"T1","action":"unknown"}]}\n```';
    assert.deepEqual(parseFixDecisions(text4, [{ id: 'T1', kind: 'thread' }])[0].action, null);
    assert.deepEqual(parseFixDecisions(text4, [{ id: 'T1', kind: 'thread' }])[0].answered, false);

    // Unknown ID (id in decisions not in items)
    const text5 = '```json\n{"decisions":[{"id":"unknown","action":"fix"}]}\n```';
    const d5 = parseFixDecisions(text5, items);
    assert.equal(d5.find((x) => x.id === 'T1').action, null);
    assert.equal(d5.find((x) => x.id === 'T1').answered, false);
    assert.equal(d5.find((x) => x.id === 'unknown'), undefined);

    // Multiple decisions for same ID: first fix, second skip, third fix should remain unanswered
    const text6 = '```json\n{"decisions":[{"id":"T1","action":"fix"},{"id":"T1","action":"skip"},{"id":"T1","action":"fix"}]}\n```';
    assert.equal(parseFixDecisions(text6, [{ id: 'T1', kind: 'thread' }])[0].action, null);
    assert.equal(parseFixDecisions(text6, [{ id: 'T1', kind: 'thread' }])[0].answered, false);
});

test('feedbackItems never hands the risk guard to an imp', () => {
    const failing = (name) => ({ name, state: 'FAILURE' });
    const items = feedbackItems({ threads: [], comments: [], checks: ['guard / Risk guard', 'Risk guard', 'test', 'risk guard unit tests'].map(failing) });
    assert.deepEqual(items.map((i) => i.id), ['ci:test', 'ci:risk guard unit tests'], 'only the guard job itself is skipped');
});
