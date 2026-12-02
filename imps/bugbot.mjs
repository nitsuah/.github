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
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseReview, maxRisk, highRiskReason } from './lib.mjs';
import { evaluateChecks, prRisk, fetchPrPaths, fetchAckEvents, ownerAcknowledged, riskMergeGate, rollupCheck, dropSupersededRuns } from './checks.mjs';
import { DEFAULTS } from './defaults.mjs';
import { HOME, sh, git, chat, rows, machineName } from './runner.mjs';
import { mergedByAgentCommitBody } from './merge-attribution.mjs';
import { editBlocksEnabled, extractEdits, applyEdits } from './edit-blocks.mjs';
import {
    BUGBOT_DEFAULTS, STATUS_CONTEXT, codeRabbitStatus, bugbotVerdictFor, buildBugbotReview, parseBugbotMarker, shouldDismissCodeRabbit,
    reviewGate, sweepCandidates, prioritizeCandidates, shouldReviewHead, alwaysEnabled, shouldApproveInPlace, isDependabot, isLockfileOnly,
    canAutoFix, extractPatch, autofixAttempts, buildHandoffComment, alreadyHandedBack, findingsFromThreads, isImpPr, patchStats,
    reviewsInLastDay, isCodeRabbit, THREAD_MARK, threadsAwaitingBugbot, parseThreadJudgement,
    ACCEPTED_MARK, acceptedButOpen, settledFindings, withoutSettled, requireEvidence, headArrival, canClearVerdict, APPROVE_ASK_MARK, shouldAskCodeRabbitApproval,
    latestPassedVerdict, ownChanges, sameOwnChanges, excerptLines, citedLocations, diffPaths, decodeContents,
    canRerollVerdict, REFUSED_ANCHORS_HEADING, splitDiff, mergeReviews, shouldSupersedePartial,
    planUnjam, unjamRecord, unjamHeads, checksBesidesRiskGuard, UNJAM_HOLD_REASONS, staleWriteReason,
} from './bugbot-lib.mjs';
import { standoffPlan, standoffRecord, plainText, STANDOFF_MARK, FOLLOWUP_MARK } from './standoff-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const LOG = join(HOME, 'bugbot.jsonl');
const { values: o, positionals: [cmd = 'sweep', target] } = parseArgs({
    allowPositionals: true,
    options: {
        'dry-run': { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        max: { type: 'string' },
        model: { type: 'string', default: 'MAX' },
    },
});

const cfg = (() => {
    try {
        return JSON.parse(readFileSync(join(HOME, 'config.json'), 'utf8')).bugbot || {};
    } catch {
        return {};
    }
})();
const C = { ...BUGBOT_DEFAULTS, ...cfg };
const always = alwaysEnabled(C);
const owner = (() => {
    try {
        return JSON.parse(readFileSync(join(HOME, 'config.json'), 'utf8')).owner || DEFAULTS.owner || 'nitsuah';
    } catch {
        return DEFAULTS.owner || 'nitsuah';
    }
})();

const log = (e) => {
    const line = { at: new Date().toISOString(), ...e };
    try {
        appendFileSync(LOG, JSON.stringify(line) + '\n');
    } catch { /* logging is best effort */ }
    console.log(JSON.stringify(line));
};
/**
 * gh for a write tied to one head: re-read the PR first and refuse (bugbot-skip-stale) when it closed, merged or
 * moved on since the snapshot. Returns gh's { code, out, err }; a refused write is { code: 1, err: 'stale: …' }.
 */
function ghOnHead(pr, sha, args, opts) {
    const v = gh(['pr', 'view', String(pr.number), '-R', pr.slug, '--json', 'state,headRefOid']);
    let view = null;
    try { view = v.code ? null : JSON.parse(v.out); } catch { /* unreadable: refuse */ }
    const why = staleWriteReason(view, sha);
    if (why) {
        log({ event: 'bugbot-skip-stale', pr: pr.url, sha, reason: why, write: args.slice(0, 2).join(' ') });
        return { code: 1, out: '', err: `stale: ${why}` };
    }
    return gh(args, opts);
}

const events = () => {
    if (!existsSync(LOG)) return [];
    return readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => {
        try {
            return JSON.parse(l);
        } catch {
            return null;
        }
    }).filter(Boolean);
};
const gh = (args, opts) => sh('gh', args, opts);
const ghJson = (args) => {
    const r = gh(args);
    if (r.code) throw new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${r.err.slice(0, 200)}`);
    return JSON.parse(r.out || 'null');
};

const PR_QUERY = `query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$n){
  url number title body state isDraft reviewDecision baseRefName baseRepository{defaultBranchRef{name}} headRefName isCrossRepository mergeable author{login} labels(first:20){nodes{name}}
  closingIssuesReferences(first:3){nodes{number title body}}
  commits(last:1){nodes{commit{oid committedDate statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{
    __typename ... on CheckRun{name status conclusion databaseId checkSuite{workflowRun{databaseId event workflow{id}}}}
    ... on StatusContext{context state}}}}}}}
  reviews(last:100){pageInfo{hasPreviousPage} nodes{databaseId author{login} state submittedAt body url commit{oid}}}
  comments(last:100){pageInfo{hasPreviousPage} nodes{author{login} createdAt body}}
  reviewThreads(first:100){pageInfo{hasNextPage} nodes{id isResolved isOutdated path line originalLine
    first: comments(first:1){nodes{id author{login} body createdAt originalCommit{oid} pullRequestReview{databaseId}}}
    latest: comments(last:30){nodes{id author{login} body createdAt originalCommit{oid}}}}}
}}}`;

/** When bugbot first saw each PR head (GitHub has no push time). Kept in ~/.imps/bugbot-heads.json. */
const HEADS = join(HOME, 'bugbot-heads.json');
function firstSeen(prUrl, sha) {
    let seen = {};
    try {
        seen = JSON.parse(readFileSync(HEADS, 'utf8'));
    } catch { /* first run */ }
    const key = `${prUrl}@${sha}`;
    if (!seen[key]) {
        seen[key] = new Date().toISOString();
        // Keep the file small: drop sightings older than two weeks.
        const cutoff = Date.now() - 14 * 24 * 3600_000;
        for (const [k, v] of Object.entries(seen)) if (Date.parse(v) < cutoff) delete seen[k];
        try {
            writeFileSync(HEADS, JSON.stringify(seen));
        } catch { /* best effort; the commit date is the fallback */ }
    }
    return seen[key];
}

/** Everything bugbot decides on, for one PR. */
function loadPr(slug, number) {
    const [own, repo] = slug.split('/');
    const d = ghJson(['api', 'graphql', '-f', `query=${PR_QUERY}`, '-F', `owner=${own}`, '-F', `repo=${repo}`, '-F', `n=${number}`]).data.repository.pullRequest;
    const head = d.commits.nodes[0]?.commit || {};
    const checks = dropSupersededRuns((head.statusCheckRollup?.contexts?.nodes || []).map(rollupCheck));
    const reviews = d.reviews.nodes.map((r) => ({ id: r.databaseId, author: r.author?.login || '', state: r.state, submittedAt: r.submittedAt, body: r.body, url: r.url, commit: r.commit?.oid }));
    // Fail closed: a response without pageInfo cannot prove the history is complete.
    const commentsComplete = d.comments.pageInfo ? !d.comments.pageInfo.hasPreviousPage : false;
    const comments = d.comments.nodes.map((c) => ({ author: c.author?.login || '', createdAt: c.createdAt, body: c.body }));
    // The original finding plus the latest replies (a long thread's newest word is what bugbot must read).
    const toComment = (c) => ({ id: c.id, author: c.author?.login || '', body: c.body, createdAt: c.createdAt, originalCommit: c.originalCommit?.oid, reviewId: c.pullRequestReview?.databaseId });
    const threads = d.reviewThreads.nodes.map(({ first, latest, ...t }) => {
        const head0 = first.nodes[0];
        const rest = latest.nodes.filter((c) => !head0 || c.id !== head0.id);
        return { ...t, comments: [...(head0 ? [head0] : []), ...rest].map(toComment) };
    });
    // Fail closed past one page: an unseen check could be red and an unseen thread could be open.
    const moreThreads = Boolean(d.reviewThreads.pageInfo?.hasNextPage);
    const moreChecks = Boolean(head.statusCheckRollup?.contexts?.pageInfo?.hasNextPage);
    // Outdated is not resolved: a thread on changed lines still needs an answer.
    const openThreads = threads.filter((t) => !t.isResolved).length + (moreThreads ? 1 : 0);
    // Our own status and CodeRabbit's check do not decide "green": a stalled CodeRabbit must not hold the gate.
    const gateChecks = checks.filter((c) => c.name !== STATUS_CONTEXT && !/coderabbit/i.test(c.name || ''));
    let crLatestState = null;
    for (const r of [...reviews].sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt)))
        if (isCodeRabbit(r.author) && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) crLatestState = r.state;
    return {
        slug, number, url: d.url, title: d.title, body: d.body || '', state: d.state, baseRef: d.baseRefName, defaultBranch: d.baseRepository?.defaultBranchRef?.name || '', headRef: d.headRefName, isDraft: d.isDraft, labels: d.labels.nodes,
        issues: d.closingIssuesReferences.nodes, headSha: head.oid, headAt: headArrival({ committedAt: head.committedDate, firstSeenAt: firstSeen(d.url, head.oid) }), checks, reviews, comments, threads, openThreads,
        commentsComplete,
        author: d.author?.login || '', crossRepository: d.isCrossRepository !== false, conflicting: d.mergeable === 'CONFLICTING',
        otherChecksGreen: !moreChecks && evaluateChecks(checksBesidesRiskGuard(gateChecks)).green,
        // A person's latest decisive review that still requests changes.
        humanBlocks: [...new Map(reviews.filter((r) => !isCodeRabbit(r.author) && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state))
            .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt)).map((r) => [r.author, r.state])).values()].includes('CHANGES_REQUESTED'),
        // Same rule for reviews and threads: needed before a head may be reviewed a second time.
        reviewHistoryComplete: !moreThreads && Boolean(d.reviews.pageInfo) && !d.reviews.pageInfo.hasPreviousPage,
        checksGreen: !moreChecks && evaluateChecks(gateChecks).green, crLatestState, hasBugbotStatus: checks.some((c) => c.name === STATUS_CONTEXT),
        crApprovedHead: reviews.some((r) => isCodeRabbit(r.author) && r.state === 'APPROVED' && r.commit === head.oid),
        crBlocksHead: reviews.some((r) => isCodeRabbit(r.author) && r.state === 'CHANGES_REQUESTED' && r.commit === head.oid),
        bugbotApprovedHead: reviews.some((r) => r.state === 'APPROVED' && r.commit === head.oid && parseBugbotMarker(r.body)),
    };
}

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

const MAX_DIFF = 60_000; // one prompt's worth of diff
const MAX_PARTS = 8; // a diff beyond MAX_PARTS prompts is reviewed in part and never passes

/** Who may write bugbot markers: the gh account bugbot posts as, plus any configured extra. */
let trusted = null;
function trustedAuthors() {
    if (trusted) return trusted;
    const me = gh(['api', 'user', '--jq', '.login']);
    const list = [...(me.code ? [] : [me.out.trim()]), ...(C.trustedAuthors || [])].filter(Boolean);
    if (!me.code) trusted = list; // cache only a successful lookup, so a transient gh failure is retried
    return list;
}

const statusDescription = (verdict, partial) => (partial ? 'Diff too large for a complete fallback review'
    : verdict === 'request_changes' ? 'Changes needed (fallback review)' : 'Passed fallback review');

function writeStatus(pr, state, description, url) {
    const res = gh(['api', `repos/${pr.slug}/statuses/${pr.headSha}`, '-X', 'POST', '-f', `state=${state}`, '-f', `context=${STATUS_CONTEXT}`,
        '-f', `description=${description}`, ...(url ? ['-f', `target_url=${url}`] : [])]);
    if (res.code) log({ event: 'bugbot-error', pr: pr.url, sha: pr.headSha, error: `status write failed: ${res.err.slice(0, 200)}` });
    return !res.code;
}

async function runReview(pr, reason, { reroll = false } = {}) {
    const d = gh(['pr', 'diff', String(pr.number), '-R', pr.slug]);
    if (d.code || !d.out.trim()) {
        // No diff, no verdict: an empty prompt would "approve" code nobody read.
        log({ event: 'bugbot-error', pr: pr.url, sha: pr.headSha, error: `diff unavailable: ${(d.err || 'empty diff').slice(0, 200)}` });
        return null;
    }
    const fullDiff = d.out;
    const { parts, truncated: partial } = splitDiff(fullDiff, MAX_DIFF, MAX_PARTS);
    const settled = settledFindings(pr.threads);
    const issues = pr.issues.map((i) => `### Issue #${i.number}: ${i.title}\n\n${(i.body || '').slice(0, 4000)}`).join('\n\n') || '(no linked issue)';
    const promptFor = (diff, index) => [
        readFileSync(join(HERE, 'BUGBOT.md'), 'utf8'),
        `---\n\n## PR ${pr.slug}#${pr.number}: ${pr.title}\n\n${pr.body.slice(0, 6000)}`,
        `## Linked issues (background)\n\n${issues}`,
        parts.length > 1 ? `## Part ${index + 1} of ${parts.length}\n\nThe diff is split; the other parts are reviewed separately. Do not report something as missing because it may be in another part. Files changed in the whole PR:\n\n${[...diffPaths(fullDiff)].map((f) => `- \`${f}\``).join('\n')}` : '',
        `## The diff (head ${pr.headSha})\n\n\`\`\`diff\n${diff}\n\`\`\``,
        settled.length ? `## Already settled on this PR\n\nYou raised these on an earlier head and accepted the pushback. Do not raise them again.\n\n${settled.map((x) => `- \`${x.path}\`: ${x.title}. Answer: ${x.reply.replace(/\s+/g, ' ')}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n');
    const RETRY = `\n\n**Your previous answer ended without the \`json\` block. Output only that block, nothing before it.**`;
    let metrics;
    let rv;
    const reviews = [];
    const served = new Set();
    const tokens = {};
    for (const [index, diff] of parts.entries()) {
        const prompt = promptFor(diff, index);
        for (const [maxTokens, extra] of [[6000, ''], [16000, RETRY]]) {
            metrics = await chat({ model: o.model, maxTokens, minutes: 12, stream: true, prompt: prompt + extra });
            rv = parseReview(metrics.finalText);
            if (!rv.error) break;
        }
        // One unread part means unread code: no verdict at all, and the next sweep tries again.
        if (rv.error) break;
        reviews.push(rv);
        for (const m of [metrics.served].flat().filter(Boolean)) served.add(m);
        for (const [k, v] of Object.entries(metrics.tokens || {})) if (typeof v === 'number') tokens[k] = (tokens[k] || 0) + v;
    }
    if (rv.error) {
        log({ event: 'bugbot-error', pr: pr.url, sha: pr.headSha, error: rv.error, end: metrics.end, detail: metrics.error ? String(metrics.error).slice(0, 200) : undefined });
        return null;
    }
    if (reviews.length > 1) rv = mergeReviews(reviews);
    // Deterministic backstop: the model may raise a settled finding anyway.
    const kept = withoutSettled(rv, settled);
    if (kept.dropped.length) log({ event: 'bugbot-settled-dropped', pr: pr.url, sha: pr.headSha, dropped: kept.dropped.map((f) => `${f.file}: ${f.title}`) });
    rv = kept.rv;
    const proven = requireEvidence(rv, fullDiff);
    if (proven.downgraded.length) log({ event: 'bugbot-downgraded', pr: pr.url, sha: pr.headSha, downgraded: proven.downgraded.map((f) => `${f.file}: ${f.title} (${f.why})`) });
    rv = proven.rv;
    const payload = buildBugbotReview(rv, { diff: fullDiff, headSha: pr.headSha, reason, model: o.model, served: [...served], partial, reroll, parts: parts.length });
    let url = null;
    if (!o['dry-run']) {
        const post = (comments) => ghOnHead(pr, pr.headSha, ['api', `repos/${pr.slug}/pulls/${pr.number}/reviews`, '-X', 'POST', '--input', '-', '--jq', '.html_url'], {
            input: JSON.stringify({ commit_id: pr.headSha, event: 'COMMENT', body: payload.body, comments }),
        });
        let res = post(payload.comments);
        if (String(res.err || '').startsWith('stale:')) return null; // logged as bugbot-skip-stale; nothing to retry on a gone head
        if (res.code && payload.comments.length) {
            // GitHub refuses the whole review if one line is off the diff; fall back to a summary-only review.
            // Keep each finding whole (evidence and fix), minus the thread marker.
            const listed = payload.comments.map((c) => `#### \`${c.path}:${c.line}\`\n\n${c.body.split(THREAD_MARK).join('').trim()}`).join('\n\n');
            payload.body += `\n\n${REFUSED_ANCHORS_HEADING}\n\n${listed}`;
            res = post([]);
        }
        if (res.code) {
            log({ event: 'bugbot-error', pr: pr.url, sha: pr.headSha, error: `post failed: ${res.err.slice(0, 200)}` });
            return null;
        }
        url = res.out;
        // A failed write is retried by the next sweep from the posted review (handle → restore status).
        writeStatus(pr, payload.statusState, statusDescription(rv.verdict, partial), url);
    } else {
        console.log(payload.body);
        for (const c of payload.comments) console.log(`  inline ${c.path}:${c.line} ${c.body.split('\n')[0]}`);
    }
    log({ event: 'bugbot-review', pr: pr.url, sha: pr.headSha, reason, verdict: rv.verdict, partial: partial || undefined, counts: rv.counts, inline: payload.comments.length, reroll: reroll || undefined, url, parts: parts.length > 1 ? parts.length : undefined, served: [...served], tokens, dryRun: o['dry-run'] || undefined });
    return { verdict: rv.verdict, url, findings: rv.findings || [] };
}

