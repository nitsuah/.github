import { test } from 'node:test';
import assert from 'node:assert/strict';
import { staleHold, strandedIssue, unstick, unstickIssue, UNSTICK_MARK } from './unstick.mjs';

const status = { gate: { ok: true }, openThreads: 0, checksGreen: true, bugbot: null };
const handoff = { authorAssociation: 'OWNER', createdAt: '2026-12-26T17:18:06Z', body: '<!-- bugbot-handoff sha=abc -->\nx' };
const held = { labels: ['needs-human'], labelEvents: [{ label: 'needs-human', at: '2026-12-26T17:18:09Z' }], comments: [handoff], status };

test('stale hold: a bugbot hand-back whose head now passes the gate is released', () => {
    assert.equal(staleHold(held).ok, true);
});

test('stale hold: kept when anything is still open, or when bugbot did not add the label', () => {
    const kept = (over, why) => { const r = staleHold({ ...held, ...over }); assert.equal(r.ok, false); assert.match(r.reason, why); };
    kept({ status: { ...status, gate: { ok: false, reason: 'no review' } } }, /no review/);
    kept({ status: null }, /unreadable/);
    kept({ status: { ...status, openThreads: 1 } }, /threads/);
    kept({ status: { ...status, openThreads: undefined } }, /threads/);
    kept({ status: { ...status, checksGreen: false } }, /green/);
    kept({ status: { ...status, bugbot: { verdict: 'request_changes' } } }, /asks for changes/);
    kept({ labelEvents: [] }, /who added/);
    // A person (or risk-ack.mjs) added it again later: that one is not bugbot's.
    kept({ labelEvents: [...held.labelEvents, { label: 'needs-human', at: '2026-12-26T18:00:00Z' }] }, /not a bugbot/);
    kept({ comments: [{ ...handoff, authorAssociation: 'NONE' }] }, /not a bugbot/);
    kept({ labels: [] }, /no needs-human/);
});

const NOW = Date.parse('2026-12-26T12:00:00Z');
const closed = { number: 9, state: 'CLOSED', closedAt: '2026-12-26T05:28:00Z' };
const issue = { labels: ['imp:pr'], labelledAt: '2026-12-25T10:00:00Z', prs: [closed], comments: [], now: NOW };
const mark = { authorAssociation: 'OWNER', body: `${UNSTICK_MARK}\nx` };

test('stranded issue: requeued when its PR closed unmerged, a person after two requeues', () => {
    assert.deepEqual([strandedIssue(issue).action, strandedIssue(issue).pr], ['requeue', 9]);
    assert.equal(strandedIssue({ ...issue, comments: [mark] }).action, 'requeue');
    assert.equal(strandedIssue({ ...issue, comments: [mark, mark] }).action, 'needs-human');
    assert.equal(strandedIssue({ ...issue, comments: [mark, { ...mark, authorAssociation: 'NONE' }] }).action, 'requeue', 'only our own notes count');
});

test('stranded issue: left alone while a PR is live, merged, just closed, unknown, or the issue is held', () => {
    const none = (over) => assert.equal(strandedIssue({ ...issue, ...over }).action, 'none');
    none({ prs: [closed, { number: 10, state: 'OPEN' }] });
    none({ prs: [closed, { number: 10, state: 'MERGED', mergedAt: '2026-12-26T06:00:00Z' }] });
    none({ prs: [{ ...closed, closedAt: '2026-12-26T11:30:00Z' }] });
    none({ prs: [{ ...closed, closedAt: '2026-12-20T00:00:00Z' }] }); // closed before this label: another attempt
    none({ prs: [] });
    none({ labelledAt: null });
    for (const l of ['parked', 'epic', 'imp:split', 'imp:ready', 'imp:needs-human']) none({ labels: ['imp:pr', l] });
});

const issueData = { data: { repository: { issue: { labels: { nodes: [{ name: 'imp:pr' }] }, comments: { nodes: [] }, timelineItems: { nodes: [
    { createdAt: issue.labelledAt, label: { name: 'imp:pr' } },
    { willCloseTarget: false, source: { ...closed, headRefName: 'imp/7-abc', repository: { nameWithOwner: 'o/r' } } },
    { willCloseTarget: false, source: { number: 11, state: 'OPEN', headRefName: 'imp/70-abc', repository: { nameWithOwner: 'o/r' } } }, // only mentions it
    { willCloseTarget: true, source: { number: 12, state: 'OPEN', headRefName: 'x', repository: { nameWithOwner: 'o/other' } } },
] } } } } };
const fake = (calls, fail = () => false) => (args) => {
    calls.push(args.join(' '));
    if (fail(args)) return { code: 1, out: '', err: 'boom' };
    if (args[0] === 'search') return { code: 0, out: JSON.stringify(args[1] === 'issues' ? [{ number: 7, repository: { nameWithOwner: 'o/r' } }] : []) };
    return { code: 0, out: args[0] === 'api' ? JSON.stringify(issueData) : '' };
};

test('unstickIssue: matches its own PR by branch or closing link, then notes and relabels', () => {
    const calls = [];
    const row = unstickIssue({ run: fake(calls), slug: 'o/r', number: 7, now: NOW });
    assert.equal(row.action, 'requeue');
    assert.equal(row.failed, false);
    assert.match(calls.at(-2), /^issue comment 7 .*imp-unstick/s);
    assert.match(calls.at(-1), /--add-label imp:ready --remove-label imp:pr/);
});

test('unstickIssue: a failed note stops the requeue (the note is the counter), and dry run writes nothing', () => {
    const calls = [];
    assert.equal(unstickIssue({ run: fake(calls, (a) => a[1] === 'comment'), slug: 'o/r', number: 7, now: NOW }).failed, true);
    assert.ok(!calls.some((c) => c.startsWith('issue edit')));
    const quiet = [];
    unstickIssue({ run: fake(quiet), slug: 'o/r', number: 7, now: NOW, dry: true });
    assert.ok(!quiet.some((c) => c.startsWith('issue ')));
});

test('unstick: a failed search or item is reported and the rest still runs; skipped repos are not read', () => {
    const calls = [];
    const rows = unstick({ run: fake(calls, (a) => a[1] === 'prs'), owners: ['o'], status: () => status, now: NOW });
    assert.deepEqual(rows.map((r) => r.kind), ['error', 'stranded-issue']);
    const none = [];
    assert.deepEqual(unstick({ run: fake(none), owners: ['o'], skip: () => true, status: () => status, now: NOW }), []);
    assert.ok(!none.some((c) => c.startsWith('api')));
});
