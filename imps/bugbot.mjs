#!/usr/bin/env node
// bugbot: early backup reviewer when CodeRabbit is stalling a PR (not alongside it).
//
//   node bugbot.mjs sweep  [--dry-run] [--max 2]        every open PR in the owner's repos
//   node bugbot.mjs review <owner/repo#n> [--dry-run] [--force]
//          --force reviews even when CodeRabbit is not stalled. On a head that already has a verdict it works once,
//          and only for a `comment` whose findings were all accepted as pushbacks (canRerollVerdict).
//   node bugbot.mjs status <owner/repo#n>               print CodeRabbit state and the review gate
//
// Per PR, each sweep (default: only when CodeRabbit is stalled; `bugbot.always=true` or IMPS_BUGBOT_ALWAYS=1 is opt-in):
//   1. Skip drafts, forks, skipLabel, skipRepos, other bots, and Dependabot PRs that are lockfile-only
//      when the file list is cheap to read. Rate-limit text stalls at once; a silent new head after
//      5 min or a pending CodeRabbit check after 10 min also stalls. Stalled PRs are reviewed first.
//   2. If the head has no bugbot verdict and CodeRabbit is stalled, one adversarial 9router review.
//   3. If bugbot approved the stalled head (no open threads, checks green), post a GitHub APPROVE
//      (or keep the `bugbot` success status if self-approval is blocked) and dismiss CodeRabbit's
//      stale CHANGES_REQUESTED. A fresh CodeRabbit review is never dismissed.
//   4. On blocker/major findings: one auto-fix (≤30 lines, PR branch only) or a hand-back comment.
// Kill switch: IMPS_BUGBOT=0. Events go to ~/.imps/bugbot.jsonl. Contract: imps/STANDARD.md § Bugbot.
// Arguments, config and gh are in bugbot-ctx.mjs, the PR snapshot in bugbot-pr.mjs, thread replies in bugbot-threads.mjs,
// head-bound writes in bugbot-head.mjs, the review run and carried verdicts in bugbot-review.mjs.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { maxRisk } from './lib.mjs';
import { prRisk, fetchPrPaths, fetchAckEvents, ownerAcknowledged, riskMergeGate } from './checks.mjs';
import { HOME, chat, rows, machineName } from './runner.mjs';
import { mergedByAgentCommitBody, mergePr, HOLD_LABELS } from './merge.mjs';
import { roleGate } from './roles.mjs';
import {
    STATUS_CONTEXT, codeRabbitStatus, bugbotVerdictFor, shouldDismissCodeRabbit,
    reviewGate, sweepCandidates, prioritizeCandidates, shouldReviewHead, shouldApproveInPlace, isDependabot, isLockfileOnly,
    canAutoFix, autofixAttempts, recentOutage, buildHandoffComment, alreadyHandedBack, handBackDue, findingsFromThreads, actionableFindings, isImpPr,
    reviewsInLastDay, THREAD_MARK,
    settledFindings, canClearVerdict, acceptedOutside, outsideFindings, APPROVE_ASK_MARK, shouldAskCodeRabbitApproval,
    canRerollVerdict, shouldSupersedePartial,
    planUnjam, unjamRecord, unjamHeads, UNJAM_HOLD_REASONS,
    matchesSettled,
} from './bugbot-lib.mjs';
import { standoffPlan, standoffRecord, plainText, STANDOFF_MARK, FOLLOWUP_MARK } from './standoff-lib.mjs';
import { DEFAULT_MODEL, maxOnlyRefusal } from './job-model.mjs';
import { o, positionals, C, always, owner, sweepOwners, log, events, gh, ghJson } from './bugbot-ctx.mjs';
import { loadPr, riskFacts, ackAddedAfter } from './bugbot-pr.mjs';
import { riskScan } from './risk-scan.mjs';
import { riskHunks, riskPrompt, parseRiskReview, riskDecision, coverageGap, modelText } from './bugbot-risk.mjs';
import { answerThreads, answerOutside, resolveThread } from './bugbot-threads.mjs';
import { eachLimit } from './sweep.mjs';
import { loadTiers } from './tiers.mjs';
import { applyAutoFix } from './bugbot-fixrun.mjs';
import { followupSweep } from './followup.mjs';
import { isSwarmBranch } from './lease.mjs';
import { ghOnHead, trustedAuthors, statusDescription, writeStatus, dismissCodeRabbit } from './bugbot-head.mjs';
import { runReview, carryOverVerdict } from './bugbot-review.mjs';
import { stopGate } from './fleet-stop.mjs';

const [cmd = 'sweep', target] = positionals;

const standoffOn = () => process.env.IMPS_STANDOFF !== '0';
const standoffDismissed = (url) => events().filter((e) => e.event === 'bugbot-standoff' && e.stage === 'dismissed' && e.pr === url).map((e) => e.sha);

