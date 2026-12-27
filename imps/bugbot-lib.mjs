// bugbot: pure decisions for the early-backup PR reviewer (imps/bugbot.mjs).
//
// Bugbot steps in when CodeRabbit is stalling a PR, not alongside it. Rate-limit
// text stalls at once; a new head with no CodeRabbit activity stalls after
// graceMinutes (5); a pending CodeRabbit check stalls after pendingMaxMinutes
// (10). `bugbot.always=true` or IMPS_BUGBOT_ALWAYS=1 is a non-default opt-in to
// review every head. A fresh CodeRabbit review is never dismissed. When bugbot
// approves a stalled head, it can post a GitHub APPROVE and dismiss a stale
// CodeRabbit CHANGES_REQUESTED. Contract: imps/STANDARD.md § Bugbot.
//
// This file holds the review decisions and is the public surface: diff reading, findings, auto-fix, unjam and
// the shared markers live in the sibling bugbot-*.mjs modules and are re-exported here.

import { parseJsonLenient, lastJsonObject } from './lib.mjs';
// CodeRabbit comment readers live in coderabbit.mjs; re-exported so `import … from './bugbot-lib.mjs'` keeps working.
export * from './coderabbit.mjs';
import { CR_STALL_TEXT, crCleanCommit, crSkippedCommit, isCodeRabbit } from './coderabbit.mjs';
import { getTier } from './tiers.mjs';
export * from './bugbot-diff.mjs';
export * from './bugbot-findings.mjs';
export * from './bugbot-outside.mjs';
export * from './bugbot-autofix.mjs';
export * from './bugbot-unjam.mjs';
// bugbot-marks.mjs also exports helpers the siblings share; those stay out of this surface.
export { THREAD_MARK, ACCEPTED_MARK, REFUSED_ANCHORS_HEADING, REROLL_MARK, bugbotPassed } from './bugbot-marks.mjs';
import { rightSideLines } from './bugbot-diff.mjs';
import { machineModel } from './job-model.mjs';
import { outsideFindings } from './bugbot-outside.mjs';
import { THREAD_MARK, ACCEPTED_MARK, OUTSIDE_HEADING, REFUSED_ANCHORS_HEADING, REROLL_MARK, bugbotPassed, ts } from './bugbot-marks.mjs';

export const BUGBOT_MARK = '<!-- bugbot';
export const STATUS_CONTEXT = 'bugbot';

export const BUGBOT_DEFAULTS = {
    always: false, // opt-in: review every head, not only when CodeRabbit is stalled
    graceMinutes: 5, // a new head with no CodeRabbit activity is stalled after this
    pendingMaxMinutes: 10, // a CodeRabbit check still pending after this long counts as stalled
    parallel: 3, // PRs handled at once in a sweep (one at a time, six reviews took 20 min)
    maxPerSweep: 6, // bugbot reviews per sweep (each one is a 9router completion)
    perPrPerDay: 6, // bugbot reviews of one PR in 24 h, so a fix/re-review loop cannot spin
    skipLabel: 'bugbot:skip',
    skipRepos: ['security-program', '9router', '9router-fork'],
};

/** Default off. `bugbot.always=true` or `IMPS_BUGBOT_ALWAYS=1` reviews every head; `=0` or `always=false` forces off. */
export function alwaysEnabled(cfg = {}, env = process.env) {
    if (String(env.IMPS_BUGBOT_ALWAYS ?? '') === '0' || cfg.always === false) return false;
    if (String(env.IMPS_BUGBOT_ALWAYS ?? '') === '1' || cfg.always === true) return true;
    return BUGBOT_DEFAULTS.always;
}

/** New review of this head? Only when CodeRabbit is stalled, or when always/--force is on. Rerolls are decided by canRerollVerdict. */
export function shouldReviewHead({ bugbot = null, crStatus = null, always = BUGBOT_DEFAULTS.always, force = false } = {}) {
    if (bugbot) return false;
    return Boolean(always || force || crStatus?.stalled);
}