const JUDGE = `You are bugbot. Earlier you raised the review finding below on a pull request. Someone has since replied: a fix ("Fixed in <sha>"), a pushback with evidence, or a "not in this PR". Decide whether the thread can be resolved.

- **accept**: the reply shows the finding was wrong, or the current diff (below) shows it is fixed, or it is reasonably out of scope and the reply says where it will be handled.
- **keep**: the reply does not answer the finding, the claimed fix is not in the current diff, or the evidence does not hold.

The excerpts of files at the PR head show the code as it is now, including lines outside the diff. Code that already existed before this PR counts as evidence: do not keep a thread only because a cited line is not in the diff.

A fix can land in a different file from the thread's (a new test, a helper, a config). Check the list of changed files and the excerpts of the files the reply names before saying a fix is missing or not in the PR.

Be fair: you were wrong sometimes, and a correct pushback should be accepted. Do not keep a thread just to be safe. Reply in one or two sentences.

Finish with exactly one fenced json block: {"decision":"accept|keep","reply":"..."}`;

/** A file's text at a commit, or null (missing, binary, too large or unreadable). Cached per run. */
const fileCache = new Map();
function fileAt(slug, path, sha) {
    const key = `${slug}@${sha}:${path}`;
    if (fileCache.has(key)) return fileCache.get(key);
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    // JSON (base64) rather than raw: gh's captured stdout is trimmed, which would drop leading
    // blank lines and shift every line number in the excerpt.
    const res = gh(['api', `repos/${slug}/contents/${encoded}?ref=${sha}`]);
    const text = res.code ? null : decodeContents(res.out);
    fileCache.set(key, text);
    return text;
}