function assess(pr) {
    const crStatus = codeRabbitStatus({ headSha: pr.headSha, headAt: pr.headAt, reviews: pr.reviews, comments: pr.comments, checks: pr.checks, graceMinutes: C.graceMinutes, pendingMaxMinutes: C.pendingMaxMinutes });
    const bugbot = bugbotVerdictFor(pr.reviews, pr.headSha, { trustedAuthors: trustedAuthors() });
    const gate = reviewGate({ crApprovedHead: pr.crApprovedHead, crBlocksHead: pr.crBlocksHead, bugbotApprovedHead: pr.bugbotApprovedHead, crStatus, bugbot, openThreads: pr.openThreads, checksGreen: pr.checksGreen });
    const standoff = standoffPlan({ pr, bugbot, enabled: standoffOn(), dismissedHeads: standoffDismissed(pr.url) });
    const dismiss = shouldDismissCodeRabbit({ crLatestState: pr.crLatestState, crStatus, bugbot, openThreads: pr.openThreads, checksGreen: pr.checksGreen, standoff });
    return { crStatus, bugbot, gate, dismiss, standoff };
}

const unjamEnabled = () => process.env.IMPS_UNJAM !== '0' && C.unjam !== false;

const riskReviews = new Map(); // head -> result, so the model runs once per head in a sweep

/** The rule scan, then (only if it is clean) the focused model review, on this head. Never throws. */
async function riskReviewFor(pr) {
    const key = `${pr.url}@${pr.headSha}`;
    if (riskReviews.has(key)) return riskReviews.get(key);
    let out = { ok: false, sha: pr.headSha, reason: 'risk review failed' };
    try {
        // Everything is pinned to the head: the file list and the diff both come from compare/<base>...<head>.
        const files = fetchPrPaths(pr.slug, pr.number, { run: gh, base: pr.baseRef, head: pr.headSha });
        if (files.error || !pr.baseRef) throw new Error(`file list unavailable: ${files.error || 'no base ref'}`);
        const d = gh(['api', `repos/${pr.slug}/compare/${pr.baseRef}...${pr.headSha}`, '-H', 'Accept: application/vnd.github.diff']);
        if (d.code || !d.out.trim()) throw new Error(`diff unavailable: ${d.err || 'empty diff'}`);
        const scan = riskScan(d.out);
        const gap = coverageGap({ paths: files.paths, diff: d.out, scan });
        if (gap) throw new Error(gap);
        let review = { verdict: null, items: [] };
        let hunks = { text: '', truncated: false };
        if (!scan.files.length) throw new Error('no hold-class file in the diff');
        if (!scan.findings.length) {
            hunks = riskHunks(d.out, scan.files);
            review = parseRiskReview(modelText(await chat({ model: o.model || DEFAULT_MODEL, maxTokens: 4000, minutes: 8, stream: true, prompt: riskPrompt({ slug: pr.slug, number: pr.number, title: pr.title, headSha: pr.headSha, hunks, scan }) })));
        }
        out = { ...riskDecision({ scan, review, truncated: hunks.truncated, headSha: pr.headSha }), verdict: review.verdict, itemCount: review.items.length, scan };
    } catch (e) { out.error = String(e.message || e).slice(0, 200); }
    log({ event: 'bugbot-risk-review', pr: pr.url, sha: pr.headSha, ok: out.ok, reason: out.reason, error: out.error });
    riskReviews.set(key, out);
    return out;
}