// Its reply when the head commit was in fact already reviewed.
const CR_ALREADY_REVIEWED = /already reviewed the last commit/i;

/**
 * Where does CodeRabbit stand on the PR's current head commit?
 * Pure; every input is passed in.
 *  reviewed      it submitted a review for the head commit, or its summary says a clean review covered it
 *  working       its check on the head is still pending (give it time)
 *  waiting       the head is younger than the grace period
 *  rate-limited  its latest note after the head says it will not review (stalled)
 *  silent        no review for the head after the grace period (stalled)
 *  absent        it has never touched this PR (no CodeRabbit here; stalled)
 * @returns {{state:string, stalled:boolean, reason:string}}
 */
export function codeRabbitStatus({ headSha, headAt, reviews = [], comments = [], checks = [], now = Date.now(), graceMinutes = BUGBOT_DEFAULTS.graceMinutes, pendingMaxMinutes = BUGBOT_DEFAULTS.pendingMaxMinutes } = {}) {
    const out = (state, reason) => ({ state, stalled: ['rate-limited', 'silent', 'absent'].includes(state), reason });
    const crReviews = reviews.filter((r) => isCodeRabbit(r.author));
    if (crReviews.some((r) => r.commit === headSha && r.state !== 'PENDING')) return out('reviewed', 'CodeRabbit reviewed the head commit');

    const headTime = ts(headAt);
    const age = now - headTime;
    const crCheck = checks.find((c) => /coderabbit/i.test(c.name || ''));
    const crComments = comments.filter((c) => isCodeRabbit(c.author)).sort((a, b) => ts(a.createdAt) - ts(b.createdAt));
    // A proven clean review of the head outranks a rate-limit block left beside it.
    if (/^success$/i.test(crCheck?.state || '') && crComments.some((c) => crCleanCommit(c.body, headSha)))
        return out('reviewed', 'CodeRabbit reviewed the head with no actionable comments');
    // Rate-limit text stalls immediately, even with a pending check or a young head.
    if (crComments.some((c) => crSkippedCommit(c.body, headSha))) return out('rate-limited', 'CodeRabbit says it skipped the head (rate limit)');
    const afterHead = crComments.filter((c) => ts(c.createdAt) >= headTime);
    const latest = afterHead[afterHead.length - 1];
    if (latest && CR_STALL_TEXT.test(latest.body || '')) return out('rate-limited', 'CodeRabbit says it is rate-limited for this head');
    if (latest && CR_ALREADY_REVIEWED.test(latest.body || '')) return out('reviewed', 'CodeRabbit says it already reviewed the head');

    if (crCheck && /^(PENDING|IN_PROGRESS|QUEUED|EXPECTED|pending)$/i.test(crCheck.state || '') && age < pendingMaxMinutes * 60_000)
        return out('working', 'CodeRabbit check is still running');

    if (age < graceMinutes * 60_000) return out('waiting', `head is ${Math.round(age / 60_000)} min old (grace ${graceMinutes} min)`);
    if (!crReviews.length && !crComments.length && !crCheck) return out('absent', 'CodeRabbit has not touched this PR');
    const staleBlock = crReviews.some((r) => r.state === 'CHANGES_REQUESTED' && r.commit && r.commit !== headSha);
    return out('silent', staleBlock
        ? 'CodeRabbit requested changes on an older head and has not re-reviewed'
        : `no CodeRabbit review of the head after ${graceMinutes} min`);
}

/**
 * A partial verdict stops mattering once CodeRabbit itself reviewed the head and left nothing open.
 * Not when bugbot's own findings could be lost: a request_changes with findings listed only in the
 * summary has no thread anyone had to answer.
 */