/**
 * Head-file context for the judge: the thread's own file around its line, plus up to three files the
 * replies name (`path:line` around that line; a bare path, or a `known` changed file, from the top).
 */
function headContext(pr, t, replies, known = []) {
    const fence = '```';
    const at = t.line ?? t.originalLine ?? null;
    const parts = [];
    const own = fileAt(pr.slug, t.path, pr.headSha);
    if (own !== null) parts.push(`### ${t.path} at the PR head (around line ${at ?? 1})\n\n${fence}\n${excerptLines(own, at, 60)}\n${fence}`);
    let cited = 0;
    // Ask for more than three: a backticked name may not be a file at the head.
    for (const loc of citedLocations(replies, 6, { known })) {
        if (cited >= 3) break;
        if (loc.path === t.path && (loc.line === null || (at && Math.abs(loc.line - at) <= 60))) continue;
        const text = fileAt(pr.slug, loc.path, pr.headSha);
        if (text === null) continue;
        cited++;
        const where = loc.line === null ? 'top of the file, no line cited' : `cited line ${loc.line}`;
        parts.push(`### ${loc.path} at the PR head (${where})\n\n${fence}\n${excerptLines(text, loc.line, loc.line === null ? 40 : 25)}\n${fence}`);
    }
    return parts.length ? parts.join('\n\n').slice(0, 40_000) : '(no head-file context available)';
}