/** Gets a PR past a stalled or approving CodeRabbit (planUnjam). Returns the action taken, or null. */
async function unjam(pr, a) {
    const ackedHeads = unjamHeads(pr.comments, trustedAuthors());
    // Cheap exits first: the risk lookups below cost API calls.
    if (!unjamEnabled() || (!ackedHeads.length && !((a.crStatus.stalled || (a.crStatus.state === 'approved' && !(pr.labels || []).some((l) => (l.name || l) === 'risk-ack'))) && a.bugbot && !pr.openThreads))) return null;
    const facts = riskFacts(pr);
    const input = {
        headSha: pr.headSha, crStatus: a.crStatus, bugbot: a.bugbot, openThreads: pr.openThreads, checksGreen: pr.checksGreen,
        otherChecksGreen: pr.otherChecksGreen, ...facts, labels: pr.labels, ackedHeads,
        trustedAuthor: [owner, ...trustedAuthors()].some((x) => x.toLowerCase() === pr.author.toLowerCase()),
        crossRepository: pr.crossRepository, humanBlocks: pr.humanBlocks, conflicting: pr.conflicting,
        baseRef: pr.baseRef, defaultBranch: pr.defaultBranch, headRef: pr.headRef,
        ackAddedAfterHead: ackedHeads.length && ackedHeads.at(-1) !== pr.headSha ? ackAddedAfter(pr) : false,
        historyComplete: pr.reviewHistoryComplete && pr.commentsComplete,
    };
    // The model review costs a call: run it only when the PR would be acked once the review passes.
    let riskReview = null;
    if (UNJAM_HOLD_REASONS.includes(facts.holdReason) && planUnjam({ ...input, riskReview: { ok: true, sha: pr.headSha } }).action === 'ack') riskReview = await riskReviewFor(pr);
    const plan = planUnjam({ ...input, riskReview });
    if (plan.action === 'none') {
        log({ event: 'bugbot-unjam-wait', pr: pr.url, sha: pr.headSha, reason: plan.reason });
        return null;
    }
    if (o['dry-run']) {
        console.log(`would unjam ${pr.url}: ${plan.action} (${plan.reason})`);
        return `would-${plan.action}`;
    }
    const done = (res, action) => {
        const state = res.deferred ? 'deferred' : res.code ? 'failed' : 'ok'; // deferred: no merge role here, the PR is labelled imps:merge-ready
        log({ event: state === 'failed' ? 'bugbot-error' : `bugbot-unjam-${action}${state === 'deferred' ? '-deferred' : ''}`, pr: pr.url, sha: pr.headSha, reason: plan.reason, error: res.code ? res.err.slice(0, 200) : undefined });
        return state === 'ok' ? `unjam-${action}` : `unjam-${action}-${state}`;
    };
    const edit = (...args) => gh(['pr', 'edit', String(pr.number), '-R', pr.slug, ...args]);
    if (plan.action === 'drop-ack') return done(edit('--remove-label', 'risk-ack'), 'drop-ack');
    if (plan.action === 'ack') {
        // The record goes first: an ack without one is never added.
        // Both writes re-read the head first: if it moved since the review, nothing is posted and no label is added.
        const record = ghOnHead(pr, pr.headSha, ['pr', 'comment', String(pr.number), '-R', pr.slug, '--body', unjamRecord({ headSha: pr.headSha, risk: 'high', crStatus: a.crStatus, bugbot: a.bugbot, riskReview, scan: riskReview?.scan })]);
        if (record.code) return done(record, 'ack');
        gh(['label', 'create', 'risk-ack', '-R', pr.slug, '--color', 'B60205']); // already there on most repos
        return done(ghOnHead(pr, pr.headSha, ['pr', 'edit', String(pr.number), '-R', pr.slug, '--add-label', 'risk-ack']), 'ack');
    }
    dismissCodeRabbit(pr, a.crStatus.state);
    // Every agent merge carries the Merged-by-agent trailer (merge-audit flags a merge without one); no machine name, no merge.
    const commits = ghJson(['pr', 'view', String(pr.number), '-R', pr.slug, '--json', 'commits'])?.commits;
    const mergeBody = mergedByAgentCommitBody(commits, machineName());
    if (!mergeBody) return done({ code: 1, err: 'no machine name for the Merged-by-agent trailer' }, 'merge');
    return done(mergePr({ run: (args) => ghOnHead(pr, pr.headSha, args), repo: pr.slug, pr: pr.number, headSha: pr.headSha, body: mergeBody }), 'merge');
}

function postHandoff(pr, findings, reason) {
    const isImp = isImpPr(pr.labels);
    const body = buildHandoffComment({ sha: pr.headSha, findings, autoFixReason: reason, isImp });
    if (o['dry-run']) { console.log(body); return 'handoff-dry-run'; }
    const res = gh(['pr', 'comment', String(pr.number), '-R', pr.slug, '--body', body]);
    if (res.code) { log({ event: 'bugbot-error', pr: pr.url, sha: pr.headSha, error: `handoff failed: ${res.err.slice(0, 200)}` }); return 'handoff-failed'; }
    if (!isImp) {
        gh(['label', 'create', 'needs-human', '-R', pr.slug, '-c', 'd93f0b', '-d', 'Needs a human; bugbot could not auto-fix', '--force']);
        gh(['pr', 'edit', String(pr.number), '-R', pr.slug, '--add-label', 'needs-human']);
    }
    log({ event: 'bugbot-handoff', pr: pr.url, sha: pr.headSha, reason, isImp });
    return isImp ? 'handed-back' : 'needs-human';
}

