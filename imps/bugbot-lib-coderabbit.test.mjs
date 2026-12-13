// CodeRabbit status (split from bugbot-lib.test.mjs, #583).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    codeRabbitStatus, CR_STALL_TEXT,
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


test('codeRabbitStatus: a proven clean review of the head outranks a leftover rate-limit block', () => {
    const both = edited([limited(HEAD), clean(HEAD)].join('|'));
    assert.equal(codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(1), now: NOW, comments: both, checks: check('SUCCESS') }).state, 'reviewed');
    assert.equal(codeRabbitStatus({ headSha: HEAD, headAt: minsAgo(1), now: NOW, comments: both, checks: check('NEUTRAL') }).state, 'rate-limited');
});
