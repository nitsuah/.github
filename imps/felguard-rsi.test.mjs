// node --test imps/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSelfReport, dueProposals, proposalTitle, PROPOSAL_MARK } from './felguard-rsi.mjs';
import { lintBrief } from './brieflint.mjs';

const now = Date.parse('2026-12-02T00:00:00Z');
const tri = (ref, cls, status = 'applied') => ({ event: 'triage', at: '2026-12-01T20:00:00Z', ref, cls, status });

test('a class seen on 3+ items becomes one kit proposal with a brief and the remedy table', () => {
    const log = [tri('a#1', 'infra'), tri('b#2', 'infra'), tri('c#3', 'infra'), { event: 'outcome', cls: 'infra', remedy: 'requeue', result: 'loss' }];
    const [p, ...rest] = dueProposals({ log, now });
    assert.equal(rest.length, 0);
    assert.equal(p.title, proposalTitle('infra'));
    assert.ok(p.body.startsWith(PROPOSAL_MARK('infra')));
    assert.match(p.body, /\| requeue \| 0\/1 \|/);
    assert.match(p.brief, /^---\nrepo: \.github\n/);
    assert.match(p.brief, /allow: imps\/stall\.mjs, imps\/circuit\.mjs, imps\/lib\.mjs/);
    const lint = lintBrief(p.brief.replace('issue: (set after create)', 'issue: 600'));
    assert.deepEqual(lint.problems.filter((x) => !/docker command/.test(x)), [], 'only the kit-test docker rule differs (same as rsi.mjs kit briefs)');
});

test('an exhausted ladder (proposal-due) qualifies on two items, not one; open proposals and the daily cap hold it back', () => {
    const log = [tri('x#9', 'slow-explore', 'proposal-due'), tri('y#3', 'slow-explore', 'proposal-due')];
    assert.deepEqual(dueProposals({ log: log.slice(1), now }), [], 'one stuck item is about that item');
    assert.deepEqual(dueProposals({ log, now: now + 8 * 86400_000 }), [], 'old evidence expires');
    const three = [1, 2, 3].map((i) => tri(`z#${i}`, 'infra', 'proposal-due'));
    assert.deepEqual(dueProposals({ log: three, now: now + 1.5 * 86400_000, dueDays: 1 }), [], 'expired entries do not count as recurring either');
    assert.equal(dueProposals({ log, now })[0].cls, 'slow-explore');
    assert.deepEqual(dueProposals({ log, now, openTitles: [proposalTitle('slow-explore')] }), []);
    assert.deepEqual(dueProposals({ log, now, filedToday: 1, cap: 1 }), []);
    assert.deepEqual(dueProposals({ log: [tri('h#1', 'human', 'proposal-due'), tri('h#2', 'human'), tri('h#3', 'human'), tri('h#4', 'human')], now }), []);
});

test('no proposal for a class whose own remedies already win', () => {
    const win = (cls, remedy) => ({ event: 'outcome', at: '2026-12-01T20:00:00Z', cls, remedy, result: 'win' });
    const loss = (cls, remedy) => ({ event: 'outcome', at: '2026-12-01T20:00:00Z', cls, remedy, result: 'loss' });
    const baseLog = [tri('a#1', 'pr-review'), tri('b#2', 'pr-review'), tri('c#3', 'pr-review')];
    const twelveWins = baseLog.concat(Array(12).fill(null).map(() => win('pr-review', 'unblock-fix')));
    const twelveLosses = baseLog.concat(Array(12).fill(null).map(() => loss('pr-review', 'unblock-fix')));
    const sevenWinsThreeLosses = baseLog.concat(
        Array(7).fill(null).map(() => win('pr-review', 'unblock-fix')),
        Array(3).fill(null).map(() => loss('pr-review', 'unblock-fix'))
    );
    const fourWins = baseLog.concat(Array(4).fill(null).map(() => win('pr-review', 'unblock-fix')));
    assert.deepEqual(dueProposals({ log: twelveWins, now }), []);
    assert.equal(dueProposals({ log: twelveLosses, now })[0].cls, 'pr-review');
    assert.equal(dueProposals({ log: sevenWinsThreeLosses, now })[0].cls, 'pr-review');
    assert.equal(dueProposals({ log: fourWins, now })[0].cls, 'pr-review');
});

test('the kit\'s own reports are not blocked work, so a report never causes the next one', () => {
    const own = (n, title) => ({ ...tri(`.github#${n}`, 'slow-explore'), title });
    const log = [own(870, 'imps RSI: imps keep failing in farm-3j'), own(874, 'imps felguard: recurring "unknown" failures'), own(922, 'imps RSI: imps keep failing in ats-fill'), tri('ats-fill#395', 'slow-explore')];
    assert.deepEqual(dueProposals({ log, now }), []);
    assert.ok(!isSelfReport('imps: dedupe fix PRs for the same failing workflow'), 'real kit work still counts');
});