async function fixOrHandBack(pr, findings) {
    if (isSwarmBranch(pr.headRef)) return null; // reviewed, never pushed to: the swarm lead owns swarm/* branches
    if (alreadyHandedBack(pr.comments, pr.headSha) && autofixAttempts(events(), pr.url, pr.headSha).thisHead) return null;
    if (recentOutage(events(), pr.url)) return null; // no model to ask: neither an attempt nor a hand-back
    const paths = fetchPrPaths(pr.slug, pr.number, { run: gh, base: pr.baseRef, head: pr.headSha });
    const def = (gh(['api', `repos/${pr.slug}`, '--jq', '.default_branch']).out || '').trim();
    const attempts = autofixAttempts(events(), pr.url, pr.headSha);
    const prPaths = paths.currentPaths || paths.paths || [];
    const settled = settledFindings(pr.threads);
    const open = findings.filter((f) => !matchesSettled(f, settled));
    const gate = canAutoFix({ fork: !!pr.crossRepository, isDefaultBranch: !!pr.headRef && pr.headRef === def, findings: open, prPaths, attemptsThisHead: attempts.thisHead, attemptsToday: attempts.today });
    if (gate.ok && o['dry-run']) { log({ event: 'bugbot-autofix-attempt', pr: pr.url, sha: pr.headSha, dryRun: true }); return 'autofix-dry-run'; }
    if (gate.ok) {
        const applied = await applyAutoFix(pr, open, prPaths, def);
        if (applied.ok) return 'autofixed';
        if (applied.outage) return null; // tried again after recentOutage's wait
        gate.reason = applied.reason;
    } else log({ event: 'bugbot-autofix-skip', pr: pr.url, sha: pr.headSha, reason: gate.reason });
    return handBackDue({ findings: open, comments: pr.comments, sha: pr.headSha }) ? postHandoff(pr, open, gate.reason) : null;
}

/** The review-standoff lane (standoff-lib.mjs): follow-ups, the once-per-head record, then resolve + dismiss. */
async function standoffStep(pr, a) {
    const p = a.standoff;
    if (p.stage === 'none' && !/one per head/.test(p.reason)) return null;
    const note = (stage, extra = {}) => log({ event: 'bugbot-standoff', stage, pr: pr.url, sha: pr.headSha, reason: p.reason, classes: p.threads.map((x) => x.cls), ...extra, dryRun: o['dry-run'] || undefined });
    note(p.stage);
    // A non-imp PR has no fix loop to own its actionable threads (fix.mjs only runs on imp PRs): bugbot fixes them itself,
    // through the same gated auto-fix as its own findings (caps, attempt log, dry-run), or hands back once per head.
    if (p.stage === 'route-fix' && !isImpPr(pr.labels)) {
        const open = p.threads.filter((x) => x.cls === 'actionable-code' && !x.t.isResolved).map((x) => x.t);
        const findings = actionableFindings(open); // nothing mappable: leave the threads alone rather than hand back an empty list
        const acted = findings.length ? await fixOrHandBack(pr, findings) : null;
        if (acted) return acted;
    }
    if (o['dry-run'] || !['file-followups', 'record', 'dismiss'].includes(p.stage)) return null;
    const reply = (t, body) => !gh(['api', 'graphql', '-f', 'query=mutation($t:ID!,$b:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$t,body:$b}){comment{id}}}', '-f', `t=${t.id}`, '-f', `b=${body}`]).code;
    if (p.stage === 'file-followups') {
        gh(['label', 'create', 'felguard:followup', '-R', pr.slug, '-c', 'c5def5', '-d', 'A review concern kept as its own issue (felguard/grooming)', '--force']);
        for (const t of p.followups.slice(0, 3)) {
            const ask = plainText(t.comments[0]?.body).trim();
            const cls = p.threads.find((x) => x.t === t)?.cls;
            const title = `Follow-up from PR #${pr.number}: ${ask.replace(/[*_`#]/g, '').split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 80) || 'review concern'}`;
            const made = gh(['issue', 'create', '-R', pr.slug, '--title', title, '--label', 'felguard:followup', '--body',
                `Kept from a review thread on ${pr.url} (\`${t.path || ''}${t.line ? `:${t.line}` : ''}\`), classed **${cls}**: not something that PR's diff can do, so it gets its own issue instead of being dropped.\n\n> ${ask.slice(0, 1500).replace(/\n/g, '\n> ')}`]);
            const url = String(made.out || '').trim();
            const num = url.match(/\/issues\/(\d+)/)?.[1];
            if (num && reply(t, `${FOLLOWUP_MARK} #${num} -->\nKept as follow-up ${url} (${cls}); it is outside what this PR's diff can change.`)) note('followup-filed', { issue: Number(num), cls });
        }
        return 'standoff-followups';
    }
    if (p.stage === 'record') {
        const res = gh(['pr', 'comment', String(pr.number), '-R', pr.slug, '--body', standoffRecord({ headSha: pr.headSha, threads: p.threads, checks: pr.checks.length })]);
        return res.code ? 'standoff-record-failed' : 'standoff-recorded';
    }
    if (!a.dismiss.ok || a.dismiss.path !== 'standoff') return null;
    const record = pr.comments.filter((c) => String(c.body || '').includes(STANDOFF_MARK) && c.body.includes(pr.headSha)).at(-1);
    for (const t of p.resolve) if (reply(t, `Resolved by the review standoff (${p.threads.find((x) => x.t === t)?.cls}); see the bugbot-standoff record on this PR.`)) resolveThread(t.id);
    dismissCodeRabbit(pr, a.dismiss.reason, { before: record?.createdAt || new Date().toISOString() });
    note('dismissed');
    return 'standoff-dismissed';
}