export function shouldSupersedePartial({ bugbot, reviewBody = '', crStatus, crBlocksHead = false, openThreads = 0, statusState = '' } = {}) {
    if (bugbot?.scope !== 'partial' || !/^(failure|error)$/i.test(statusState)) return false;
    if (crStatus?.state !== 'reviewed' || crBlocksHead || openThreads > 0) return false;
    return bugbot.verdict !== 'request_changes'
        || !(String(reviewBody).includes(OUTSIDE_HEADING) || String(reviewBody).includes(REFUSED_ANCHORS_HEADING));
}

/** Read `<!-- bugbot sha=<sha> verdict=<verdict> scope=<full|partial> -->` from a review body. */
export function parseBugbotMarker(body = '') {
    const m = String(body).match(/<!-- bugbot sha=([0-9a-f]{7,40}) verdict=(approve|comment|request_changes)(?: scope=(full|partial))? -->/);
    return m ? { sha: m[1], verdict: m[2], scope: m[3] || 'full' } : null;
}

/**
 * The latest bugbot verdict for this exact head commit, or null. A marker only
 * counts on a review written by a trusted bugbot account and submitted on the
 * head commit itself, so a pasted marker cannot pass the gate.
 */
export function bugbotVerdictFor(reviews = [], headSha, { trustedAuthors = [] } = {}) {
    const trusted = new Set(trustedAuthors.map((a) => String(a).toLowerCase()));
    let found = null;
    for (const r of [...reviews].sort((a, b) => ts(a.submittedAt) - ts(b.submittedAt))) {
        const m = parseBugbotMarker(r.body);
        if (!m || !headSha || m.sha !== headSha || r.commit !== headSha) continue;
        if (!trusted.has(String(r.author || '').toLowerCase())) continue;
        found = { ...m, url: r.url || null };
    }
    return found;
}

const escapeCell = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
const VERDICT_LABEL = { approve: '✅ No blocking issues', comment: '💬 Minor findings', request_changes: '⛔ Changes needed' };

/**
 * Turn a parsed review (lib.mjs parseReview) into a GitHub review payload.
 * Findings above nit that point at a line visible in the diff become inline
 * threads (no `<!-- imp-` marker, so the imp fix round treats them as
 * feedback); the rest go in the summary.
 */
export function buildBugbotReview(rv, { diff = '', headSha, reason = '', model = machineModel(), served = [], partial = false, reroll = false, parts = 1 } = {}) {
    const lines = rightSideLines(diff);
    const comments = [];
    const unplaced = [];
    for (const f of rv.findings || []) {
        if (f.severity === 'nit') continue;
        const okLine = f.file && Number.isInteger(f.line) && lines.get(f.file)?.has(f.line);
        if (!okLine) {
            unplaced.push(f);
            continue;
        }
        comments.push({
            path: f.file,
            line: f.line,
            side: 'RIGHT',
            body: `${THREAD_MARK}\n**${f.severity}** · ${f.title}\n\n${f.detail}\n\n<sub>bugbot: fallback review while CodeRabbit is unavailable. Fix it, or reply with evidence; bugbot reads the reply and resolves the thread if it holds.</sub>`,
        });
    }
    const nits = (rv.findings || []).filter((f) => f.severity === 'nit').slice(0, 3);
    const body = [
        `<!-- bugbot sha=${headSha} verdict=${rv.verdict} scope=${partial ? 'partial' : 'full'} -->`,
        ...(reroll ? [REROLL_MARK(headSha)] : []),
        `### Bugbot review: ${VERDICT_LABEL[rv.verdict] || rv.verdict}`,
        '',
        rv.summary || '(no summary)',
        '',
        `CodeRabbit could not review this head (${reason || 'unavailable'}), so this adversarial review stands in for it. ${comments.length} finding(s) are inline threads.`,
    ];
    if (parts > 1) body.push('', `The diff was reviewed in ${parts} parts, so a problem that only shows across two parts can be missed.`);
    if (partial) body.push('', '**The diff was too large to review in full**, so this review does not count as a pass: the `bugbot` status stays failing until CodeRabbit or a human reviews the rest.');
    if (unplaced.length) {
        body.push('', OUTSIDE_HEADING, '', '| | Finding | Where |', '| --- | --- | --- |');
        for (const f of unplaced) body.push(`| **${f.severity}** | ${escapeCell(f.title)} | \`${escapeCell(f.file || '?')}${f.line ? `:${f.line}` : ''}\` |`);
        for (const f of unplaced) body.push('', `<details><summary><b>${f.severity}</b>: ${f.title}</summary>\n\n${f.detail}\n\n</details>`);
    }
    if (nits.length) body.push('', `Nits: ${nits.map((f) => `${f.title} (\`${f.file}${f.line ? `:${f.line}` : ''}\`)`).join('; ')}`);
    const statusState = rv.verdict === 'request_changes' || partial ? 'failure' : 'success';
    body.push('', `<sub>Read-only review through 9router (\`${model}\`, served ${served.join(', ') || '?'}). Bugbot never edits code or merges; the \`bugbot\` status on this commit is ${statusState}.</sub>`);
    return { body: body.join('\n'), comments, unplaced, statusState };
}