/** Answer replies on bugbot's own threads: resolve the ones whose reply holds, keep the rest open. */
const resolveThread = (id) => !gh(['api', 'graphql', '-f', 'query=mutation($t:ID!){resolveReviewThread(input:{threadId:$t}){thread{isResolved}}}', '-f', `t=${id}`]).code;

async function answerThreads(pr, budget) {
    let answered = 0;
    // Accepted earlier but the resolve failed: just resolve again, no new judgement.
    if (!o['dry-run']) {
        for (const t of acceptedButOpen(pr.threads)) {
            if (resolveThread(t.id)) {
                log({ event: 'bugbot-thread-resolved', pr: pr.url, thread: t.id, retry: true });
                answered++;
            }
        }
    }
    const waiting = threadsAwaitingBugbot(pr.threads);
    if (!waiting.length) return answered;
    const fullDiff = gh(['pr', 'diff', String(pr.number), '-R', pr.slug]).out;
    for (const t of waiting) {
        if (budget.left <= 0) break;
        budget.left--;
        // Only the current diff of the thread's file: the judge checks "Fixed in …" against the code as it is now.
        const fileDiff = (fullDiff.split(/^(?=diff --git )/m).find((part) => part.includes(` b/${t.path}\n`)) || '(this file is no longer in the diff)').slice(0, 20_000);
        // What changed in this file since the finding was posted: where a claimed fix has to be.
        const since = t.comments[0]?.originalCommit;
        let delta = '(could not compute the change since the finding)';
        // A fix can land in another file: list every file changed since the finding (else the PR's files).
        let changed = null;
        if (since && since !== pr.headSha) {
            // Filter in JS: a path with quotes or backslashes must never become part of a jq program.
            const cmp = gh(['api', `repos/${pr.slug}/compare/${since}...${pr.headSha}`]);
            if (!cmp.code) {
                let patch = '';
                try {
                    const files = JSON.parse(cmp.out).files || [];
                    changed = files.map((f) => f.filename);
                    patch = files.find((f) => f.filename === t.path)?.patch || '';
                } catch { /* unreadable compare: keep the fallback text */ }
                delta = patch.trim() ? patch.slice(0, 30_000) : '(no change to this file since the finding)';
            }
        } else if (since === pr.headSha) delta = '(no new commit since the finding)';
        const changedList = (changed ?? diffPaths(fullDiff)).slice(0, 150);
        const changedText = `## ${changed ? 'Files changed since the finding was posted' : 'Files in the PR'} (a fix may be in any of them)\n\n${changedList.map((f) => `- ${f}`).join('\n') || '(none)'}`;
        const conversation = t.comments.map((c) => `**${c.author}:** ${stripComments(c.body)}`).join('\n\n');
        const ask = `${JUDGE}\n\n## The thread (${t.path}:${t.line ?? '?'})\n\n${conversation}\n\n## Changes to ${t.path} since the finding was posted\n\n\`\`\`diff\n${delta}\n\`\`\`\n\n## The PR's current diff of ${t.path} (context, may be cut)\n\n\`\`\`diff\n${fileDiff}\n\`\`\`\n\n${changedText}\n\n## Files at the PR head (the code as it is now, including lines outside the diff)\n\n${headContext(pr, t, t.comments.slice(1).map((c) => c.body || '').join('\n'), changedList)}`;
        // A reasoning model can spend the budget before the block: one retry with more room and a terser ask.
        let metrics;
        let j;
        for (const [maxTokens, extra] of [[3000, ''], [8000, '\n\n**Output only the json block, nothing before it.**']]) {
            metrics = await chat({ model: o.model, maxTokens, minutes: 6, stream: true, prompt: ask + extra });
            j = parseThreadJudgement(metrics.finalText);
            if (!j.error) break;
        }
        if (j.error) {
            log({ event: 'bugbot-error', pr: pr.url, thread: t.id, error: `judgement: ${j.error}`, end: metrics.end, detail: metrics.error ? String(metrics.error).slice(0, 200) : String(metrics.finalText || '').slice(0, 200) });
            continue;
        }
        let resolved = false;
        if (!o['dry-run']) {
            const mark = j.decision === 'accept' ? `${THREAD_MARK}${ACCEPTED_MARK}` : THREAD_MARK;
            const body = `${mark}\n${j.decision === 'accept' ? '**Resolved:**' : '**Still open:**'} ${j.reply}\n\n<sub>bugbot</sub>`;
            const reply = gh(['api', 'graphql', '-f', 'query=mutation($t:ID!,$b:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$t,body:$b}){comment{id}}}', '-f', `t=${t.id}`, '-f', `b=${body}`]);
            if (reply.code) {
                // Nothing written: the thread is still waiting and the next sweep judges it again.
                log({ event: 'bugbot-error', pr: pr.url, thread: t.id, error: `reply failed: ${reply.err.slice(0, 200)}` });
                continue;
            }
            // A failed resolve is retried next sweep (acceptedButOpen), without another judgement.
            if (j.decision === 'accept') resolved = resolveThread(t.id);
        }
        log({ event: 'bugbot-thread', pr: pr.url, thread: t.id, path: t.path, decision: j.decision, resolved: j.decision === 'accept' ? resolved : undefined, served: metrics.served, tokens: metrics.tokens, dryRun: o['dry-run'] || undefined });
        answered++;
    }
    return answered;
}