let selfLogin; // the token's login, read once per process; null when gh could not tell
function isSelfAuthored(pr) {
    if (selfLogin === undefined) { const r = gh(['api', 'user', '--jq', '.login']); selfLogin = r.code ? null : r.out.trim().toLowerCase(); }
    return !!selfLogin && selfLogin === String(pr.author || '').toLowerCase();
}

/** Approve a stalled head in place of CodeRabbit, then dismiss a stale CHANGES_REQUESTED. */
function signOff(pr, a) {
    const want = shouldApproveInPlace({
        crStatus: a.crStatus, bugbot: a.bugbot, openThreads: pr.openThreads, checksGreen: pr.checksGreen,
        alreadyApproved: pr.bugbotApprovedHead,
    });
    let approved = !!pr.bugbotApprovedHead;
    if (want.ok && !approved && !o['dry-run']) {
        const body = `<!-- bugbot sha=${pr.headSha} verdict=approve scope=full -->\nBugbot approved this head in place of a stalled CodeRabbit.`;
        // GitHub refuses a review by the PR's own author (422): skip the call and keep the success status instead.
        const self = isSelfAuthored(pr);
        const res = self ? { code: 1, err: '' } : ghOnHead(pr, pr.headSha, ['api', `repos/${pr.slug}/pulls/${pr.number}/reviews`, '-X', 'POST', '--input', '-'], {
            input: JSON.stringify({ commit_id: pr.headSha, event: 'APPROVE', body }),
        });
        if (res.code) {
            if (!self) log({ event: 'bugbot-approve-blocked', pr: pr.url, sha: pr.headSha, error: res.err.slice(0, 200) });
            else if (!events().some((e) => e.event === 'bugbot-approve-skip-self' && e.pr === pr.url && e.sha === pr.headSha)) log({ event: 'bugbot-approve-skip-self', pr: pr.url, sha: pr.headSha });
            writeStatus(pr, 'success', statusDescription('approve', a.bugbot?.scope === 'partial'), a.bugbot?.url);
        } else {
            log({ event: 'bugbot-approve', pr: pr.url, sha: pr.headSha });
            approved = true;
            pr.bugbotApprovedHead = true;
        }
    }
    if (a.dismiss.ok && !o['dry-run']) dismissCodeRabbit(pr, a.crStatus.state);
    else if ((want.ok || a.dismiss.ok) && o['dry-run']) console.log(`would ${want.ok ? 'approve' : ''}${want.ok && a.dismiss.ok ? ' and ' : ''}${a.dismiss.ok ? 'dismiss CodeRabbit' : ''}`);
    if (want.ok || a.dismiss.ok) return approved ? 'approved' : a.dismiss.ok ? 'dismissed-coderabbit' : 'signed-off';
    return null;
}