/**
 * Why a write (review, approve, dismiss, merge) for `sha` must not go out, from a fresh `gh pr view --json state,headRefOid`,
 * or null when the PR is still open on that head. The sweep works from a snapshot taken minutes earlier: .github#516
 * got a request_changes review for ae239b9 two minutes after it merged on a later head (2026-12-02).
 */
export function staleWriteReason(view, sha) {
    if (!view) return 'PR could not be re-read';
    if (view.state && view.state !== 'OPEN') return `PR is ${String(view.state).toLowerCase()}`;
    if (!view.headRefOid || view.headRefOid !== sha) return `head moved to ${String(view.headRefOid || '?').slice(0, 7)}`;
    return null;
}

/**
 * May CodeRabbit's CHANGES_REQUESTED be dismissed? Only when CodeRabbit is
 * stalled on the head, bugbot passed this exact head, every thread is resolved
 * and checks are green. A working CodeRabbit is never overridden.
 */
export function shouldDismissCodeRabbit({ crLatestState, crStatus, bugbot, openThreads = 0, checksGreen = false, standoff = null } = {}) {
    if (crLatestState !== 'CHANGES_REQUESTED') return { ok: false, reason: 'CodeRabbit is not blocking' };
    // 'standoff' path (standoff-lib.mjs): CodeRabbit is working, but a cycle after bugbot's record none of its open
    // threads asks for a change this diff can make. Those threads are resolved (with follow-ups) just before dismissal.
    if (!crStatus?.stalled && standoff?.stage === 'dismiss') {
        if (!bugbot || bugbot.verdict !== 'approve' || bugbot.scope === 'partial') return { ok: false, reason: 'standoff needs a full bugbot approve of the head' };
        if (!checksGreen) return { ok: false, reason: 'checks are not green' };
        return { ok: true, path: 'standoff', reason: `standoff: ${standoff.reason}` };
    }
    if (!crStatus?.stalled) return { ok: false, reason: `CodeRabbit is ${crStatus?.state || 'unknown'} on the head; defer to it` };
    if (!bugbot) return { ok: false, reason: 'no bugbot review of the head yet' };
    if (!bugbotPassed(bugbot)) return { ok: false, reason: bugbot.scope === 'partial' ? 'bugbot only reviewed part of the diff' : 'bugbot requests changes on the head' };
    if (openThreads > 0) return { ok: false, reason: `${openThreads} review thread(s) still open` };
    if (!checksGreen) return { ok: false, reason: 'checks are not green' };
    return { ok: true, reason: 'CodeRabbit is stalled; bugbot passed the head with every thread resolved and green checks' };
}