/** HTML comments out (repeated until stable, then any stray opener or closer), for prompt text. */
/**
 * Thread text for the judge prompt. It only goes to the model, never to HTML, so instead of parsing HTML
 * comments (CodeQL flags every regex attempt as incomplete) it drops the markers bugbot and the imps add
 * and then every remaining angle bracket.
 */
function stripComments(text = '') {
    return String(text)
        .split(THREAD_MARK).join('')
        .replace(/[<>]/g, '')
        .trim();
}

/**
 * Dismiss only the CodeRabbit reviews the assessment saw: CHANGES_REQUESTED on an older commit. Each one is
 * re-read first, so a review CodeRabbit submits after the snapshot (it came back) is never touched.
 */
function dismissCodeRabbit(pr, why, { before = null } = {}) {
    // The standoff path may lift a review of the head too, but only one submitted before its record (a later one is new).
    const snapshot = pr.reviews.filter((r) => isCodeRabbit(r.author) && r.state === 'CHANGES_REQUESTED' && r.id && (before ? Date.parse(r.submittedAt) < Date.parse(before) : r.commit !== pr.headSha));
    for (const s of snapshot) {
        const r = ghJson(['api', `repos/${pr.slug}/pulls/${pr.number}/reviews/${s.id}`]);
        if (!r || r.state !== 'CHANGES_REQUESTED' || (!before && r.commit_id === pr.headSha)) continue;
        if (o['dry-run']) {
            console.log(`would dismiss CodeRabbit review ${r.id}`);
            continue;
        }
        const res = ghOnHead(pr, pr.headSha, ['api', '-X', 'PUT', `repos/${pr.slug}/pulls/${pr.number}/reviews/${r.id}/dismissals`, '-f', 'event=DISMISS',
            '-f', `message=${before ? `Review standoff: ${why}. Bugbot approved the head, checks are green, concerns kept as follow-up issues; see the bugbot-standoff record.` : `CodeRabbit could not review the head (${why}). Bugbot reviewed it instead, every thread is resolved and checks are green.`}`]);
        log({ event: res.code ? 'bugbot-dismiss-error' : 'bugbot-dismiss', pr: pr.url, sha: pr.headSha, review: r.id, error: res.code ? res.err.slice(0, 200) : undefined });
    }
}

/** The risk class of the assessed head, any reason the kit must not acknowledge it, and the owner ack. */
function riskFacts(pr) {
    const files = fetchPrPaths(pr.slug, pr.number, { run: gh, base: pr.baseRef, head: pr.headSha });
    const recorded = maxRisk(...rows().filter((x) => x.pr === pr.url).map((x) => x.risk));
    const risk = prRisk({ ...files, recorded, labels: pr.labels });
    const holdReason = files.error ? 'unreadable file list' : files.paths.map(highRiskReason).find((why) => UNJAM_HOLD_REASONS.includes(why)) || null;
    const ownerAcked = ownerAcknowledged({ labels: pr.labels, events: fetchAckEvents(pr.slug, pr.number, { run: gh }), owners: [owner] });
    return { risk, holdReason, ownerAcked };
}

/** Was `risk-ack` last added after this head arrived? False when the timeline can't be read. */
function ackAddedAfter(pr) {
    const r = gh(['api', `repos/${pr.slug}/issues/${pr.number}/timeline`, '--paginate', '--jq',
        '.[] | select(.event == "labeled" and .label.name == "risk-ack") | .created_at']);
    const last = r.code ? null : r.out.split('\n').filter(Boolean).at(-1);
    return Boolean(last && Date.parse(last) > Date.parse(pr.headAt));
}