/** One PR: review the head when shouldReviewHead says so, then lift a stalled CodeRabbit block if the gate passed. */
async function handle(slug, number, { force = false, budget = { left: Infinity }, pr: preloaded } = {}) {
    const maxOnly = maxOnlyRefusal(slug);
    if (maxOnly) {
        log({ event: 'bugbot-max-only-refused', pr: `${slug}#${number}`, reason: maxOnly });
        return { pr: `${slug}#${number}`, action: 'none' };
    }
    let pr = preloaded || loadPr(slug, number);
    if (pr.state !== 'OPEN' || pr.isDraft) return { pr: pr.url, action: 'none', reason: pr.isDraft ? 'draft' : pr.state.toLowerCase() };
    if (pr.crossRepository) return { pr: pr.url, action: 'none', reason: 'fork' };
    if (isDependabot(pr.author)) {
        const files = fetchPrPaths(pr.slug, pr.number, { run: gh, base: pr.baseRef, head: pr.headSha });
        if (!files.error && isLockfileOnly(files.currentPaths.length ? files.currentPaths : files.paths)) {
            log({ event: 'bugbot-skip', pr: pr.url, sha: pr.headSha, reason: 'dependabot lockfile-only' });
            return { pr: pr.url, action: 'none', reason: 'dependabot lockfile-only' };
        }
    }
    // Replies on our own threads first: they unblock a PR sooner than a new review does.
    if (await answerThreads(pr, budget) && !o['dry-run']) pr = loadPr(slug, number);
    let a = assess(pr);
    // Every finding of a request_changes head verdict answered on its thread (fixed or accepted pushback):
    // record a cleared verdict for the same head instead of waiting for a new commit.
    if (a.bugbot?.verdict === 'request_changes' && !o['dry-run']) {
        const review = pr.reviews.find((r) => r.url === a.bugbot.url);
        if (await answerOutside(pr, review, budget)) pr = loadPr(slug, number);
        const accepted = acceptedOutside(outsideFindings(review?.body), { sha: pr.headSha, comments: pr.comments, trusted: trustedAuthors() });
        // Threads past the first page are unread, so any of them may be an open finding.
        const unread = pr.openThreads - pr.threads.filter((t) => !t.isResolved).length;
        const openBugbot = unread + pr.threads.filter((t) => !t.isResolved && String(t.comments[0]?.body || '').includes(THREAD_MARK)).length;
        if (canClearVerdict({ verdict: a.bugbot.verdict, scope: a.bugbot.scope, openBugbotThreads: openBugbot, reviewBody: review?.body, accepted })) {
            const body = `<!-- bugbot sha=${pr.headSha} verdict=comment scope=full -->\n### Bugbot review: 💬 Findings answered\n\nEvery finding from the [earlier review](${a.bugbot.url}) of this commit was answered and accepted, so the verdict is cleared.\n\n<sub>bugbot</sub>`;
            const post = ghOnHead(pr, pr.headSha, ['api', `repos/${pr.slug}/pulls/${pr.number}/reviews`, '-X', 'POST', '--input', '-', '--jq', '.html_url'], {
                input: JSON.stringify({ commit_id: pr.headSha, event: 'COMMENT', body }),
            });
            if (!post.code) {
                writeStatus(pr, 'success', 'Findings answered (fallback review)', post.out);
                // The hand-back's own label goes with the verdict; the merge sweep holds a PR that still carries it.
                if (alreadyHandedBack(pr.comments, pr.headSha)) gh(['pr', 'edit', String(pr.number), '-R', pr.slug, '--remove-label', 'needs-human']);
                log({ event: 'bugbot-verdict-cleared', pr: pr.url, sha: pr.headSha, url: post.out });
                pr = loadPr(slug, number);
                a = assess(pr);
            }
        }
    }
    // A bugbot review whose status write failed: restore the status from the review instead of reviewing again.
    if (a.bugbot && !pr.hasBugbotStatus && !o['dry-run']) {
        const failing = a.bugbot.verdict === 'request_changes' || a.bugbot.scope === 'partial';
        if (writeStatus(pr, failing ? 'failure' : 'success', statusDescription(a.bugbot.verdict, a.bugbot.scope === 'partial'), a.bugbot.url))
            log({ event: 'bugbot-status-restored', pr: pr.url, sha: pr.headSha });
    }
    // A merge of the base branch alone: inherit the verdict bugbot already gave the same changes.
    if (shouldReviewHead({ bugbot: a.bugbot, crStatus: a.crStatus, always, force: false }) && !force && carryOverVerdict(pr) && !o['dry-run']) {
        pr = loadPr(slug, number);
        a = assess(pr);
    }
    // A partial verdict left a failing status, but CodeRabbit has since reviewed this head and nothing is open.
    const own = pr.checks.find((c) => c.name === STATUS_CONTEXT);
    if (a.bugbot && shouldSupersedePartial({
        bugbot: a.bugbot, reviewBody: pr.reviews.find((r) => r.url === a.bugbot.url)?.body, crStatus: a.crStatus,
        crBlocksHead: pr.crBlocksHead, openThreads: pr.openThreads, statusState: own?.state,
    }) && !o['dry-run'] && writeStatus(pr, 'success', 'Superseded: CodeRabbit reviewed this commit', a.bugbot.url))
        log({ event: 'bugbot-superseded', pr: pr.url, sha: pr.headSha });
    // --force on a head that already has a verdict: one more review, only if every finding was refuted.
    let reroll = false;
    let refused = null;
    if (force && a.bugbot) {
        const check = canRerollVerdict({ bugbot: a.bugbot, headSha: pr.headSha, reviews: pr.reviews, threads: pr.threads, trustedAuthors: trustedAuthors(), historyComplete: pr.reviewHistoryComplete });
        reroll = check.ok;
        if (!check.ok) {
            refused = check.reason;
            log({ event: 'bugbot-force-refused', pr: pr.url, sha: pr.headSha, reason: refused, dryRun: o['dry-run'] || undefined });
        }
    }
    // A standoff candidate gets bugbot's independent review even while CodeRabbit is working.
    if (reroll || shouldReviewHead({ bugbot: a.bugbot, crStatus: a.crStatus, always, force }) || (a.standoff.stage === 'need-bugbot' && !a.bugbot)) {
        if (reviewsInLastDay(events(), pr.url) >= C.perPrPerDay) {
            log({ event: 'bugbot-skip', pr: pr.url, sha: pr.headSha, reason: `per-PR cap (${C.perPrPerDay}/day)` });
            return { pr: pr.url, action: 'capped' };
        }
        if (budget.left <= 0) return { pr: pr.url, action: 'deferred', reason: 'sweep budget used' };
        budget.left--;
        const why = force && !a.crStatus.stalled ? 'forced' : a.crStatus.stalled ? a.crStatus.state : (always ? 'always' : a.crStatus.state);
        const done = await runReview(pr, why, { reroll });
        if (!done) return { pr: pr.url, action: 'review-failed' };
        if (o['dry-run']) return { pr: pr.url, action: 'reviewed', verdict: done.verdict };
        // Reload both: the review took minutes, and checks or CodeRabbit may have moved meanwhile.
        pr = loadPr(slug, number);
        a = assess(pr);
        if (done.verdict === 'request_changes') {
            const acted = await fixOrHandBack(pr, done.findings || findingsFromThreads(pr.threads));
            if (acted) return { pr: pr.url, action: acted, gate: a.gate };
        }
    } else if (a.bugbot?.verdict === 'request_changes') {
        const acted = await fixOrHandBack(pr, [...findingsFromThreads(pr.threads), ...outsideFindings(pr.reviews.find((r) => r.url === a.bugbot.url)?.body)]);
        if (acted) return { pr: pr.url, action: acted, gate: a.gate };
    }
    const so = await standoffStep(pr, a);
    if (so) return { pr: pr.url, action: so, gate: a.gate };
    const signed = signOff(pr, a);
    if (signed && !o['dry-run']) { pr = loadPr(slug, number); a = assess(pr); }
    const unjammed = await unjam(pr, a);
    if (unjammed) return { pr: pr.url, action: unjammed, gate: a.gate };
    // CodeRabbit reviewed the head and only its stale block remains: ask it to approve, once per head.
    const ask = shouldAskCodeRabbitApproval({
        crStatus: a.crStatus, crLatestState: pr.crLatestState, openThreads: pr.openThreads, checksGreen: pr.checksGreen,
        headSha: pr.headSha, comments: pr.comments, historyComplete: pr.commentsComplete, isImpPr: pr.labels.some((l) => (l.name || l) === 'imp'),
    });
    if (ask.ok) {
        if (!o['dry-run']) {
            const res = gh(['pr', 'comment', String(pr.number), '-R', pr.slug, '--body', `@coderabbitai approve\n\n${APPROVE_ASK_MARK(pr.headSha)}`]);
            log({ event: res.code ? 'bugbot-error' : 'bugbot-approve-ask', pr: pr.url, sha: pr.headSha, error: res.code ? res.err.slice(0, 200) : undefined });
            if (res.code) return { pr: pr.url, action: 'approve-ask-failed', gate: a.gate };
        }
        return { pr: pr.url, action: 'asked-coderabbit-approve', gate: a.gate };
    }
    if (signed) return { pr: pr.url, action: signed, gate: a.gate };
    if (refused) return { pr: pr.url, action: 'force-refused', reason: refused, coderabbit: a.crStatus.state, gate: a.gate };
    return { pr: pr.url, action: a.bugbot ? 'reviewed' : 'wait', coderabbit: a.crStatus.state, gate: a.gate };
}