/** Merge review rule: CodeRabbit passed the head, or bugbot signed off a stalled head; no open thread; checks green. */
export function reviewGate({ crApprovedHead = false, crBlocksHead = false, bugbotApprovedHead = false, crStatus, bugbot, openThreads = 0, checksGreen = false } = {}) {
    if (!checksGreen) return { ok: false, reason: 'checks are not green' };
    if (openThreads > 0) return { ok: false, reason: `${openThreads} review thread(s) still open` };
    if (crApprovedHead) return { ok: true, reason: 'CodeRabbit approved the head' };
    if (bugbotApprovedHead) return { ok: true, reason: 'bugbot approved the head' };
    // Repos with CodeRabbit approvals disabled only ever get COMMENTED reviews (`@coderabbitai approve` is refused,
    // stash#425): a review of the head that requests nothing, with every thread answered, is the clean review.
    if (crStatus?.state === 'reviewed' && !crBlocksHead) return { ok: true, reason: 'CodeRabbit reviewed the head and left nothing open' };
    if (crStatus?.stalled && bugbotPassed(bugbot)) return { ok: true, reason: `CodeRabbit ${crStatus.state}; bugbot passed the head` };
    if (crStatus?.stalled) return { ok: false, reason: !bugbot ? 'CodeRabbit stalled and bugbot has not reviewed the head' : bugbot.scope === 'partial' ? 'bugbot only reviewed part of the diff' : 'bugbot requests changes on the head' };
    return { ok: false, reason: `waiting for CodeRabbit (${crStatus?.state || 'unknown'})` };
}

/** Post a GitHub APPROVE in place of a stalled CodeRabbit? Only a full-scope approve, green checks, no open threads. */
export function shouldApproveInPlace({ crStatus, bugbot, openThreads = 0, checksGreen = false, alreadyApproved = false } = {}) {
    if (alreadyApproved) return { ok: false, reason: 'already approved the head' };
    if (!crStatus?.stalled) return { ok: false, reason: `CodeRabbit is ${crStatus?.state || 'unknown'} on the head` };
    if (!bugbot || bugbot.verdict !== 'approve' || bugbot.scope === 'partial')
        return { ok: false, reason: !bugbot ? 'no bugbot review of the head yet' : 'bugbot did not approve the head' };
    if (openThreads > 0) return { ok: false, reason: `${openThreads} review thread(s) still open` };
    if (!checksGreen) return { ok: false, reason: 'checks are not green' };
    return { ok: true, reason: 'CodeRabbit is stalled; bugbot approved the head' };
}

/**
 * Bugbot threads waiting for bugbot: unresolved, opened by bugbot, and the last
 * word is someone else's (a fix round's "Fixed in …" / "Pushing back", or a human).
 */
export function threadsAwaitingBugbot(threads = []) {
    return threads.filter((t) => {
        const cs = t.comments || [];
        if (t.isResolved || cs.length < 2) return false;
        if (!String(cs[0].body || '').includes(THREAD_MARK)) return false;
        return !String(cs[cs.length - 1].body || '').includes(THREAD_MARK);
    });
}

/** Bugbot threads it already accepted (its own last reply says so) that are still unresolved. */
export function acceptedButOpen(threads = []) {
    return threads.filter((t) => {
        const cs = t.comments || [];
        if (t.isResolved || cs.length < 2 || !String(cs[0].body || '').includes(THREAD_MARK)) return false;
        return String(cs[cs.length - 1].body || '').includes(ACCEPTED_MARK);
    });
}

/**
 * When did this head reach the PR? GitHub does not expose push time, so use the
 * later of the commit date and when bugbot first saw the SHA: an old commit
 * pushed now still gets the full grace period.
 */
export function headArrival({ committedAt, firstSeenAt } = {}) {
    const c = ts(committedAt);
    const f = ts(firstSeenAt);
    return new Date(Math.max(c, f) || Date.now()).toISOString();
}

/**
 * A `request_changes` head verdict whose findings were all answered on threads
 * (every bugbot thread resolved) may be cleared to `comment` without a new
 * commit. A blocker or major listed outside the diff has no thread: each must
 * be among `accepted`, the titles whose quoted reply bugbot accepted.
 */
