import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ciState, planPr, sweep, openImpReview, MERGE_DECISION, staleCodeRabbitBlock, fetchThreads, SWARM_QUIET_MS, APPROVE_CAP, LIST_FIELDS } from './merge-sweep.mjs';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const green = [{ status: 'COMPLETED', conclusion: 'SUCCESS', name: 'test' }, { state: 'SUCCESS', context: 'CodeRabbit' }];
const pr = (over = {}) => ({ number: 1, isDraft: false, isCrossRepository: false, headRefName: 'feat/x', headRefOid: 'abc', mergeable: 'MERGEABLE', reviewDecision: '', reviews: [], statusCheckRollup: green, commits: [{ committedDate: '2026-12-18T01:00:00Z', messageHeadline: 'feat: x', messageBody: 'Co-Authored-By: A <a@b>' }], ...over });
const plan = (p, o) => planPr(p, { now: NOW, ...o });

test('ciState: green, red, pending and none', () => {
    assert.equal(ciState(green).state, 'green');
    assert.deepEqual(ciState([...green, { status: 'COMPLETED', conclusion: 'FAILURE', name: 'size' }]), { state: 'red', red: ['size'] });
    assert.equal(ciState([...green, { status: 'IN_PROGRESS', conclusion: '', name: 'x' }]).state, 'pending');
    assert.equal(ciState([{ state: 'PENDING', context: 'CodeRabbit' }]).state, 'pending');
    assert.equal(ciState([]).state, 'none');
});

test('merge: green, mergeable, only bot threads open', () => {
    assert.equal(plan(pr()).action, 'merge');
    assert.equal(plan(pr(), { threads: () => [{ isResolved: false, author: 'coderabbitai[bot]' }, { isResolved: true, author: 'bob' }] }).action, 'merge');
});

test('skips: draft, red or pending checks, no checks, conflicts, human threads, the repo already merged one', () => {
    assert.equal(plan(pr({ isDraft: true })).reason, 'draft');
    assert.match(plan(pr({ statusCheckRollup: [...green, { status: 'COMPLETED', conclusion: 'FAILURE', name: 'size' }] })).reason, /checks failing: size/);
    assert.equal(plan(pr({ statusCheckRollup: [{ status: 'QUEUED', name: 't' }] })).reason, 'checks pending');
    assert.equal(plan(pr({ statusCheckRollup: [] })).reason, 'no checks reported');
    assert.match(plan(pr({ mergeable: 'CONFLICTING' })).reason, /not mergeable \(conflicting\)/);
    assert.equal(plan(pr(), { threads: () => [{ isResolved: false, author: 'alice' }] }).reason, 'unresolved review threads');
    assert.match(plan(pr(), { mergedHere: true }).reason, /already merged one/);
});

test('swarm branches: left alone for 2 h after the last push, merged after', () => {
    const fresh = pr({ headRefName: 'swarm/875', commits: [{ committedDate: new Date(NOW - SWARM_QUIET_MS + 60_000).toISOString() }] });
    assert.match(plan(fresh).reason, /swarm branch pushed within 2 h/);
    const old = pr({ headRefName: 'swarm/875', commits: [{ committedDate: new Date(NOW - SWARM_QUIET_MS - 60_000).toISOString() }] });
    assert.equal(plan(old).action, 'merge');
    assert.match(plan(pr({ headRefName: 'swarm/875', commits: [] })).reason, /swarm branch/);
});

test('stale CodeRabbit block: all threads resolved -> one approve, respecting the hourly cap; open threads or a human block -> skip', () => {
    const cr = { reviewDecision: 'CHANGES_REQUESTED', reviews: [{ state: 'CHANGES_REQUESTED', author: { login: 'coderabbitai' } }] };
    assert.equal(plan(pr(cr), { threads: () => [{ isResolved: true, author: 'coderabbitai[bot]' }] }).action, 'approve');
    assert.equal(plan(pr(cr)).action, 'approve');
    assert.match(plan(pr(cr), { approvalsLastHour: APPROVE_CAP }).reason, /cap reached/);
    assert.match(plan(pr(cr), { threads: () => [{ isResolved: false, author: 'coderabbitai[bot]' }] }).reason, /CodeRabbit threads still open/);
    const human = { reviewDecision: 'CHANGES_REQUESTED', reviews: [{ state: 'CHANGES_REQUESTED', author: { login: 'alice' } }] };
    assert.equal(plan(pr(human)).reason, 'changes requested by a human');
    assert.equal(staleCodeRabbitBlock([]), false);
});