const unjamEnabled = () => process.env.IMPS_UNJAM !== '0' && C.unjam !== false;

/** Gets a PR past a stalled CodeRabbit (planUnjam). Returns the action taken, or null. */
function unjam(pr, a) {
    const ackedHeads = unjamHeads(pr.comments, trustedAuthors());
    // Cheap exits first: the risk lookups below cost API calls.
    if (!unjamEnabled() || (!ackedHeads.length && !(a.crStatus.stalled && a.bugbot && !pr.openThreads))) return null;
    const plan = planUnjam({
        headSha: pr.headSha, crStatus: a.crStatus, bugbot: a.bugbot, openThreads: pr.openThreads, checksGreen: pr.checksGreen,
        otherChecksGreen: pr.otherChecksGreen, ...riskFacts(pr), labels: pr.labels, ackedHeads,
        trustedAuthor: [owner, ...trustedAuthors()].some((x) => x.toLowerCase() === pr.author.toLowerCase()),
        crossRepository: pr.crossRepository, humanBlocks: pr.humanBlocks, conflicting: pr.conflicting,
        baseRef: pr.baseRef, defaultBranch: pr.defaultBranch,
        ackAddedAfterHead: ackedHeads.length && ackedHeads.at(-1) !== pr.headSha ? ackAddedAfter(pr) : false,
        historyComplete: pr.reviewHistoryComplete && pr.commentsComplete,
    });
    if (plan.action === 'none') {
        log({ event: 'bugbot-unjam-wait', pr: pr.url, sha: pr.headSha, reason: plan.reason });
        return null;
    }
    if (o['dry-run']) {
        console.log(`would unjam ${pr.url}: ${plan.action} (${plan.reason})`);
        return `would-${plan.action}`;
    }
    const done = (res, action) => {
        log({ event: res.code ? 'bugbot-error' : `bugbot-unjam-${action}`, pr: pr.url, sha: pr.headSha, reason: plan.reason, error: res.code ? res.err.slice(0, 200) : undefined });
        return res.code ? `unjam-${action}-failed` : `unjam-${action}`;
    };
    const edit = (...args) => gh(['pr', 'edit', String(pr.number), '-R', pr.slug, ...args]);
    if (plan.action === 'drop-ack') return done(edit('--remove-label', 'risk-ack'), 'drop-ack');
    if (plan.action === 'ack') {
        // The record goes first: an ack without one is never added.
        const record = gh(['pr', 'comment', String(pr.number), '-R', pr.slug, '--body', unjamRecord({ headSha: pr.headSha, risk: 'high', crStatus: a.crStatus, bugbot: a.bugbot })]);
        if (record.code) return done(record, 'ack');
        gh(['label', 'create', 'risk-ack', '-R', pr.slug, '--color', 'B60205']); // already there on most repos
        return done(edit('--add-label', 'risk-ack'), 'ack');
    }
    dismissCodeRabbit(pr, a.crStatus.state);
    // Every agent merge carries the Merged-by-agent trailer (merge-audit flags a merge without one); no machine name, no merge.
    const commits = ghJson(['pr', 'view', String(pr.number), '-R', pr.slug, '--json', 'commits'])?.commits;
    const mergeBody = mergedByAgentCommitBody(commits, machineName());
    if (!mergeBody) return done({ code: 1, err: 'no machine name for the Merged-by-agent trailer' }, 'merge');
    return done(ghOnHead(pr, pr.headSha, ['pr', 'merge', String(pr.number), '-R', pr.slug, '--squash', '--match-head-commit', pr.headSha, '--body', mergeBody]), 'merge');
}



function cheapTests(dir, files) {
    return [...new Set((files || []).flatMap((f) => { const s = f.replace(/\.[^.]+$/, ''); return [`${s}.test.mjs`, `${s}.test.js`]; }))].filter((rel) => existsSync(join(dir, rel)));
}

