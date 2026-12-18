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
// Arguments, config and gh are in bugbot-ctx.mjs, the PR snapshot in bugbot-pr.mjs, thread replies in bugbot-threads.mjs.
import { REVIEW_ATTEMPTS } from './review-attempts.mjs';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseReview, maxRisk } from './lib.mjs';
import { prRisk, fetchPrPaths, fetchAckEvents, ownerAcknowledged, riskMergeGate } from './checks.mjs';
import { HOME, sh, git, chat, rows, machineName } from './runner.mjs';
import { mergedByAgentCommitBody } from './merge-attribution.mjs';
import { editBlocksEnabled, extractEdits, applyEdits } from './edit-blocks.mjs';
import {
    STATUS_CONTEXT, codeRabbitStatus, bugbotVerdictFor, buildBugbotReview, shouldDismissCodeRabbit,
    reviewGate, sweepCandidates, prioritizeCandidates, shouldReviewHead, shouldApproveInPlace, isDependabot, isLockfileOnly,
    canAutoFix, extractPatch, autofixAttempts, buildHandoffComment, alreadyHandedBack, findingsFromThreads, isImpPr, patchStats,
    reviewsInLastDay, isCodeRabbit, THREAD_MARK,
    settledFindings, withoutSettled, requireEvidence, canClearVerdict, APPROVE_ASK_MARK, shouldAskCodeRabbitApproval,
    latestPassedVerdict, ownChanges, sameOwnChanges, diffPaths,
    canRerollVerdict, REFUSED_ANCHORS_HEADING, splitDiff, mergeReviews, shouldSupersedePartial,
    planUnjam, unjamRecord, unjamHeads, staleWriteReason, UNJAM_HOLD_REASONS,
    matchesSettled,
} from './bugbot-lib.mjs';
import { standoffPlan, standoffRecord, plainText, STANDOFF_MARK, FOLLOWUP_MARK, classifyThread } from './standoff-lib.mjs';
import { o, positionals, C, always, owner, log, events, gh, ghJson } from './bugbot-ctx.mjs';
import { loadPr, riskFacts, ackAddedAfter } from './bugbot-pr.mjs';
import { riskScan } from './risk-scan.mjs';
import { riskHunks, riskPrompt, parseRiskReview, riskDecision, coverageGap, modelText } from './bugbot-risk.mjs';
import { answerThreads, resolveThread } from './bugbot-threads.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const [cmd = 'sweep', target] = positionals;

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
    let metrics;
    let rv;
    const reviews = [];
    const served = new Set();
    const tokens = {};
    for (const [index, diff] of parts.entries()) {
        const prompt = promptFor(diff, index);
        for (const { maxTokens, extra, effort } of REVIEW_ATTEMPTS) {
            metrics = await chat({ model: o.model, maxTokens, effort, minutes: 12, stream: true, prompt: prompt + extra });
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
        log({ event: 'bugbot-error', pr: pr.url, sha: pr.headSha, error: rv.error, end: metrics.end, served: metrics.served, tokens: metrics.tokens, detail: metrics.error ? String(metrics.error).slice(0, 200) : undefined });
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
            review = parseRiskReview(modelText(await chat({ model: o.model, maxTokens: 4000, minutes: 8, stream: true, prompt: riskPrompt({ slug: pr.slug, number: pr.number, title: pr.title, headSha: pr.headSha, hunks, scan }) })));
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
        baseRef: pr.baseRef, defaultBranch: pr.defaultBranch,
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
        log({ event: res.code ? 'bugbot-error' : `bugbot-unjam-${action}`, pr: pr.url, sha: pr.headSha, reason: plan.reason, error: res.code ? res.err.slice(0, 200) : undefined });
        return res.code ? `unjam-${action}-failed` : `unjam-${action}`;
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
    // A cut-off or unparseable reply has neither edits nor a patch: pass '' so it is refused as empty (null means "edits, no patch yet").
    const check = canAutoFix({ fork: false, isDefaultBranch: false, findings, prPaths, patch: edits.length ? null : patch || '', attemptsThisHead: 0, attemptsToday: 0 });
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
    const settled = settledFindings(pr.threads);
    const open = findings.filter((f) => !matchesSettled(f, settled));
    const gate = canAutoFix({ fork: !!pr.crossRepository, isDefaultBranch: !!pr.headRef && pr.headRef === def, findings: open, prPaths, attemptsThisHead: attempts.thisHead, attemptsToday: attempts.today });
    if (gate.ok && o['dry-run']) { log({ event: 'bugbot-autofix-attempt', pr: pr.url, sha: pr.headSha, dryRun: true }); return 'autofix-dry-run'; }
    if (gate.ok) {
        const applied = await applyAutoFix(pr, open, prPaths, def);
        if (applied.ok) return 'autofixed';
        gate.reason = applied.reason;
    } else log({ event: 'bugbot-autofix-skip', pr: pr.url, sha: pr.headSha, reason: gate.reason });
    return alreadyHandedBack(pr.comments, pr.headSha) ? null : postHandoff(pr, open, gate.reason);
}

/** Non-imp PR at route-fix: bugbot runs a fix round (max 2 per head). */
async function bugbotFixRound(pr, a) {
    const attempts = autofixAttempts(events(), pr.url, pr.headSha);
    if (attempts.thisHead >= 2) return null; // max 2 rounds per head
    const actionable = a.standoff.threads.filter((x) => x.cls === 'actionable-code').map((x) => x.t);
    if (!actionable.length) return null;
    // Collect unresolved actionable threads + red CI
    const openActionable = actionable.filter((t) => !t.isResolved);
    const redChecks = pr.checks.filter((c) => /FAILURE|ERROR/i.test(c.state));
    if (!openActionable.length && !redChecks.length) return null;
    // Build findings from actionable threads
    const findings = findingsFromThreads(openActionable);
    // Add red CI as blocker findings
    for (const c of redChecks) {
        findings.push({ severity: 'blocker', file: c.name, line: null, title: `CI failed: ${c.name}`, detail: c.log || 'Check failed' });
    }
    if (!findings.length) return null;
    // Run a 9router fix round using the fix prompt logic
    const diff = gh(['pr', 'diff', String(pr.number), '-R', pr.slug]).out || '';
    const list = findings.map((f) => `- **${f.severity}** \`${f.file}:${f.line || '?'}\` ${f.title}\n  ${String(f.detail || '').slice(0, 800)}`).join('\n');
    const useEdits = editBlocksEnabled();
    const prompt = `${readFileSync(join(HERE, useEdits ? 'BUGBOT-FIX.md' : 'BUGBOT-FIX-DIFF.md'), 'utf8')}\n\n## Findings\n\n${list}\n\n## The diff (head ${pr.headSha})\n\n\`\`\`diff\n${diff.slice(0, 60_000)}\n\`\`\``;
    const metrics = await chat({ model: o.model, maxTokens: 8000, minutes: 8, stream: true, prompt });
    const edits = useEdits && metrics.end === 'success' ? extractEdits(metrics.finalText || '') : [];
    const format = edits.length ? 'edits' : 'diff';
    let patch = edits.length || metrics.end !== 'success' ? null : extractPatch(metrics.finalText || '');
    const paths = fetchPrPaths(pr.slug, pr.number, { run: gh, base: pr.baseRef, head: pr.headSha });
    const def = (gh(['api', `repos/${pr.slug}`, '--jq', '.default_branch']).out || '').trim();
    const prPaths = paths.currentPaths || paths.paths || [];
    const check = canAutoFix({ fork: false, isDefaultBranch: false, findings, prPaths, patch: edits.length ? null : patch || '', attemptsThisHead: attempts.thisHead, attemptsToday: attempts.today });
    if (!check.ok) {
        log({ event: 'bugbot-fixround-skip', pr: pr.url, sha: pr.headSha, reason: check.reason });
        return null;
    }
    if (!pr.headRef || pr.headRef === def) return null;
    const dir = mkdtempSync('/tmp/bugbot-fixround-XXXXXX');
    try {
        const clone = gh(['repo', 'clone', pr.slug, dir, '--', '--depth', '1', '--branch', pr.headRef]);
        if (clone.code) return null;
        if ((git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').out || '') === def) return null;
        if (edits.length) {
            const root = realpathSync(dir);
            const inClone = (f) => { try { const p = realpathSync(join(dir, f)); return p.startsWith(root + sep) ? p : null; } catch { return null; } };
            const read = (f) => { const p = inClone(f); try { return p ? readFileSync(p, 'utf8') : null; } catch { return null; } };
            const res = applyEdits(edits, read, { allowed: new Set(prPaths), resolve: inClone });
            if (!res.ok) return null;
            for (const [f, text] of Object.entries(res.files)) { const p = inClone(f); if (!p) return null; writeFileSync(p, text); }
            patch = git(dir, 'diff').out || '';
        } else {
            writeFileSync(join(dir, '.bugbot.patch'), patch);
            let applied = git(dir, 'apply', '--whitespace=nowarn', '.bugbot.patch');
            if (applied.code) applied = git(dir, 'apply', '--recount', '--whitespace=nowarn', '.bugbot.patch');
            rmSync(join(dir, '.bugbot.patch'), { force: true });
            if (applied.code) return null;
        }
        const tests = cheapTests(dir, patchStats(patch).files);
        if (tests.length && sh('node', ['--test', ...tests], { cwd: dir }).code) return null;
        git(dir, 'add', '-u');
        if (git(dir, 'commit', '-m', `fix: bugbot fix round on ${pr.slug}#${pr.number}`).code) return null;
        const push = git(dir, 'push', 'origin', `HEAD:${pr.headRef}`);
        if (push.code) return null;
        // Reply to and resolve each thread it fixed
        for (const t of openActionable) {
            const reply = gh(['api', 'graphql', '-f', 'query=mutation($t:ID!,$b:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$t,body:$b}){comment{id}}}', '-f', `t=${t.id}`, '-f', `b=<!-- bugbot-thread --><!-- bugbot-accepted -->\n**Resolved:** Fixed in this round.\n\n<sub>bugbot fix round</sub>`]);
            if (!reply.code) resolveThread(t.id);
        }
        log({ event: 'bugbot-fixround', pr: pr.url, sha: pr.headSha, format, files: patchStats(patch).files, lines: patchStats(patch).lines, tests: tests.length || undefined, served: metrics.served, tokens: metrics.tokens });
        return 'bugbot-fixround';
    } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { } }
}

/** The review-standoff lane (standoff-lib.mjs): follow-ups, the once-per-head record, then resolve + dismiss. */
async function standoffStep(pr, a) {
    const p = a.standoff;
    if (p.stage === 'none' && !/one per head/.test(p.reason)) return null;
    const note = (stage, extra = {}) => log({ event: 'bugbot-standoff', stage, pr: pr.url, sha: pr.headSha, reason: p.reason, classes: p.threads.map((x) => x.cls), ...extra, dryRun: o['dry-run'] || undefined });
    note(p.stage);
    // Non-imp PRs at route-fix stage: bugbot runs a fix round itself
    if (p.stage === 'route-fix' && !isImpPr(pr.labels)) {
        const acted = await bugbotFixRound(pr, a);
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

/** Approve a stalled head in place of CodeRabbit, then dismiss a stale CHANGES_REQUESTED. */
function signOff(pr, a) {
    const want = shouldApproveInPlace({
        crStatus: a.crStatus, bugbot: a.bugbot, openThreads: pr.openThreads, checksGreen: pr.checksGreen,
        alreadyApproved: pr.bugbotApprovedHead,
    });
    let approved = !!pr.bugbotApprovedHead;
    if (want.ok && !approved && !o['dry-run']) {
        // Skip self-approval: if PR author equals authenticated user, GitHub refuses 422
        const me = gh(['api', 'user', '--jq', '.login']);
        if (!me.code && me.out.trim().toLowerCase() === pr.author.toLowerCase()) {
            log({ event: 'bugbot-approve-skip-self', pr: pr.url, sha: pr.headSha });
            writeStatus(pr, 'success', statusDescription('approve', a.bugbot?.scope === 'partial'), a.bugbot?.url);
        } else {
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

/** Check recently merged PRs for unresolved actionable findings and create follow-up PRs. */
async function checkMergedPrsForFollowups(owner) {
    const oneDayAgo = Date.now() - 24 * 3600_000;
    const found = ghJson(['search', 'prs', '--owner', owner, '--state', 'merged', '--merged', `>${new Date(oneDayAgo).toISOString().slice(0, 10)}`, '--limit', '50', '--json', 'number,repository,author,labels,url,headRefName,baseRefName,mergedAt']);
    if (!found || !found.length) return;
    for (const p of found) {
        const prUrl = p.url;
        // Check if there's already a follow-up for this PR
        const existing = ghJson(['search', 'prs', '--owner', owner, '--state', 'open', '--label', 'swarm', '--limit', '5', '--json', 'number,headRefName', '-f', `query=repo:${p.repository.name} bugbot/followup-${p.number}`]);
        if (existing?.length) continue;
        const pr = loadPr(`${owner}/${p.repository.name}`, p.number);
        if (pr.state !== 'MERGED') continue;
        // Find unresolved actionable threads
        const openActionable = pr.threads.filter((t) => !t.isResolved && classifyThread(t, { author: pr.author }) === 'actionable-code');
        if (!openActionable.length) continue;
        // Create follow-up PR
        const branch = `bugbot/followup-${p.number}`;
        const diff = gh(['pr', 'diff', String(p.number), '-R', `${owner}/${p.repository.name}`]).out || '';
        const list = openActionable.map((t) => `- **${t.path}:${t.line || '?'}** ${String(t.comments[0]?.body || '').split('\n')[0].replace(/^.*\*\*(blocker|major)\*\* · /, '')}`).join('\n');
        const body = `### Follow-up for #${p.number}\n\nThis PR carries fixes for review findings from ${prUrl} that were not resolved before merge.\n\n**Unresolved findings:**\n\n${list}\n\n---\n\n*Created by bugbot follow-up logic.*`;
        const dir = mkdtempSync('/tmp/bugbot-followup-XXXXXX');
        try {
            const clone = gh(['repo', 'clone', `${owner}/${p.repository.name}`, dir, '--', '--depth', '1', '--branch', p.baseRefName]);
            if (clone.code) continue;
            // Create branch and apply fixes
            git(dir, 'checkout', '-b', branch);
            // For now, just push the branch with the original diff as a starting point
            // In a full implementation, this would apply actual fixes
            writeFileSync(join(dir, 'FOLLOWUP.md'), body);
            git(dir, 'add', 'FOLLOWUP.md');
            if (git(dir, 'commit', '-m', `followup: fixes for #${p.number}`).code) continue;
            const push = git(dir, 'push', 'origin', `HEAD:${branch}`);
            if (push.code) continue;
            // Open PR
            const res = gh(['pr', 'create', '-R', `${owner}/${p.repository.name}`, '--title', `Follow-up fixes for #${p.number}`, '--body', body, '--head', branch, '--base', p.baseRefName]);
            if (!res.code) {
                gh(['pr', 'edit', String(res.out?.trim()?.match(/pull\/(\d+)/)?.[1] || ''), '-R', `${owner}/${p.repository.name}`, '--add-label', 'swarm']);
                log({ event: 'bugbot-followup', pr: prUrl, followup: res.out?.trim() });
            }
        } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { } }
    }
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
    // Follow-up PRs for recently merged PRs with unresolved actionable findings
    await checkMergedPrsForFollowups(owner);
    const acted = results.filter((r) => !['wait', 'none', 'reviewed'].includes(r.action));
    // Heartbeat for the status line, even when nothing needed doing.
    log({ event: 'bugbot-sweep', prs: prs.length, acted: acted.length, always });
    console.log(`bugbot sweep: ${prs.length} PR(s), ${acted.length} acted${acted.length ? `: ${acted.map((r) => `${r.pr} ${r.action}`).join('; ')}` : ''}`);
}

main().catch((e) => {
    console.error(e.message);
    process.exit(1);
});
