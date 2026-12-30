// node --test imps/felguard-dead-pr.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFelguard } from './felguard.mjs';
import { deadPrTrigger, collectFindings, rewriteBrief, rebriefCount, rebriefDeadPr, linkedIssue, fixRoundsRecorded } from './felguard-dead-pr.mjs';

const now = Date.parse('2026-12-18T12:00:00Z');
const old = '2026-12-18T05:00:00Z';
const fresh = '2026-12-18T11:30:00Z';
const c = (body, createdAt = old, login = 'nitsuah') => ({ body, createdAt, author: { login } });
const BRIEF = '---\nrepo: kryptos\nissue: 384\nmaxLines: 80\nallow: docs/research/weltzeituhr.md\ntest: docker run --rm -v "{wt}:/app" -w /app node:22 node --test docs\n---\n## Goal\nWrite `docs/research/weltzeituhr.md`.\n';
const briefComment = `<!-- imp-brief -->\n\`\`\`markdown\n${BRIEF}\`\`\``;
const ROUNDS = [c('<!-- imp-fix -->\nFix round 1 failed: x'), c('<!-- imp-fix -->\nFix round 2 didn\'t pass the gate, so nothing was pushed:\n\n- diff 100 lines > 80\n- lint failed')];
const pr = (over = {}) => ({ labels: ['imp', 'imp:failed'], headRefName: 'imp/384', comments: [], commits: [], ...over });

test('trigger: failed, needs-human plus the round cap, and the exclusions', () => {
    assert.equal(deadPrTrigger(pr(), { now }).dead, true);
    assert.equal(deadPrTrigger(pr({ labels: ['imp', 'imp:needs-human'], comments: ROUNDS }), { now }).dead, true);
    assert.equal(deadPrTrigger(pr({ labels: ['imp', 'imp:needs-human'], comments: [ROUNDS[0]] }), { now }).dead, false, 'one round is not the cap');
    assert.equal(deadPrTrigger(pr({ labels: ['imp:failed'] }), { now }).dead, false, 'not an imp PR');
    assert.equal(deadPrTrigger(pr({ headRefName: 'swarm/898-x' }), { now }).dead, false);
    assert.equal(deadPrTrigger(pr(), { now, leased: true }).dead, false);
    assert.equal(fixRoundsRecorded(ROUNDS), 2);
    assert.equal(deadPrTrigger(pr({ comments: [c('hello', 'not a date')] }), { now }).dead, false, 'an unreadable date counts as recent');
});

test('trigger: a human comment or commit in the last 2 h keeps it alive; bot and marker comments do not', () => {
    assert.equal(deadPrTrigger(pr({ comments: [c('looking at this now', fresh)] }), { now }).dead, false);
    assert.equal(deadPrTrigger(pr({ comments: [c('looking at this now', old)] }), { now }).dead, true);
    assert.equal(deadPrTrigger(pr({ comments: [c('<!-- imp-review -->\nreview', fresh), c('lgtm', fresh, 'coderabbitai[bot]')] }), { now }).dead, true);
    assert.equal(deadPrTrigger(pr({ commits: [{ committedDate: fresh, messageBody: 'fix', authors: [{ login: 'nitsuah' }] }] }), { now }).dead, false);
    assert.equal(deadPrTrigger(pr({ commits: [{ committedDate: fresh, messageBody: 'Co-Authored-By: 9router imp <x>', authors: [{ login: 'nitsuah' }] }] }), { now }).dead, true);
});

test('trigger: one failed fix round waits for the second, but not for ever', () => {
    const first = (at) => c('<!-- imp-fix -->\nFix round 1 failed: Fix round addressed zero review threads', at);
    assert.deepEqual(deadPrTrigger(pr({ comments: [first(fresh)] }), { now }), { dead: false, why: 'second fix round still due' });
    assert.equal(deadPrTrigger(pr({ comments: [first(old)] }), { now }).dead, true, 'no second round within 2 h');
    assert.equal(deadPrTrigger(pr({ comments: [first(fresh), c('<!-- imp-fix -->\nFix round 2 failed: x', fresh)] }), { now }).dead, true, 'both rounds spent');
});

