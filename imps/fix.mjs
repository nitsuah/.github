#!/usr/bin/env node
// A fix round: a 9router imp answers review feedback and CI failures on its
// own open PR, so the paid hypervisor isn't woken for routine comments.
//
//   node fix.mjs <run-id> [--dry-run] [--max-rounds 2] [--slack 30]
//
// 1. Collect the PR's state with gh (no model): unresolved review threads, new
//    human comments, the imp reviewer's blocker/major findings, failing checks.
// 2. Filter the noise (bot summaries, skip/rate-limit notices, deploy previews,
//    confirmations, our own replies). Nothing left means no model runs. If
//    CodeRabbit's stale CHANGES_REQUESTED is the only blocker, CI is green and
//    every thread is resolved, comment `@coderabbitai approve` once.
// 3. Otherwise the imp decides fix / pushback / skip per item (FIX.md), in the
//    PR's own worktree, then the same gate runs with --slack extra lines.
//    A round that ends without all its decisions (turn cap, timeout) is judged by the gate too: the runner commits the
//    in-scope changes, and a pass is pushed with the unanswered threads left open (fix-salvage.mjs).
// 4. Gate passes: push, reply on every thread, resolve the fixed and skipped
//    ones (pushback stays open for the reviewer). Gate fails: the worktree is
//    reset and the PR is labelled imp:needs-human.
// After --max-rounds rounds the PR is labelled imp:needs-human instead.
import { providerLimited } from './infra.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isGithubUnavailable } from './gh-limit.mjs';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { salvageGateItem, outcomeFromPr, feedbackItems, shouldAskCodeRabbitApprove, parseFixDecisions, latestDecisiveReviews, shouldResolveFixDecision, parseBriefAuthors, fixRoundProgress, feedbackCutoff } from './lib.mjs';
import { HOME, rows, update, sh, git, runClaude, loadBrief, IMP_TOOLS, applyRiskLabel, autoCommitScoped, readHomeConfig, resolveMaxTurns } from './runner.mjs';
import { prRisk, dropStaleAck } from './checks.mjs';
import { lockPush, pushUnlocked } from './push-lock.mjs';
import { ciLogExcerpt } from './failure-excerpt.mjs';
import { expectedFamilies } from './served-model.mjs';
import { maxOnlyRefusal, runModel } from './job-model.mjs';
import { scopeProblem } from './scope.mjs';
import { answeredOnly, feedbackLeft, freshGate, salvageDecisions, salvageOn, withoutEmptyFixes } from './fix-salvage.mjs';
import { stopGate } from './fleet-stop.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const { values: o, positionals: [id] } = parseArgs({
    allowPositionals: true,
    options: {
        'dry-run': { type: 'boolean', default: false },
        'max-rounds': { type: 'string', default: '2' },
        slack: { type: 'string', default: '30' },
        minutes: { type: 'string', default: '20' },
    },
});
const dry = o['dry-run'];
if (!stopGate('fix')) process.exit(0); // before any model round or push (fleet-stop.mjs)
const r = rows().find((x) => x.id === id);
if (!r?.pr) throw new Error(`run ${id} has no PR`);
const slug = r.pr.replace(/^https:\/\/github\.com\//, '').replace(/\/pull\/\d+$/, '');
const [owner, repo] = slug.split('/');
const number = Number(r.pr.match(/\/pull\/(\d+)/)[1]);
const ghJson = (args) => {
    const res = sh('gh', args);
    // A rate limit is not "no comments" or "no checks".
    if (res.code && isGithubUnavailable(res.err)) throw new Error(`GitHub unavailable, nothing is changed: ${res.err.slice(0, 200)}`);
    return JSON.parse(res.out || 'null');
};
const say = (event, extra = {}) => console.log(JSON.stringify({ id, pr: r.pr, event, ...extra }));

const refused = maxOnlyRefusal(slug);
if (refused) {
    say('max-only-refused', { why: refused });
    process.exit(0);
}

// ── 1. collect ────────────────────────────────────────────────────────────
const pr = ghJson(['pr', 'view', String(number), '-R', slug, '--json', 'state,isDraft,mergeable,reviewDecision,headRefName,reviews']);
if (pr.state !== 'OPEN') {
    update(id, (row) => ({ outcome: row.outcome === 'closed-duplicate' ? row.outcome : outcomeFromPr({ state: pr.state }) }));
    say('closed', { state: pr.state });
    process.exit(0);
}
const threads = ghJson(['api', 'graphql', '-f', `query={repository(owner:"${owner}",name:"${repo}"){pullRequest(number:${number}){reviewThreads(first:100){nodes{id isResolved isOutdated path line comments(first:20){nodes{databaseId author{login} body}}}}}}}`,
    '--jq', '.data.repository.pullRequest.reviewThreads.nodes'])
    .map((t) => ({ ...t, comments: t.comments.nodes.map((c) => ({ ...c, author: c.author?.login || '' })) }));
const comments = ghJson(['api', `repos/${slug}/issues/${number}/comments`, '--paginate', '--jq', '[.[]|{id, author: .user.login, body, createdAt: .created_at}]']) || [];
const checks = ghJson(['pr', 'checks', String(number), '-R', slug, '--json', 'name,state,link']) || [];
for (const c of checks.filter((x) => /FAILURE|ERROR/i.test(x.state) && /actions\/runs\/\d+/.test(x.link || ''))) {
    const run = c.link.match(/actions\/runs\/(\d+)/)[1];
    c.log = sh('gh', ['run', 'view', run, '-R', slug, '--log-failed']).out;
    c.log = ciLogExcerpt(c.log);
}
const since = r.fixes?.length ? r.fixes[r.fixes.length - 1].at : r.gate?.at || null;
const items = feedbackItems({ threads, comments, checks, impReview: r.review, since, allowedAuthors: parseBriefAuthors(process.env.IMPS_BRIEF_AUTHORS) });
// A salvaged draft (imp.mjs salvage) carries its failed gate as the first item until a round passes the gate.
const salvageItem = salvageGateItem(r);
if (salvageItem) items.unshift(salvageItem);

// ── 2. nothing to do / stale CodeRabbit block / limits ───────────────────
const latestBy = latestDecisiveReviews(pr.reviews);
if (!items.length) {
    if (shouldAskCodeRabbitApprove({ reviewDecision: pr.reviewDecision, latestBy, threads, checks, askedAt: r.crApproveAskedAt })) {
        if (!dry) sh('gh', ['pr', 'comment', String(number), '-R', slug, '-b', '@coderabbitai approve']);
        if (!dry) update(id, { crApproveAskedAt: new Date().toISOString() });
        say('coderabbit-approve-asked');
        process.exit(0);
    }
    say('clean');
    process.exit(0);
}
const round = (r.fixes?.length || 0) + 1;
if (round > Number(o['max-rounds']) || pr.mergeable === 'CONFLICTING') {
    const why = pr.mergeable === 'CONFLICTING' ? 'merge conflict' : `${round - 1} fix rounds already`;
    if (!dry) {
        sh('gh', ['label', 'create', 'imp:needs-human', '-R', slug, '-c', 'd93f0b', '-d', 'An imp could not finish this; a human or the hypervisor should look', '--force']);
        sh('gh', ['pr', 'edit', String(number), '-R', slug, '--add-label', 'imp:needs-human']);
    }
    say('needs-human', { why, items: items.map((i) => i.id) });
    process.exit(0);
}
say('items', { round, items: items.map((i) => `${i.id} (${i.kind}, ${i.author})`) });
if (dry) process.exit(0);

// ── 3. the imp's round, in the PR's own worktree ─────────────────────────
// The round commits, gates and may reset by the run's accepted scope: without it, leave the worktree alone.
const held = scopeProblem(r.scope, loadBrief(r.brief, r.worktree).meta.allow, r.brief);
if (held) {
    const why = `scope not verified: ${held}`;
    sh('gh', ['label', 'create', 'imp:needs-human', '-R', slug, '-c', 'd93f0b', '-d', 'An imp could not finish this; a human or the hypervisor should look', '--force']);
    sh('gh', ['pr', 'edit', String(number), '-R', slug, '--add-label', 'imp:needs-human']);
    sh('gh', ['pr', 'comment', String(number), '-R', slug, '-b', `<!-- imp-fix -->\nNo fix round was run (${why}). The worktree was not changed. Answer the feedback by hand, or close this PR and requeue the issue.\n\nLabelled imp:needs-human.`]);
    say('needs-human', { why, items: items.map((i) => i.id) });
    process.exit(0);
}
// Others (a human, the hypervisor) may have pushed to the branch: fast-forward first.
sh('git', ['-C', r.worktree, 'fetch', '-q', 'origin', pr.headRefName]);
if (git(r.worktree, 'merge', '--ff-only', '-q', `origin/${pr.headRefName}`).code) throw new Error('worktree diverged from the PR branch; not touching it');
const before = git(r.worktree, 'rev-parse', 'HEAD').out;
const { meta: bm, prompt: base } = loadBrief(r.brief, r.worktree);
const list = items.map((i) => `### ${i.id} · ${i.kind} · ${i.author}${i.path ? ` · \`${i.path}${i.line ? `:${i.line}` : ''}\`` : ''}\n\n${i.text}`).join('\n\n');
const prompt = `${base}\n\n---\n\n${readFileSync(join(HERE, 'FIX.md'), 'utf8').replaceAll('<#PR>', `#${number}`)}\n\n## Feedback items (round ${round}, PR ${r.pr})\n\n${list}`;
const tools = IMP_TOOLS;
lockPush(r.worktree); // an older kit's worktree may have no lock of its own
// The same turn cap as a first run: at a fixed 25, over half of all rounds were cut before they could answer.
const metrics = await runClaude({
    cwd: r.worktree, prompt, model: runModel(r.model), tools, minutes: o.minutes, budget: 10, maxTurns: resolveMaxTurns(readHomeConfig()),
    transcript: join(HOME, 'runs', `${id}.fix${round}.jsonl`),
});
let decisions = parseFixDecisions(metrics.finalText, items);
const headMoved = () => git(r.worktree, 'rev-parse', 'HEAD').out !== before;
const canSalvage = salvageOn(metrics, expectedFamilies(readHomeConfig(), process.env));
const modelCommitted = headMoved();
if (!modelCommitted && canSalvage) autoCommitScoped(r.worktree, r.scope.paths, r.issue);
const runnerCommitted = !modelCommitted && headMoved();
const committed = headMoved();
decisions = withoutEmptyFixes(decisions, committed);
const runGate = () => {
    const startedAt = Date.now();
    spawnSync(process.execPath, [join(HERE, 'imp.mjs'), 'gate', id, '--slack', o.slack], { stdio: 'inherit', windowsHide: true });
    return freshGate(rows().find((x) => x.id === id).gate, { head: git(r.worktree, 'rev-parse', 'HEAD').out, startedAt });
};

const record = {
    at: new Date().toISOString(), round, items: items.map(({ id: iid, kind, author }) => ({ id: iid, kind, author })), decisions,
    committed, runnerCommitted, gate: null,
    metrics: { end: metrics.end, turns: metrics.turns, toolErrors: metrics.toolErrors, served: metrics.served, tokens: metrics.tokens, minutes: Number(((metrics.durationMs || 0) / 60000).toFixed(1)) },
};
const progress = fixRoundProgress(items, decisions);
const noThreadProgress = progress.hasThreads && progress.addressedThreads === 0;
const unanswered = progress.unanswered.length > 0;
const incomplete = noThreadProgress || unanswered;
// An incomplete round is judged by the gate, not dropped (fix-salvage.mjs).
let g = incomplete && committed && canSalvage ? runGate() : null;
const salvaged = !!g?.pass;
if (salvaged) {
    decisions = record.decisions = salvageDecisions(decisions);
    record.salvaged = true;
}
// The provider cut the round off (429, quota): it is no round, and says nothing about the PR.
if (!salvaged && providerLimited(metrics)) {
    git(r.worktree, 'reset', '-q', '--hard', before);
    if (g) update(id, { gate: r.gate || null });
    say('infra', { why: String(metrics.finalText).slice(0, 120) });
    process.exit(0);
}
if (incomplete && !salvaged) {
    let rollbackFailure = null;
    // A gate that stopped on the scope touches nothing, and neither does the rollback.
    if (committed && !g?.scopeHeld) {
        const rollback = git(r.worktree, 'reset', '-q', '--hard', before);
        if (rollback.code) rollbackFailure = (rollback.err || 'git reset failed').trim();
    }
    // The stored gate describes the code in the branch, so it goes back with the rollback.
    if (g) update(id, { gate: r.gate || null });
    record.gate = g ? { pass: false, reasons: g.reasons || [] } : null;
    const reason = (noThreadProgress
        ? 'Fix round addressed zero review threads; CI-only fixes do not count as thread progress'
        : `Fix round left feedback decisions unanswered: ${progress.unanswered.join(', ')}`)
        + (g ? `. The runner checked its changes, but the gate failed: ${(g.reasons || []).join('; ') || 'no reason recorded'}` : '');
    record.at = feedbackCutoff({ previousSince: since, failed: true, completedAt: record.at });
    if (!dry) {
        sh('gh', ['label', 'create', 'imp:failed', '-R', slug, '-c', 'b60205', '-d', 'The imp did not pass the gate; needs a new brief or a human', '--force']);
        const labelResult = sh('gh', ['pr', 'edit', String(number), '-R', slug, '--add-label', 'imp:failed']);
        const labelNote = labelResult.code === 0 ? 'Labelled imp:failed.' : `Failed to apply imp:failed label: ${labelResult.err || 'unknown GitHub CLI error'}.`;
        sh('gh', ['pr', 'comment', String(number), '-R', slug, '-b', `<!-- imp-fix -->\nFix round ${round} failed: ${reason}.${rollbackFailure ? ` Rollback also failed: ${rollbackFailure}.` : ''}\n\n${labelNote}`]);
    }
    update(id, (row) => ({ fixes: [...(row.fixes || []), { ...record, failure: reason, rollbackFailure, pushed: false }] }));
    say('gate-fail', { reasons: [reason] });
    process.exit(1);
}

// ── 4. gate, push, reply ─────────────────────────────────────────────────
let gatePass = true;
let reasons = [];
if (committed) {
    g ||= runGate();
    gatePass = !!g?.pass;
    reasons = g?.reasons || [];
}
record.gate = committed ? { pass: gatePass, reasons } : null;
if (committed && !gatePass) {
    const rollback = g?.scopeHeld ? { code: 0 } : git(r.worktree, 'reset', '-q', '--hard', before);
    const rollbackFailure = rollback.code ? (rollback.err || 'git reset failed').trim() : null;
    record.at = feedbackCutoff({ previousSince: since, failed: true, completedAt: record.at });
    sh('gh', ['label', 'create', 'imp:needs-human', '-R', slug, '-c', 'd93f0b', '-d', 'An imp could not finish this; a human or the hypervisor should look', '--force']);
    const labelResult = sh('gh', ['pr', 'edit', String(number), '-R', slug, '--add-label', 'imp:needs-human']);
    const labelNote = labelResult.code === 0 ? 'Labelled imp:needs-human.' : `Failed to apply imp:needs-human label: ${labelResult.err || 'unknown GitHub CLI error'}.`;
    sh('gh', ['pr', 'comment', String(number), '-R', slug, '-b', `<!-- imp-fix -->\nFix round ${round} didn't pass the gate, so nothing was pushed:\n\n${reasons.map((x) => `- ${x}`).join('\n')}${rollbackFailure ? `\nRollback also failed: ${rollbackFailure}.` : ''}\n\n${labelNote}`]);
    update(id, (row) => ({ fixes: [...(row.fixes || []), { ...record, rollbackFailure, pushed: false }] }));
    say('gate-fail', { reasons });
    process.exit(1);
}
if (committed) {
    // Re-class and drop any acknowledgement before the new commit is published.
    const live = sh('gh', ['pr', 'view', String(number), '-R', slug, '--json', 'labels']);
    if (live.code) throw new Error(`could not read the PR's labels, so nothing is pushed: ${live.err}`);
    const { labels } = JSON.parse(live.out);
    dropStaleAck(slug, number, labels, { run: (args) => sh('gh', args) });
    // Live labels count, so a class someone raised by hand is never written back lower.
    const level = prRisk({
        paths: git(r.worktree, 'diff', '--name-only', '--no-renames', `${r.baseSha}..HEAD`).out.split('\n').filter(Boolean),
        recorded: rows().find((x) => x.id === id).risk, labels,
    });
    update(id, { risk: level });
    applyRiskLabel(r.pr, slug, level);
    const push = pushUnlocked(r.worktree, ['-q', 'origin', `HEAD:${pr.headRefName}`]);
    if (push.code) throw new Error(`push failed: ${push.err}`);
    // The salvaged draft now passes the gate: hand it to review (CodeRabbit, bugbot, demonguard) like any imp PR.
    if (r.salvaged === true && pr.isDraft && !sh('gh', ['pr', 'ready', String(number), '-R', slug]).code) {
        update(id, { salvaged: 'ready' });
        const notified = sh('gh', ['pr', 'comment', String(number), '-R', slug, '-b', `<!-- imp-fix -->\nFix round ${round} passed the gate on this salvaged draft; marked ready for review.`]);
        if (notified.code) say('salvage-ready-comment-error', { error: String(notified.err || notified.out || 'gh pr comment failed').slice(0, 200) });
    }
}
const sha = git(r.worktree, 'rev-parse', '--short', 'HEAD').out;
const label = { fix: `Fixed in ${sha}`, pushback: 'Pushing back', skip: 'Not in this PR' };
for (const d of answeredOnly(decisions)) {
    const body = `<!-- imp-fix -->\n**${label[d.action] ?? 'Skipped'}:** ${d.reply}\n\n<sub>Fix round ${round} by an imp through 9router (run \`${id}\`).</sub>`;
    const it = items.find((x) => x.id === d.id);
    if (d.kind === 'thread') {
        sh('gh', ['api', `repos/${slug}/pulls/${number}/comments/${it.commentId}/replies`, '-f', `body=${body}`]);
        if (shouldResolveFixDecision(d))
            sh('gh', ['api', 'graphql', '-f', `query=mutation{resolveReviewThread(input:{threadId:"${d.id}"}){thread{isResolved}}}`]);
    } else if (d.kind === 'comment' || d.kind === 'review') {
        sh('gh', ['pr', 'comment', String(number), '-R', slug, '-b', body.replace('**', `**${d.id}: `)]);
    }
}
// Feedback nobody answered must still be new to the next round.
if (feedbackLeft(decisions)) record.at = feedbackCutoff({ previousSince: since, failed: true, completedAt: record.at });
// A pushed round that left nothing unanswered also ends an earlier park; otherwise a person still has to look.
if (committed) for (const l of feedbackLeft(decisions) ? ['imp:failed'] : ['imp:failed', 'imp:needs-human']) sh('gh', ['pr', 'edit', String(number), '-R', slug, '--remove-label', l]);
update(id, (row) => ({
    fixes: [...(row.fixes || []), { ...record, pushed: committed, ...(committed ? { pushedAt: new Date().toISOString() } : {}) }],
    ...(items.some((i) => i.kind === 'review') && !decisions.some((d) => d.kind === 'review' && !d.answered) ? { review: { ...row.review, handled: true } } : {}),
}));
say('done', { round, committed, decisions: decisions.map((d) => `${d.id}:${d.action}`) });