test('a failing risk-ack check, alone, goes to the risk-ack hook; with another red check it is just failing', () => {
    const ack = { status: 'COMPLETED', conclusion: 'FAILURE', name: 'risk:high needs risk-ack' };
    assert.equal(plan(pr({ statusCheckRollup: [...green, ack] })).action, 'risk-ack');
    assert.equal(plan(pr({ statusCheckRollup: [...green, ack, { status: 'COMPLETED', conclusion: 'FAILURE', name: 'test' }] })).action, 'skip');
});

function fakeRun(prs, { threads = [] } = {}) {
    const calls = [];
    const run = (args) => {
        calls.push(args);
        if (args[0] === 'pr' && args[1] === 'list') return { code: 0, out: JSON.stringify((prs[args[args.indexOf('-R') + 1]] || []).map(({ commits, reviews, ...light }) => light)), err: '' };
        if (args[0] === 'pr' && args[1] === 'view') { const p = (prs[args[args.indexOf('-R') + 1]] || []).find((x) => x.number === Number(args[2])); return { code: 0, out: JSON.stringify({ commits: p.commits, reviews: p.reviews, labels: [], isCrossRepository: p.isCrossRepository }), err: '' }; }
        if (args[0] === 'api' && args[1].includes('/issues?')) return { code: 0, out: '[]', err: '' }; // no fleet stop
        if (args[0] === 'api') return { code: 0, out: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } } }), err: '' };
        return { code: 0, out: '', err: '' };
    };
    return { run, calls };
}

test('sweep: repos in tier order; a live run merges one PR per repo with the head match and attribution; dry-run touches nothing', async () => {
    const prs = { 'nitsuah/vhs': [pr({ number: 5 })], 'nitsuah/fire': [pr({ number: 2 }), pr({ number: 3, headRefOid: 'def' })] };
    const tiers = { fire: 1, vhs: 2 };
    const dry = fakeRun(prs);
    const dryRows = await sweep({ run: dry.run, repos: ['nitsuah/vhs', 'nitsuah/fire'], tiers, dry: true, now: NOW, machine: 'm1' });
    assert.deepEqual(dryRows.map((r) => `${r.repo}#${r.pr} ${r.action}`), ['nitsuah/fire#2 merge', 'nitsuah/fire#3 skip', 'nitsuah/vhs#5 merge']);
    assert.ok(!dry.calls.some((c) => c[1] === 'merge'));
    const live = fakeRun(prs);
    const rows = await sweep({ run: live.run, repos: ['nitsuah/vhs', 'nitsuah/fire'], tiers, dry: false, now: NOW, machine: 'm1' });
    const merges = live.calls.filter((c) => c[0] === 'pr' && c[1] === 'merge');
    assert.equal(merges.length, 2);
    assert.deepEqual(merges[0].slice(0, 6), ['pr', 'merge', '2', '-R', 'nitsuah/fire', '--squash']);
    assert.ok(merges[0].includes('--delete-branch') && merges[0].includes('--match-head-commit') && merges[0].includes('abc'));
    assert.ok(!merges.flat().some((a) => a === '--admin' || a === '--auto'));
    assert.match(merges[0].at(-1), /Merged-by-agent: imp-m1/);
    assert.deepEqual(rows.map((r) => r.result).filter(Boolean), ['merged', 'merged']);
});

test('sweep: the merge cap, a thread lookup failure, an approve and a risk-ack hook', async () => {
    const ack = { status: 'COMPLETED', conclusion: 'FAILURE', name: 'risk:high needs risk-ack' };
    const cr = { reviewDecision: 'CHANGES_REQUESTED', reviews: [{ state: 'CHANGES_REQUESTED', author: { login: 'coderabbitai' } }] };
    const prs = { 'o/a': [pr({ number: 1 })], 'o/b': [pr({ number: 2, ...cr })], 'o/c': [pr({ number: 3, statusCheckRollup: [...green, ack] })] };
    const f = fakeRun(prs);
    const hooked = [];
    const rows = await sweep({ run: f.run, repos: ['o/a', 'o/b', 'o/c'], dry: false, max: 0, now: NOW, machine: 'm', riskAck: async (x) => (hooked.push(x.pr), { result: 'acked', reason: 'ok' }) });
    assert.match(rows[0].reason, /merge cap 0/);
    assert.equal(rows[1].event, 'approve');
    assert.deepEqual(f.calls.find((c) => c[1] === 'comment').slice(-2), ['--body', '@coderabbitai approve']);
    assert.deepEqual([rows[2].action, rows[2].result, hooked], ['risk-ack', 'acked', [3]]);
    const bad = { run: (a) => (a[0] === 'api' ? { code: 1, out: '', err: 'x' } : fakeRun(prs).run(a)) };
    assert.throws(() => fetchThreads('o/a', 1, bad.run), /review threads/);
    const skipped = await sweep({ run: bad.run, repos: ['o/a'], dry: false, now: NOW, machine: 'm' });
    assert.deepEqual([skipped[0].action, skipped[0].reason], ['skip', 'could not read review threads']);
});