test('findings: review blockers, open threads, gate reasons and the last 3 human comments (truncated)', () => {
    const review = c('<!-- imp-review -->\n| | Finding | Where |\n| --- | --- | --- |\n| **major** | Wrong cap | `a.mjs:3` |\n| **nit** | style | `a.mjs:9` |');
    const long = 'x'.repeat(900);
    const f = collectFindings({ prComments: [review, ...ROUNDS, c('one'), c('two'), c('three'), c(long)], threads: [{ isResolved: false, path: 'b.mjs', body: 'fix this' }, { isResolved: true, body: 'done' }] });
    assert.ok(f.lines.includes('Review (major): Wrong cap (a.mjs:3)'));
    assert.ok(!f.lines.some((l) => /style/.test(l)));
    assert.ok(f.lines.includes('Open thread on b.mjs: fix this'));
    assert.ok(f.lines.includes('Gate: diff 100 lines > 80'));
    assert.equal(f.gateCap, 80);
    const comments = f.lines.filter((l) => l.startsWith('Comment: '));
    assert.equal(comments.length, 3);
    assert.ok(comments.every((l) => l.length <= 'Comment: '.length + 600));
});

test('brief rewrite: pitfalls appended, maxLines +25%, inserted from the gate cap when missing, fences made safe', () => {
    const next = rewriteBrief(BRIEF, { pr: 12, findings: ['Gate: diff 100 lines > 80', 'a ```code``` b'], gateCap: 80 });
    assert.match(next, /^maxLines: 100$/m);
    assert.match(next, /### Known pitfalls \(from PR #12\)\n.*\n- Gate: diff 100 lines > 80\n- a ~~~code~~~ b\n$/s);
    assert.match(next, /^repo: kryptos$/m);
    assert.match(rewriteBrief(BRIEF.replace('maxLines: 80\n', ''), { pr: 1, gateCap: 60 }), /^maxLines: 75$/m);
    assert.match(rewriteBrief(BRIEF.replace('maxLines: 80', 'maxLines: 200'), { pr: 1, gateCap: 80 }), /^maxLines: 250$/m, 'the larger of the brief and the gate cap');
    assert.match(rewriteBrief(BRIEF, { pr: 1, gateCap: 180 }), /^maxLines: 225$/m, 'the gate floors small caps at 180');
    assert.match(rewriteBrief(BRIEF, { pr: 1, findings: ['x'] }), /^maxLines: 80$/m, 'no gate cap, no bump');
    assert.equal(rewriteBrief('no front matter', { pr: 1 }), null);
    assert.deepEqual(rebriefCount([c('<!-- dead-pr-rebrief {"pr":5,"n":1} -->'), c('<!-- dead-pr-rebrief {"pr":9,"n":2} -->')], 9), { n: 2, has: true });
    assert.equal(linkedIssue('Fixes #384\n'), 384);
});

/** GitHub stand-in: one issue with a brief, one PR. */
function fakeGh({ issueComments = [c(briefComment)], issueState = 'OPEN', prComments = ROUNDS, prLabels = ['imp', 'imp:failed'], prBody = 'Fixes #384' } = {}) {
    const calls = [];
    const gh = (args) => {
        calls.push(args);
        const [a, b] = args;
        if (a === 'search') {
            const label = args[args.indexOf('--label') + 1];
            return { code: 0, out: a === 'search' && b === 'prs' && prLabels.includes(label) ? JSON.stringify([{ repository: { name: 'kryptos' }, number: 12, updatedAt: old }]) : '[]' };
        }
        if (a === 'pr' && b === 'view') return { code: 0, out: JSON.stringify({ title: 'docs: y', body: prBody, headRefName: 'imp/384', labels: prLabels.map((name) => ({ name })), comments: prComments, commits: [], mergeStateStatus: 'CLEAN', statusCheckRollup: [] }) };
        if (a === 'issue' && b === 'view') return { code: 0, out: JSON.stringify({ state: issueState, labels: [{ name: 'imp:pr' }], comments: issueComments }) };
        if (a === 'api') return { code: 0, out: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: false, comments: { nodes: [{ path: 'docs/x.md', body: 'wrong heading' }] } }] } } } } }) };
        return { code: 0, out: '[]' };
    };
    return { gh, calls };
}
const withHome = async (fn) => { const home = mkdtempSync(join(tmpdir(), 'fg-dead-')); try { return await fn(home); } finally { rmSync(home, { recursive: true, force: true }); } };
const rows = (home) => readFileSync(join(home, 'felguard.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('cycle: the dead PR is closed, the brief gets pitfalls and a counter, imp:pr swaps for imp:ready', () => withHome(async (home) => {
    const { gh, calls } = fakeGh();
    const r = await runFelguard({ gh, home, now, max: 6 });
    assert.equal(r.resolved, 1);
    const close = calls.find((x) => x[0] === 'pr' && x[1] === 'close');
    assert.deepEqual(close.slice(0, 5), ['pr', 'close', '12', '-R', 'nitsuah/kryptos']);
    assert.match(close[close.indexOf('--comment') + 1], /^<!-- imp-triage -->/);
    const brief = calls.find((x) => x[0] === 'issue' && x[1] === 'comment');
    const body = brief[brief.indexOf('--body') + 1];
    assert.match(body, /^<!-- imp-brief -->/);
    assert.match(body, /### Known pitfalls \(from PR #12\)/);
    assert.match(body, /Open thread on docs\/x\.md: wrong heading/);
    assert.match(body, /^maxLines: 100$/m);
    assert.match(body, /<!-- dead-pr-rebrief \{"pr":12,"n":1\} -->/);
    const edit = calls.find((x) => x[0] === 'issue' && x[1] === 'edit');
    assert.ok(edit.includes('imp:ready') && edit.slice(edit.indexOf('--remove-label')).includes('imp:pr'));
    const ev = rows(home).find((x) => x.event === 'dead-imp-rebrief');
    assert.equal(ev.status, 'applied');
    assert.equal(ev.rebriefs, 1);
}));