export function canClearVerdict({ verdict, scope = 'full', openBugbotThreads = 0, reviewBody = '', accepted = [] } = {}) {
    if (verdict !== 'request_changes' || scope === 'partial' || openBugbotThreads > 0) return false;
    const outside = String(reviewBody).split(OUTSIDE_HEADING)[1] || '';
    const listed = outside.match(/\| \*\*(blocker|major)\*\* \|/g)?.length || 0; // a row that does not parse stays unanswered
    return listed === outsideFindings(reviewBody).filter((f) => /^(blocker|major)$/.test(f.severity) && accepted.includes(f.title)).length;
}

/** Read bugbot's answer to a reply: `{"decision":"accept|keep","reply":"…"}` in a json block. */
export function parseThreadJudgement(text = '') {
    const blocks = [...String(text).matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)].map((m) => m[1]);
    // Models sometimes answer with a bare object: take the last {...} that names a decision.
    if (!blocks.length) {
        const bare = lastJsonObject(text, 'decision');
        if (bare) blocks.push(bare);
    }
    if (!blocks.length) return { error: 'no json block' };
    try {
        const raw = parseJsonLenient(blocks[blocks.length - 1]);
        if (!['accept', 'keep'].includes(raw.decision)) return { error: `bad decision ${raw.decision}` };
        return { decision: raw.decision, reply: String(raw.reply || '').trim() || (raw.decision === 'accept' ? 'Agreed.' : 'This still applies.') };
    } catch (e) {
        return { error: `unparseable json: ${e.message}` };
    }
}

export const isDependabot = (login = '') => /dependabot/i.test(String(login));
export const isBotAuthor = (login = '') => !isDependabot(login) && /\[bot\]$|^app\/|^(renovate|github-actions)$/i.test(String(login));
export const LOCKFILE_NAME = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.ya?ml|bun\.lockb?|Cargo\.lock|Gemfile\.lock|composer\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|go\.sum|go\.work\.sum|flake\.lock|Podfile\.lock|Package\.resolved|gradle\.lockfile|packages\.lock\.json|paket\.lock)$/i;
export const isLockfileOnly = (paths = []) => {
    const list = (paths || []).map((p) => (p && p.filename) || p).filter(Boolean);
    return list.length > 0 && list.every((p) => LOCKFILE_NAME.test(String(p)));
};
export const isImpPr = (labels = []) => (labels || []).some((l) => {
    const n = String(l?.name || l || '');
    return n === 'imp' || n.startsWith('imp:');
});

/** Stalled first (so a CodeRabbit stall is reviewed this sweep), then imp PRs, green checks, oldest head. */
export function prioritizeCandidates(prs = [], { answeredFirst = answeredFirstOn(), tiers = {} } = {}) {
    const age = (p) => ts(p.headAt) || Number.POSITIVE_INFINITY;
    // Repo tier (tiers.mjs: T1 first, unknown T3), so T1/T2 PRs are reached first when a rate limit cuts the sweep short.
    const tierOf = (p) => getTier(String(p.slug || '').split('/').pop(), tiers);
    // A reply waiting on a bugbot thread is a cheap judgement that can unblock a PR at once, while a new
    // review takes minutes. Answered PRs go first so a long sweep doesn't leave them for the next cycle
    // (.github#520 waited 55 min after its threads were answered, Dec 2). Kill switch: IMPS_BUGBOT_ANSWERED_FIRST=0.
    const answered = (p) => answeredFirst && threadsAwaitingBugbot(p.threads || []).length > 0;
    return [...prs].sort((a, b) => {
        const ans = answered(b) - answered(a);
        if (ans) return ans;
        const stall = !!b.stalled - !!a.stalled;
        if (stall) return stall;
        const imp = isImpPr(b.labels) - isImpPr(a.labels);
        if (imp) return imp;
        const tier = tierOf(a) - tierOf(b);
        if (tier) return tier;
        const green = !!b.checksGreen - !!a.checksGreen;
        if (green) return green;
        return age(a) - age(b) || (a.number || 0) - (b.number || 0);
    });
}