function parseTarget(t = '') {
    const m = String(t).match(/^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/pull\/)(\d+)$/);
    if (!m) throw new Error(`target must be owner/repo#n or a PR URL, got "${t}"`);
    return [m[1], Number(m[2])];
}

async function main() {
    if (process.env.IMPS_BUGBOT === '0') {
        console.log('bugbot disabled (IMPS_BUGBOT=0)');
        // `status` promises exit 0 only when the gate passes; an unassessed PR must not read as passed.
        if (cmd === 'status' || cmd === 'merge-check') process.exit(3);
        return;
    }
    if (cmd === 'status') {
        const [slug, n] = parseTarget(target);
        const pr = loadPr(slug, n);
        const a = assess(pr);
        console.log(JSON.stringify({ pr: pr.url, head: pr.headSha, coderabbit: a.crStatus, bugbot: a.bugbot, openThreads: pr.openThreads, checksGreen: pr.checksGreen, gate: a.gate, dismissCodeRabbit: a.dismiss, standoff: { stage: a.standoff.stage, reason: a.standoff.reason, classes: a.standoff.threads.map((x) => x.cls) } }, null, 2));
        process.exit(a.gate.ok ? 0 : 3);
    }
    // The one check any merge helper runs: the review gate plus what the PR's risk class demands.
    if (cmd === 'merge-check') {
        const [slug, n] = parseTarget(target);
        const pr = loadPr(slug, n);
        const a = assess(pr);
        // The run record holds a brief's raised class even if the label was since removed.
        const recorded = maxRisk(...rows().filter((x) => x.pr === pr.url).map((x) => x.risk));
        // Paths from the assessed head itself, so the risk class and the returned `head` are the same commit.
        const risk = prRisk({ ...fetchPrPaths(slug, n, { run: gh, base: pr.baseRef, head: pr.headSha }), recorded, labels: pr.labels });
        const ownerAcked = ownerAcknowledged({ labels: pr.labels, events: fetchAckEvents(slug, n, { run: gh }), owners: [owner] });
        const riskGate = riskMergeGate({ risk, checksGreen: pr.checksGreen, openThreads: pr.openThreads, headSha: pr.headSha, bugbot: a.bugbot, crApprovedHead: pr.crApprovedHead, ownerAcked, crStalled: unjamEnabled() && a.crStatus.stalled });
        // A person's stop outranks both gates: a hand merge is told the same thing an automatic one is.
        const held = HOLD_LABELS.find((h) => pr.labels.some((l) => l.name === h));
        const verdict = held || pr.humanBlocks ? { ok: false, reason: held ? `held by the ${held} label` : 'a person requested changes' } : a.gate;
        const ok = pr.state === 'OPEN' && !pr.isDraft && verdict.ok && riskGate.ok;
        console.log(JSON.stringify({ pr: pr.url, head: pr.headSha, ok, risk, reviewGate: verdict, riskGate }, null, 2));
        process.exit(ok ? 0 : 3);
    }
    if (!roleGate('bugbot', { name: `bugbot ${cmd}` }) || !stopGate(`bugbot ${cmd}`)) return;
    // Without its own identity bugbot cannot tell its reviews from pasted markers, so none would ever count:
    // stop loudly instead of posting reviews that can never pass the gate.
    if (!trustedAuthors().length) {
        log({ event: 'bugbot-error', error: 'cannot identify the gh account (gh api user failed) and no bugbot.trustedAuthors set' });
        process.exit(2);
    }
    if (cmd === 'review') {
        const [slug, n] = parseTarget(target);
        console.log(JSON.stringify(await handle(slug, n, { force: o.force })));
        return;
    }
    if (cmd !== 'sweep') throw new Error(`unknown command ${cmd}`);
    const found = sweepCandidates(ghJson(['search', 'prs', ...sweepOwners.flatMap((x) => ['--owner', x]), '--state', 'open', '--limit', '100',
        '--json', 'number,repository,author,labels,isDraft,url']), { skipRepos: C.skipRepos, skipLabel: C.skipLabel }).filter((p) => !(o['skip-imp'] && isImpPr(p.labels)));
    const loaded = [];
    for (const p of found) {
        try {
            const pr = loadPr(p.repository.nameWithOwner || `${owner}/${p.repository.name}`, p.number);
            if (pr.state === 'OPEN' && !pr.isDraft && !pr.crossRepository) {
                pr.stalled = codeRabbitStatus({
                    headSha: pr.headSha, headAt: pr.headAt, reviews: pr.reviews, comments: pr.comments,
                    checks: pr.checks, graceMinutes: C.graceMinutes, pendingMaxMinutes: C.pendingMaxMinutes,
                }).stalled;
                loaded.push(pr);
            }
        } catch (e) {
            log({ event: 'bugbot-error', pr: p.url, error: String(e.message).slice(0, 200) });
        }
    }
    const prs = prioritizeCandidates(loaded, { tiers: (await loadTiers()).tiers });
    // For the status line, which never calls GitHub: which PRs are still open as of this sweep.
    if (!o['skip-imp']) try {
        writeFileSync(join(HOME, 'bugbot-open.json'), JSON.stringify({ at: new Date().toISOString(), prs: prs.map((p) => p.url) }));
    } catch { /* best effort */ }
    const budget = { left: Number(o.max ?? C.maxPerSweep) };
    const results = [];
    await eachLimit(prs, C.parallel, async (p) => {
        if (!stopGate('bugbot sweep')) return; // a sweep is long: look again before each PR
        try {
            results.push(await handle(p.slug, p.number, { budget, pr: p }));
        } catch (e) {
            log({ event: 'bugbot-error', pr: p.url, error: String(e.message).slice(0, 200) });
        }
    });
    const acted = results.filter((r) => !['wait', 'none', 'reviewed'].includes(r.action));
    // Heartbeat for the status line, even when nothing needed doing.
    log({ event: 'bugbot-sweep', prs: prs.length, acted: acted.length, always });
    console.log(`bugbot sweep: ${prs.length} PR(s), ${acted.length} acted${acted.length ? `: ${acted.map((r) => `${r.pr} ${r.action}`).join('; ')}` : ''}`);
    await followupSweep({ dryRun: o['dry-run'] });
}

main().catch((e) => {
    console.error(e.message);
    process.exit(1);
});