test('cap: after 2 re-briefs the PR is closed and the issue goes to imp:needs-human, no new brief', () => withHome(async (home) => {
    const seen = [c(briefComment), c('<!-- imp-brief -->\nx\n<!-- dead-pr-rebrief {"pr":3,"n":1} -->'), c('<!-- imp-brief -->\nx\n<!-- dead-pr-rebrief {"pr":7,"n":2} -->')];
    const { gh, calls } = fakeGh({ issueComments: seen });
    await runFelguard({ gh, home, now, max: 6 });
    assert.ok(calls.some((x) => x[0] === 'pr' && x[1] === 'close'));
    assert.ok(!calls.some((x) => x[0] === 'issue' && x[1] === 'comment'));
    const edit = calls.find((x) => x[0] === 'issue' && x[1] === 'edit');
    assert.ok(edit.slice(0, edit.indexOf('--remove-label')).includes('imp:needs-human'));
    assert.equal(rows(home).find((x) => x.event === 'dead-imp-rebrief').status, 'needs-human');
}));

test('idempotent: a retry after a failed close does not post a second brief', () => {
    const issueComments = [c(briefComment), c('<!-- imp-brief -->\nx\n<!-- dead-pr-rebrief {"pr":12,"n":1} -->')];
    const { gh, calls } = fakeGh({ issueComments });
    const r = rebriefDeadPr({ gh, slug: 'nitsuah/kryptos', pr: 12, prData: { body: 'Fixes #384', comments: ROUNDS } });
    assert.equal(r.status, 'applied');
    assert.ok(!calls.some((x) => x[0] === 'issue' && x[1] === 'comment'));
});

test('dry-run: reported, nothing written to GitHub or the log', () => withHome(async (home) => {
    const { gh, calls } = fakeGh();
    const seen = [];
    await runFelguard({ gh, home, now, max: 6, dry: true, log: (row) => seen.push(row) });
    assert.ok(!calls.some((x) => (x[0] === 'pr' && x[1] === 'close') || (x[0] === 'issue' && ['comment', 'edit'].includes(x[1]))));
    const row = seen.find((x) => x.event === 'dead-imp-rebrief');
    assert.equal(row.status, 'dry');
    assert.equal(row.would, 'applied');
    assert.ok(!existsSync(join(home, 'felguard.jsonl')));
}));