export const answeredFirstOn = (env = process.env) => env.IMPS_BUGBOT_ANSWERED_FIRST !== '0' && env.IMPS_BUGBOT_ANSWERED_FIRST !== 'false';

/** Not drafts, forks, skipRepos, skipLabel, or bot authors (except Dependabot). Lockfile-only Dependabot PRs drop when a file list is already present. */
export function sweepCandidates(prs = [], { skipRepos = BUGBOT_DEFAULTS.skipRepos, skipLabel = BUGBOT_DEFAULTS.skipLabel } = {}) {
    return prs.filter((p) => {
        if (p.isDraft) return false;
        const repo = p.repository?.name || p.repo;
        if (skipRepos.includes(repo)) return false;
        if (p.isCrossRepository === true || p.crossRepository === true) return false;
        const author = p.author?.login || p.author || '';
        if (isBotAuthor(author)) return false;
        if ((p.labels || []).some((l) => (l.name || l) === skipLabel)) return false;
        const files = p.files || p.paths || p.currentPaths;
        return !(files && isDependabot(author) && isLockfileOnly(files));
    });
}

/** How many bugbot reviews this PR got in the last 24 h (from bugbot.jsonl events). */
export function reviewsInLastDay(events = [], prUrl, now = Date.now()) {
    return events.filter((e) => e && e.event === 'bugbot-review' && !e.dryRun && e.pr === prUrl && now - ts(e.at) < 24 * 3600_000).length;
}

const prName = (url = '') => {
    const m = String(url).match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/);
    return m ? `${m[1]}#${m[2]}` : String(url);
};

/**
 * What the status line shows for bugbot, from bugbot.jsonl events only (no network).
 * `blocked` lists PRs whose latest bugbot verdict on a head asks for changes (or was partial)
 * and was not cleared since.
 */
export function bugbotSummary(events = [], now = Date.now(), { open = null } = {}) {
    const day = events.filter((e) => e && !e.dryRun && now - ts(e.at) < 24 * 3600_000);
    const reviews = day.filter((e) => e.event === 'bugbot-review');
    const threads = day.filter((e) => e.event === 'bugbot-thread');
    const latest = new Map(); // pr -> { verdict, partial, sha, at, counts }
    for (const e of day) {
        if (e.event === 'bugbot-review') latest.set(e.pr, { verdict: e.verdict, partial: !!e.partial, sha: e.sha, at: e.at, counts: e.counts || {} });
        if (e.event === 'bugbot-superseded' && latest.get(e.pr)?.sha === e.sha) latest.set(e.pr, { ...latest.get(e.pr), verdict: 'comment', partial: false });
        if (e.event === 'bugbot-verdict-cleared' && latest.get(e.pr)?.sha === e.sha) latest.set(e.pr, { ...latest.get(e.pr), verdict: 'comment', partial: false });
    }
    const blocked = [...latest.entries()]
        .filter(([pr, v]) => (v.verdict === 'request_changes' || v.partial) && (!open || open.has(pr)))
        .map(([pr, v]) => ({ pr: prName(pr), why: v.partial ? 'partial' : `${(v.counts.blocker || 0) + (v.counts.major || 0)} blocking` }));
    // A sweep heartbeat is not activity: it only shows bugbot is alive.
    const last = events.filter((e) => e && !e.dryRun && /^bugbot-/.test(e.event || '') && e.event !== 'bugbot-sweep').reduce((t, e) => Math.max(t, ts(e.at)), 0);
    const lastSweep = events.filter((e) => e && e.event === 'bugbot-sweep').reduce((t, e) => Math.max(t, ts(e.at)), 0);
    return {
        reviews: reviews.length,
        changes: reviews.filter((e) => e.verdict === 'request_changes').length,
        passed: reviews.filter((e) => e.verdict !== 'request_changes' && !e.partial).length,
        partial: reviews.filter((e) => e.partial).length,
        accepted: threads.filter((e) => e.decision === 'accept').length,
        kept: threads.filter((e) => e.decision === 'keep').length,
        lifted: day.filter((e) => e.event === 'bugbot-dismiss').length,
        errorsLastHour: unrecoveredErrors(events, now),
        blocked,
        lastAt: last || null,
        lastSweepAt: lastSweep || null,
        lastReview: reviews.length ? { pr: prName(reviews[reviews.length - 1].pr), verdict: reviews[reviews.length - 1].verdict } : null,
    };
}