async function applyAutoFix(pr, findings, prPaths, defaultBranch) {
    log({ event: 'bugbot-autofix-attempt', pr: pr.url, sha: pr.headSha });
    const diff = gh(['pr', 'diff', String(pr.number), '-R', pr.slug]).out || '';
    const list = (findings || []).filter((f) => f.severity === 'blocker' || f.severity === 'major')
        .map((f) => `- **${f.severity}** \`${f.file}:${f.line || '?'}\` ${f.title}\n  ${String(f.detail || '').slice(0, 800)}`).join('\n');
    const useEdits = editBlocksEnabled(); // picks both the prompt and the parser
    const prompt = `${readFileSync(join(HERE, useEdits ? 'BUGBOT-FIX.md' : 'BUGBOT-FIX-DIFF.md'), 'utf8')}\n\n## Findings\n\n${list}\n\n## The diff (head ${pr.headSha})\n\n\`\`\`diff\n${diff.slice(0, 60_000)}\n\`\`\``;
    const metrics = await chat({ model: o.model, maxTokens: 8000, minutes: 8, stream: true, prompt });
    // Edit blocks first (exact SEARCH/REPLACE, applied in code); a unified diff stays accepted as the fallback.
    const edits = useEdits && metrics.end === 'success' ? extractEdits(metrics.finalText || '') : []; // a truncated reply may stop between blocks
    const format = edits.length ? 'edits' : 'diff';
    let patch = edits.length || metrics.end !== 'success' ? null : extractPatch(metrics.finalText || '');
    const check = canAutoFix({ fork: false, isDefaultBranch: false, findings, prPaths, patch, attemptsThisHead: 0, attemptsToday: 0 });
    if (!check.ok) {
        log({ event: 'bugbot-autofix-failed', pr: pr.url, sha: pr.headSha, reason: check.reason, format, served: metrics.served, tokens: metrics.tokens });
        return { ok: false, reason: check.reason };
    }
    if (!pr.headRef || pr.headRef === defaultBranch) return { ok: false, reason: 'default branch' };
    const dir = mkdtempSync('/tmp/bugbot-fix-XXXXXX');
    const fail = (reason) => { log({ event: 'bugbot-autofix-failed', pr: pr.url, sha: pr.headSha, reason, format }); return { ok: false, reason }; };
    try {
        const clone = gh(['repo', 'clone', pr.slug, dir, '--', '--depth', '1', '--branch', pr.headRef]);
        if (clone.code) return fail(`clone failed: ${clone.err.slice(0, 120)}`);
        if ((git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').out || '') === defaultBranch) return fail('default branch');
        if (edits.length) {
            // Resolve every path and keep it inside the clone, so a symlink named like a PR file can't reach outside.
            const root = realpathSync(dir);
            const inClone = (f) => { try { const p = realpathSync(join(dir, f)); return p.startsWith(root + sep) ? p : null; } catch { return null; } };
            const read = (f) => { const p = inClone(f); try { return p ? readFileSync(p, 'utf8') : null; } catch { return null; } };
            const res = applyEdits(edits, read, { allowed: new Set(prPaths), resolve: inClone });
            if (!res.ok) return fail(`edits not applied: ${res.reason}`);
            for (const [f, text] of Object.entries(res.files)) { const p = inClone(f); if (!p) return fail(`edits not applied: ${f} resolves outside the clone`); writeFileSync(p, text); }
            patch = git(dir, 'diff').out || '';
            const after = canAutoFix({ fork: false, isDefaultBranch: false, findings, prPaths, patch, attemptsThisHead: 0, attemptsToday: 0 });
            if (!after.ok) return fail(after.reason);
        } else {
            writeFileSync(join(dir, '.bugbot.patch'), patch);
            let applied = git(dir, 'apply', '--whitespace=nowarn', '.bugbot.patch');
            // Miscounted hunk headers are the usual "corrupt patch"; --recount rebuilds them from the body.
            if (applied.code) applied = git(dir, 'apply', '--recount', '--whitespace=nowarn', '.bugbot.patch');
            rmSync(join(dir, '.bugbot.patch'), { force: true });
            if (applied.code) return fail(`apply failed: ${applied.err.slice(0, 120)}`);
        }
        const tests = cheapTests(dir, patchStats(patch).files);
        if (tests.length && sh('node', ['--test', ...tests], { cwd: dir }).code) return fail('focused tests failed');
        git(dir, 'add', '-u');
        if (git(dir, 'commit', '-m', `fix: bugbot auto-fix on ${pr.slug}#${pr.number}`).code) return fail('nothing to commit');
        const push = git(dir, 'push', 'origin', `HEAD:${pr.headRef}`);
        if (push.code) return fail(`push failed: ${push.err.slice(0, 120)}`);
        log({ event: 'bugbot-autofix', pr: pr.url, sha: pr.headSha, format, files: patchStats(patch).files, lines: patchStats(patch).lines, tests: tests.length || undefined, served: metrics.served, tokens: metrics.tokens });
        return { ok: true };
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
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
    if (alreadyHandedBack(pr.comments, pr.headSha) && autofixAttempts(events(), pr.url, pr.headSha).thisHead) return null;
    const paths = fetchPrPaths(pr.slug, pr.number, { run: gh, base: pr.baseRef, head: pr.headSha });
    const def = (gh(['api', `repos/${pr.slug}`, '--jq', '.default_branch']).out || '').trim();
    const attempts = autofixAttempts(events(), pr.url, pr.headSha);
    const prPaths = paths.currentPaths || paths.paths || [];
    const gate = canAutoFix({ fork: !!pr.crossRepository, isDefaultBranch: !!pr.headRef && pr.headRef === def, findings, prPaths, attemptsThisHead: attempts.thisHead, attemptsToday: attempts.today });
    if (gate.ok && o['dry-run']) { log({ event: 'bugbot-autofix-attempt', pr: pr.url, sha: pr.headSha, dryRun: true }); return 'autofix-dry-run'; }
    if (gate.ok) {
        const applied = await applyAutoFix(pr, findings, prPaths, def);
        if (applied.ok) return 'autofixed';
        gate.reason = applied.reason;
    } else log({ event: 'bugbot-autofix-skip', pr: pr.url, sha: pr.headSha, reason: gate.reason });
    return alreadyHandedBack(pr.comments, pr.headSha) ? null : postHandoff(pr, findings, gate.reason);
}

/** The review-standoff lane (standoff-lib.mjs): follow-ups, the once-per-head record, then resolve + dismiss. */
function standoffStep(pr, a) {
    const p = a.standoff;
    if (p.stage === 'none' && !/one per head/.test(p.reason)) return null;
    const note = (stage, extra = {}) => log({ event: 'bugbot-standoff', stage, pr: pr.url, sha: pr.headSha, reason: p.reason, classes: p.threads.map((x) => x.cls), ...extra, dryRun: o['dry-run'] || undefined });
    note(p.stage);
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

/** Approve a stalled head in place of CodeRabbit, then dismiss a stale CHANGES_REQUESTED. */
function signOff(pr, a) {
    const want = shouldApproveInPlace({
        crStatus: a.crStatus, bugbot: a.bugbot, openThreads: pr.openThreads, checksGreen: pr.checksGreen,
        alreadyApproved: pr.bugbotApprovedHead,
    });
    let approved = !!pr.bugbotApprovedHead;
    if (want.ok && !approved && !o['dry-run']) {
        const body = `<!-- bugbot sha=${pr.headSha} verdict=approve scope=full -->\nBugbot approved this head in place of a stalled CodeRabbit.`;
        const res = ghOnHead(pr, pr.headSha, ['api', `repos/${pr.slug}/pulls/${pr.number}/reviews`, '-X', 'POST', '--input', '-'], {
            input: JSON.stringify({ commit_id: pr.headSha, event: 'APPROVE', body }),
        });
        if (res.code) {
            // Self-approval is often refused when bugbot posts as the PR author; the success status still stands.
            log({ event: 'bugbot-approve-blocked', pr: pr.url, sha: pr.headSha, error: res.err.slice(0, 200) });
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
/** The PR's own changes at a commit (base...sha, so measured from the merge base), or null. */
function ownChangesAt(pr, sha) {
    if (!pr.baseRef) return null;
    const cmp = gh(['api', `repos/${pr.slug}/compare/${encodeURIComponent(pr.baseRef)}...${sha}`]);
    if (cmp.code) return null;
    try {
        return ownChanges(JSON.parse(cmp.out).files || []);
    } catch {
        return null;
    }
}

/**
 * A head that only merged the base branch in (the PR's own changes identical to a
 * commit bugbot already passed) inherits that verdict instead of a full re-review.
 * Posts a trusted marker review on the head, so the usual gate reads it.
 * @returns {object|null} the carried verdict, or null when it cannot be carried.
 */
function carryOverVerdict(pr) {
    const prior = latestPassedVerdict(pr.reviews, { trustedAuthors: trustedAuthors() });
    if (!prior || prior.sha === pr.headSha) return null;
    const before = ownChangesAt(pr, prior.sha);
    const now = ownChangesAt(pr, pr.headSha);
    if (!sameOwnChanges(before, now)) return null;
    const body = `<!-- bugbot sha=${pr.headSha} verdict=${prior.verdict} scope=full -->\n### Bugbot review: carried over\n\nThe PR's own changes at this commit are identical to ${prior.sha.slice(0, 7)}, which bugbot already reviewed ([verdict](${prior.url})); the new commits only bring in \`${pr.baseRef}\`. The verdict carries over.\n\n<sub>bugbot</sub>`;
    if (o['dry-run']) return { ...prior, carriedFrom: prior.sha, sha: pr.headSha };
    const post = ghOnHead(pr, pr.headSha, ['api', `repos/${pr.slug}/pulls/${pr.number}/reviews`, '-X', 'POST', '--input', '-', '--jq', '.html_url'], {
        input: JSON.stringify({ commit_id: pr.headSha, event: 'COMMENT', body }),
    });
    if (post.code) {
        log({ event: 'bugbot-error', pr: pr.url, sha: pr.headSha, error: `carry-over post failed: ${post.err.slice(0, 200)}` });
        return null;
    }
    writeStatus(pr, 'success', statusDescription(prior.verdict, false), post.out);
    log({ event: 'bugbot-carried', pr: pr.url, sha: pr.headSha, from: prior.sha, verdict: prior.verdict, url: post.out });
    return { ...prior, carriedFrom: prior.sha, sha: pr.headSha, url: post.out };
}

async function handle(slug, number, { force = false, budget = { left: Infinity }, pr: preloaded } = {}) {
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
        const openBugbot = pr.threads.filter((t) => !t.isResolved && String(t.comments[0]?.body || '').includes(THREAD_MARK)).length;
        if (canClearVerdict({ verdict: a.bugbot.verdict, scope: a.bugbot.scope, openBugbotThreads: openBugbot, reviewBody: review?.body })) {
            const body = `<!-- bugbot sha=${pr.headSha} verdict=comment scope=full -->\n### Bugbot review: 💬 Findings answered\n\nEvery finding from the [earlier review](${a.bugbot.url}) of this commit was answered on its thread and resolved, so the verdict is cleared.\n\n<sub>bugbot</sub>`;
            const post = ghOnHead(pr, pr.headSha, ['api', `repos/${pr.slug}/pulls/${pr.number}/reviews`, '-X', 'POST', '--input', '-', '--jq', '.html_url'], {
                input: JSON.stringify({ commit_id: pr.headSha, event: 'COMMENT', body }),
            });
            if (!post.code) {
                writeStatus(pr, 'success', 'Findings answered (fallback review)', post.out);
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
        const acted = await fixOrHandBack(pr, findingsFromThreads(pr.threads));
        if (acted) return { pr: pr.url, action: acted, gate: a.gate };
    }
    const so = standoffStep(pr, a);
    if (so) return { pr: pr.url, action: so, gate: a.gate };
    const signed = signOff(pr, a);
    if (signed && !o['dry-run']) { pr = loadPr(slug, number); a = assess(pr); }
    const unjammed = unjam(pr, a);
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
        const ok = pr.state === 'OPEN' && !pr.isDraft && a.gate.ok && riskGate.ok;
        console.log(JSON.stringify({ pr: pr.url, head: pr.headSha, ok, risk, reviewGate: a.gate, riskGate }, null, 2));
        process.exit(ok ? 0 : 3);
    }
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
    const found = sweepCandidates(ghJson(['search', 'prs', '--owner', owner, '--state', 'open', '--limit', '100',
        '--json', 'number,repository,author,labels,isDraft,url']), { skipRepos: C.skipRepos, skipLabel: C.skipLabel });
    const loaded = [];
    for (const p of found) {
        try {
            const pr = loadPr(`${owner}/${p.repository.name}`, p.number);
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
    const prs = prioritizeCandidates(loaded);
    // For the status line, which never calls GitHub: which PRs are still open as of this sweep.
    try {
        writeFileSync(join(HOME, 'bugbot-open.json'), JSON.stringify({ at: new Date().toISOString(), prs: prs.map((p) => p.url) }));
    } catch { /* best effort */ }
    const budget = { left: Number(o.max ?? C.maxPerSweep) };
    const results = [];
    for (const p of prs) {
        try {
            results.push(await handle(p.slug, p.number, { budget, pr: p }));
        } catch (e) {
            log({ event: 'bugbot-error', pr: p.url, error: String(e.message).slice(0, 200) });
        }
    }
    const acted = results.filter((r) => !['wait', 'none', 'reviewed'].includes(r.action));
    // Heartbeat for the status line, even when nothing needed doing.
    log({ event: 'bugbot-sweep', prs: prs.length, acted: acted.length, always });
    console.log(`bugbot sweep: ${prs.length} PR(s), ${acted.length} acted${acted.length ? `: ${acted.map((r) => `${r.pr} ${r.action}`).join('; ')}` : ''}`);
}

main().catch((e) => {
    console.error(e.message);
    process.exit(1);
});