test('dry-run at the cap: reports would needs-human and changes nothing', () => {
    const issueComments = [c(briefComment), c('<!-- imp-brief -->\nx\n<!-- dead-pr-rebrief {"pr":3,"n":1} -->'), c('<!-- imp-brief -->\nx\n<!-- dead-pr-rebrief {"pr":7,"n":2} -->')];
    const { gh, calls } = fakeGh({ issueComments });
    const r = rebriefDeadPr({ gh, slug: 'nitsuah/kryptos', pr: 12, prData: { body: 'Fixes #384', comments: ROUNDS }, dry: true });
    assert.equal(r.status, 'dry');
    assert.equal(r.would, 'needs-human');
    assert.ok(!calls.some((x) => (x[0] === 'pr' && x[1] === 'close') || (x[0] === 'issue' && ['comment', 'edit'].includes(x[1]))));
});

test('no brief or closed issue falls through to the normal ladder; the kill switch skips the remedy', () => withHome(async (home) => {
    const a = fakeGh({ issueComments: [] });
    await runFelguard({ gh: a.gh, home, now, max: 6 });
    assert.ok(!a.calls.some((x) => x[0] === 'pr' && x[1] === 'close'));
    assert.ok(rows(home).some((x) => x.event === 'dead-imp-skip' && x.why === 'no brief on the issue'));
    process.env.IMPS_DEAD_PR_REBRIEF = '0';
    try {
        const b = fakeGh();
        await runFelguard({ gh: b.gh, home, now: now + 1000, max: 6 });
        assert.ok(!b.calls.some((x) => x[0] === 'pr' && x[1] === 'close'));
    } finally { delete process.env.IMPS_DEAD_PR_REBRIEF; }
}));

test('no linked issue, a closed issue, or a brief that fails lint is skipped without touching anything', () => {
    const slug = 'nitsuah/kryptos';
    const data = { body: 'Fixes #384', comments: ROUNDS };
    const closed = fakeGh({ issueState: 'CLOSED' });
    assert.deepEqual(rebriefDeadPr({ gh: closed.gh, slug, pr: 12, prData: data }), { status: 'skipped', why: 'issue is closed' });
    assert.equal(rebriefDeadPr({ gh: closed.gh, slug, pr: 12, prData: { body: 'nothing', comments: [] } }).why, 'no linked issue');
    const bad = fakeGh({ issueComments: [c(briefComment.replace('test: ', 'tset: '))] });
    assert.equal(rebriefDeadPr({ gh: bad.gh, slug, pr: 12, prData: data }).why, 'rewritten brief failed lint');
    for (const f of [closed, bad]) assert.ok(!f.calls.some((x) => (x[0] === 'pr' && x[1] === 'close') || (x[0] === 'issue' && ['comment', 'edit'].includes(x[1]))));
});

test('a failed label edit leaves the PR open so the next cycle retries', () => {
    const f = fakeGh();
    const gh = (args) => (args[0] === 'issue' && args[1] === 'edit' ? { code: 1, out: '' } : f.gh(args));
    const r = rebriefDeadPr({ gh, slug: 'nitsuah/kryptos', pr: 12, prData: { body: 'Fixes #384', comments: ROUNDS } });
    assert.equal(r.status, 'error');
    assert.ok(!f.calls.some((x) => x[0] === 'pr' && x[1] === 'close'));
});

test('a failed read leaves the dead PR alone: no close, and no rung of the normal ladder either', () => withHome(async (home) => {
    const f = fakeGh({ prLabels: ['imp', 'imp:needs-human'] });
    const gh = (args) => (args[1] === 'graphql' ? { code: 1, out: 'HTTP 502' } : f.gh(args));
    await runFelguard({ gh, home, now, max: 6 });
    assert.ok(rows(home).some((x) => x.event === 'dead-imp-skip' && x.why === 'threads unreadable'));
    assert.ok(!f.calls.some((x) => x[0] === 'pr' && ['close', 'edit', 'comment'].includes(x[1])));
}));