// PRs (or PR-less errors) that errored in the last hour with no review since: a later sweep's success clears the error.
function unrecoveredErrors(events, now) {
    const open = new Map();
    for (const e of events) {
        if (e?.event === 'bugbot-review') open.delete(e.pr);
        else if (e?.event === 'bugbot-error' && now - Date.parse(e.at) < 3600_000) open.set(e.pr || e.error, e);
    }
    return open.size;
}

/** Full rows while something is happening or blocked; otherwise the dim idle line. */
export const bugbotActive = (s, now = Date.now()) => !!s && (s.blocked.length > 0 || s.errorsLastHour > 0 || (s.lastAt && now - s.lastAt < 30 * 60_000));

// Hidden after the command, so CodeRabbit still parses `@coderabbitai approve` and bugbot can see it asked.
export const APPROVE_ASK_MARK = (sha) => `<!-- bugbot-approve-ask sha=${sha} -->`;

/**
 * CodeRabbit reviewed the head and its old CHANGES_REQUESTED is the only thing left: ask it once per head
 * to approve. Imp PRs are left to the fix round, which already does this for them.
 */
export function shouldAskCodeRabbitApproval({ crStatus, crLatestState, openThreads = 0, checksGreen = false, headSha, comments = [], historyComplete = false, isImpPr = false } = {}) {
    if (isImpPr) return { ok: false, reason: 'imp PR: the fix round asks' };
    if (crLatestState !== 'CHANGES_REQUESTED') return { ok: false, reason: 'CodeRabbit is not blocking' };
    if (crStatus?.state !== 'reviewed') return { ok: false, reason: `CodeRabbit is ${crStatus?.state || 'unknown'} on the head` };
    if (openThreads > 0) return { ok: false, reason: `${openThreads} review thread(s) still open` };
    if (!checksGreen) return { ok: false, reason: 'checks are not green' };
    if (comments.some((c) => String(c.body || '').includes(APPROVE_ASK_MARK(headSha)))) return { ok: false, reason: 'already asked for this head' };
    // Older comments were not read, so an earlier ask for this head may be among them: fail closed.
    if (!historyComplete) return { ok: false, reason: 'comment history incomplete; cannot rule out an earlier ask' };
    return { ok: true, reason: 'CodeRabbit reviewed the head, nothing is open and checks are green' };
}

/**
 * The latest passing bugbot verdict on any commit of the PR, or null. Same trust
 * rules as bugbotVerdictFor (trusted author, marker sha equals the review's commit);
 * used to carry a verdict over a head that only merged the base branch in.
 */
export function latestPassedVerdict(reviews = [], { trustedAuthors = [] } = {}) {
    const trusted = new Set(trustedAuthors.map((a) => String(a).toLowerCase()));
    let found = null;
    for (const r of [...reviews].sort((a, b) => ts(a.submittedAt) - ts(b.submittedAt))) {
        const m = parseBugbotMarker(r.body);
        if (!m || !r.commit || !r.commit.startsWith(m.sha)) continue;
        if (!trusted.has(String(r.author || '').toLowerCase())) continue;
        found = { ...m, sha: r.commit, url: r.url || null };
    }
    return bugbotPassed(found) ? found : null;
}