test('sweep: approvals from the last hour count against the cap', async () => {
    const cr = { reviewDecision: 'CHANGES_REQUESTED', reviews: [{ state: 'CHANGES_REQUESTED', author: { login: 'coderabbitai' } }] };
    const history = Array.from({ length: APPROVE_CAP }, () => ({ event: 'approve', repo: 'o/a', at: new Date(NOW - 600_000).toISOString() }));
    const f = fakeRun({ 'o/a': [pr({ number: 1, ...cr })] });
    const rows = await sweep({ run: f.run, repos: ['o/a'], dry: false, now: NOW, history, machine: 'm' });
    assert.match(rows[0].reason, /cap reached/);
});

test('wiring: the dispatcher starts the sweep hourly with the label cleanup, detached, and never merges outside mergePr', () => {
    const d = readFileSync(new URL('./dispatch-sweeps.mjs', import.meta.url), 'utf8');
    assert.match(d, /startMergeSweep\(\);\r?\n\s*const seen/);
    assert.match(d, /detached: true/);
    const m = readFileSync(new URL('./merge-sweep.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(m, /'pr', 'merge'|--admin'|--auto'/);
});

test('the list call asks for light fields only (commits and latestReviews blow GitHub\'s 500k-node limit); details come per PR', async () => {
    assert.ok(!/commits|latestReviews/.test(LIST_FIELDS));
    const f = fakeRun({ 'o/a': [pr({ number: 1 }), pr({ number: 2, isDraft: true }), pr({ number: 3, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE', name: 'test' }] })] });
    await sweep({ run: f.run, repos: ['o/a'], dry: true, now: NOW, machine: 'm' });
    const list = f.calls.find((c) => c[1] === 'list');
    assert.equal(list[list.indexOf('--json') + 1], LIST_FIELDS);
    assert.deepEqual(f.calls.filter((c) => c[1] === 'view').map((c) => c[2]), ['1']); // only the green PR needs details
});

test('prove-green gates the merge: pending and failed proofs skip it, a pass merges, and it is not asked for other actions', async () => {
    const at = async (state) => { const asked = []; const rows = await sweep({ run: fakeRun({ 'o/a': [pr({ number: 1 })] }).run, repos: ['o/a'], dry: true, now: NOW, machine: 'm', prove: (a) => { asked.push(a.pr); return { state, reason: 'because' }; } }); return { row: rows[0], asked }; };
    const pending = await at('pending');
    assert.equal(pending.row.action, 'skip');
    assert.match(pending.row.reason, /^prove-green: because/);
    assert.equal((await at('fail')).row.action, 'skip');
    const pass = await at('pass');
    assert.equal(pass.row.action, 'merge');
    assert.deepEqual(pass.asked, [1]);
});

test('the real guard check names reach the generator, only on a mergeable PR with no open human thread', () => {
    const guard = { status: 'COMPLETED', conclusion: 'FAILURE', name: 'Trusted guard / Risk guard', workflowName: 'Risk guard', startedAt: '2026-12-18T01:00:00Z' };
    const red = pr({ statusCheckRollup: [...green, guard] });
    assert.equal(plan(red).action, 'risk-ack');
    assert.equal(plan({ ...red, mergeable: 'CONFLICTING' }).action, 'skip');
    assert.equal(plan(red, { threads: () => [{ isResolved: false, author: 'alice' }] }).action, 'skip');
    const passed = { ...guard, conclusion: 'SUCCESS', startedAt: '2026-12-18T02:00:00Z' };
    const rerun = pr({ statusCheckRollup: [...green, guard, passed] });
    assert.equal(plan(rerun).action, 'risk-ack'); // no label: the old failure still counts
    assert.equal(plan({ ...rerun, labels: [{ name: 'risk-ack' }] }).action, 'merge');
    assert.equal(plan({ ...rerun, labels: [{ name: 'risk-ack' }], statusCheckRollup: [...green, guard, { ...passed, workflowName: 'Other' }] }).action, 'risk-ack');
});

test('sweep: a stale ack blocks the merge; a dry sweep never calls the generator; a generator error is logged', async () => {
    const prs = { 'o/a': [pr({ number: 1 })] };
    const stale = await sweep({ run: fakeRun(prs).run, repos: ['o/a'], dry: false, now: NOW, machine: 'm', stale: () => 'risk-ack was given to 1234567' });
    assert.deepEqual([stale[0].action, stale[0].reason], ['skip', 'risk-ack was given to 1234567']);
    const red = { 'o/a': [pr({ number: 2, statusCheckRollup: [...green, { status: 'COMPLETED', conclusion: 'FAILURE', name: 'guard / Risk guard' }] })] };
    let calls = 0;
    const boom = async () => { calls++; throw new Error('boom'); };
    await sweep({ run: fakeRun(red).run, repos: ['o/a'], dry: true, now: NOW, machine: 'm', riskAck: boom });
    assert.equal(calls, 0);
    const rows = await sweep({ run: fakeRun(red).run, repos: ['o/a'], dry: false, now: NOW, machine: 'm', riskAck: boom });
    assert.deepEqual([rows[0].result, rows[0].error], ['failed', 'boom']);
});

test('an unanswered imp review or a hold label stops the merge (bb-mcp#286)', () => {
    const at = (min) => new Date(NOW + min * 60_000).toISOString();
    const review = (verdict, min = 0, authorAssociation = 'OWNER') => ({ body: `<!-- imp-review -->\n### Imp review: ${verdict}\n`, submittedAt: at(min), authorAssociation });
    const reviews = [review('⛔ Changes needed')];
    const said = (body, over = {}) => ({ reviews, comments: [{ body, createdAt: at(5), authorAssociation: 'OWNER', ...over }] });
    assert.match(plan(pr({ reviews })).reason, /imp review asked for changes/);
    assert.equal(plan(pr({ reviews: [...reviews, review('✅ No issues found', 9)] })).action, 'merge');
    assert.equal(openImpReview({ reviews: [review('⛔ Changes needed', 0, 'NONE')] }), false, 'only our own reviews count');
    const push = (messageHeadline) => ({ reviews, commits: [{ committedDate: at(5), messageHeadline }] });
    assert.equal(openImpReview(push('fix: emit the event')), false);
    assert.equal(openImpReview(push("Merge branch 'main' into x")), true);
    assert.equal(openImpReview(said('<!-- imp-fix -->\n**r0: Pushing back:** it is emitted in events.ts')), false);
    assert.equal(openImpReview(said(`${MERGE_DECISION}\nThe finding is about part 2.`)), false);
    assert.equal(openImpReview(said(MERGE_DECISION, { authorAssociation: 'NONE' })), true);
    assert.equal(openImpReview(said('<!-- imp-fix -->\nFix round 1 failed: Fix round left feedback decisions unanswered: r0.')), true);
    for (const name of ['needs-human', 'imp:needs-human', 'imp:failed']) assert.match(plan(pr({ labels: [{ name }] })).reason, new RegExp('held by the ' + name));
});

test('staleCodeRabbitBlock: a later comment neither lifts a block nor makes it look like a person\'s (darkmoon#717)', () => {
    const r = (login, state) => ({ author: { login }, state });
    assert.equal(staleCodeRabbitBlock([r('coderabbitai', 'CHANGES_REQUESTED'), r('coderabbitai', 'COMMENTED')]), true);
    assert.equal(staleCodeRabbitBlock([r('coderabbitai', 'CHANGES_REQUESTED'), r('coderabbitai', 'APPROVED')]), false);
    assert.equal(staleCodeRabbitBlock([r('coderabbitai', 'CHANGES_REQUESTED'), r('alice', 'CHANGES_REQUESTED'), r('alice', 'COMMENTED')]), false);
});

test('a fork PR is never swept, and neither is one whose origin is unknown', () => {
    for (const isCrossRepository of [true, undefined]) assert.match(plan(pr({ isCrossRepository })).reason, /from a fork/);
    assert.ok(LIST_FIELDS.split(',').includes('isCrossRepository'));
});

test('a blank reviewDecision hides no change request, and risk:high without risk-ack is not merged', () => {
    const human = [{ state: 'CHANGES_REQUESTED', author: { login: 'alice' } }];
    assert.equal(plan(pr({ reviews: human })).reason, 'changes requested by a human');
    assert.equal(plan(pr({ labels: [{ name: 'risk:high' }] })).reason, 'risk:high without risk-ack');
    assert.equal(plan(pr({ labels: [{ name: 'risk:high' }, { name: 'risk-ack' }] })).action, 'merge');
});

test('review threads past the first page are unknown, not resolved', () => {
    const run = () => ({ code: 0, out: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } } } } }) });
    assert.throws(() => fetchThreads('o/a', 1, run), /more than 100/);
});
