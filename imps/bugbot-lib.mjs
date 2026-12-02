// bugbot: pure decisions for the early-backup PR reviewer (imps/bugbot.mjs).
//
// Bugbot steps in when CodeRabbit is stalling a PR, not alongside it. Rate-limit
// text stalls at once; a new head with no CodeRabbit activity stalls after
// graceMinutes (5); a pending CodeRabbit check stalls after pendingMaxMinutes
// (10). `bugbot.always=true` or IMPS_BUGBOT_ALWAYS=1 is a non-default opt-in to
// review every head. A fresh CodeRabbit review is never dismissed. When bugbot
// approves a stalled head, it can post a GitHub APPROVE and dismiss a stale
// CodeRabbit CHANGES_REQUESTED. Contract: imps/STANDARD.md § Bugbot.

import { parseJsonLenient, lastJsonObject } from './lib.mjs';
import { stackedOnBranch } from './stack.mjs';

export const BUGBOT_MARK = '<!-- bugbot';
export const STATUS_CONTEXT = 'bugbot';
// On every inline comment and thread reply bugbot writes, so it can find its own threads and its own last word.
export const THREAD_MARK = '<!-- bugbot-thread -->';

export const BUGBOT_DEFAULTS = {
    always: false, // opt-in: review every head, not only when CodeRabbit is stalled
    graceMinutes: 5, // a new head with no CodeRabbit activity is stalled after this
    pendingMaxMinutes: 10, // a CodeRabbit check still pending after this long counts as stalled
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

const CR_LOGIN = /^coderabbitai(\[bot\])?$/i;
export const isCodeRabbit = (login = '') => CR_LOGIN.test(String(login));

// CodeRabbit's own words when it will not review (free OSS quota, hourly chat limit, paused reviews).
export const CR_STALL_TEXT =
    /review(s)? rate limited|review limit reached|rate limit exceeded|used all free (oss )?reviews|rate limited by coderabbit|exceeded the limit for the number of|reviews? (are )?paused/i;
// Its reply when the head commit was in fact already reviewed.
const CR_ALREADY_REVIEWED = /already reviewed the last commit/i;

/** The text between one of CodeRabbit's own HTML comment markers, or '' when the block is not there. */
function crBlock(body, start, end) {
    const from = body.indexOf(start);
    const to = from < 0 ? -1 : body.indexOf(end, from + start.length);
    return to < 0 ? '' : body.slice(from + start.length, to);
}

/**
 * CodeRabbit edits its first summary comment in place, so a notice about a new head keeps the old
 * creation time. These read what the comment says about a commit, whenever it was written.
 */
export function crSkippedCommit(body = '', sha = '') {
    const block = crBlock(String(body), '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->',
        '<!-- end of auto-generated comment: rate limited by coderabbit.ai -->');
    return Boolean(sha) && new RegExp(`between [0-9a-f]{40} and ${sha}\\b`).test(block);
}

/** A clean incremental review posts no review object, only this: nothing actionable, and the commit it covered. */
export function crCleanCommit(body = '', sha = '') {
    const text = String(body);
    const status = crBlock(text, '<!-- recent_review_status_start -->', '<!-- recent_review_status_end -->');
    if (!sha || !/No actionable comments were generated/i.test(status)) return false;
    const covered = text.match(/<!-- final_review_risk_coverage:(\{[^}\n]*\}) -->/);
    if (!covered) return false;
    try {
        const c = JSON.parse(covered[1]);
        return c.kind === 'reviewed' && c.coveredCommitId === sha;
    } catch {
        return false;
    }
}

const ts = (s) => {
    const t = Date.parse(s || '');
    return Number.isFinite(t) ? t : 0;
};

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
 * One hunk cut at line boundaries into hunks of at most `room` characters, each with its own header,
 * so line numbers stay right. A line too long to fit by itself stays in an over-limit piece.
 */
function splitHunk(hunk, room) {
    const head = hunk.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@[^\n]*\n/);
    if (hunk.length <= room || !head) return [hunk];
    let oldAt = Number(head[1]);
    let newAt = Number(head[2]);
    const out = [];
    let body = '';
    let olds = 0;
    let news = 0;
    const flush = () => {
        if (!body) return;
        out.push(`@@ -${oldAt},${olds} +${newAt},${news} @@\n${body}`);
        oldAt += olds;
        newAt += news;
        body = '';
        olds = 0;
        news = 0;
    };
    for (const line of hunk.slice(head[0].length).split(/(?<=\n)/)) {
        // 60 covers the rewritten header.
        if (body && body.length + line.length + 60 > room) flush();
        body += line;
        if (line[0] === '-') olds++;
        else if (line[0] === '+') news++;
        else if (line[0] !== '\\') {
            olds++;
            news++;
        }
    }
    flush();
    return out;
}

/**
 * Split a unified diff into prompt-sized parts: whole files together where they fit, a big file
 * split between hunks (then between lines) with its header repeated. `truncated` is true only when one
 * line alone is over twice the limit and had to be cut, or there would be more than `maxParts` parts.
 */
export function splitDiff(diff = '', maxChars = 60_000, maxParts = 8) {
    let truncated = false;
    const pieces = [];
    for (const file of String(diff).split(/^(?=diff --git )/m).filter(Boolean)) {
        if (file.length <= maxChars) {
            pieces.push(file);
            continue;
        }
        const [header, ...hunks] = file.split(/^(?=@@ )/m);
        let cur = header;
        for (const hunk of hunks.length ? hunks.flatMap((h) => splitHunk(h, maxChars - header.length)) : ['']) {
            if (cur !== header && cur.length + hunk.length > maxChars) {
                pieces.push(cur);
                cur = header;
            }
            cur += hunk;
            // One indivisible line may take a part of its own at up to twice the size, read in full.
            if (cur.length > maxChars * 2) {
                truncated = true;
                pieces.push(`${cur.slice(0, maxChars * 2)}\n… (diff truncated)\n`);
                cur = header;
            }
        }
        if (cur !== header || !hunks.length) pieces.push(cur);
    }
    const parts = [];
    for (const piece of pieces) {
        const last = parts.length - 1;
        if (last >= 0 && parts[last].length + piece.length <= maxChars) parts[last] += piece;
        else parts.push(piece);
    }
    return { parts: parts.slice(0, maxParts), truncated: truncated || parts.length > maxParts };
}

/** One review from the per-part reviews: every finding once at its worst severity, and the verdict recomputed. */
export function mergeReviews(reviews = []) {
    const rank = ['blocker', 'major', 'minor', 'nit'];
    const worst = new Map();
    for (const f of reviews.flatMap((r) => r.findings || [])) {
        const key = `${f.file}:${f.line}:${f.title}`;
        const kept = worst.get(key);
        if (!kept || rank.indexOf(f.severity) < rank.indexOf(kept.severity)) worst.set(key, f);
    }
    const findings = [...worst.values()];
    const counts = Object.fromEntries(['blocker', 'major', 'minor', 'nit'].map((s) => [s, findings.filter((f) => f.severity === s).length]));
    const verdict = counts.blocker || counts.major ? 'request_changes' : counts.minor ? 'comment' : 'approve';
    return { verdict, summary: reviews.map((r) => r.summary).filter(Boolean).join(' '), findings, counts };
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

/** A bugbot result the gate may count as a pass: not request_changes, and the whole diff was reviewed. */
export const bugbotPassed = (b) => Boolean(b) && b.verdict !== 'request_changes' && b.scope !== 'partial';

/**
 * New-side line numbers each file shows in a unified diff (added and context
 * lines). GitHub only accepts an inline review comment on one of these lines.
 * @returns {Map<string, Set<number>>}
 */
export function rightSideLines(diff = '') {
    const files = new Map();
    let file = null;
    let line = 0;
    let oldLeft = 0; // lines of the current hunk still to read, per side (from the @@ header),
    let newLeft = 0; // so hunk content such as "+++ heading" is never mistaken for a file header
    for (const raw of String(diff).split('\n')) {
        if (oldLeft > 0 || newLeft > 0) {
            if (raw.startsWith('\\')) continue; // "\ No newline at end of file"
            const tag = raw[0];
            if (tag === '+') {
                if (file) files.get(file).add(line);
                line++;
                newLeft--;
            } else if (tag === '-') {
                oldLeft--;
            } else {
                if (file) files.get(file).add(line);
                line++;
                oldLeft--;
                newLeft--;
            }
            continue;
        }
        if (raw.startsWith('diff --git ')) {
            file = null;
            continue;
        }
        if (raw.startsWith('+++ ')) {
            const p = raw.slice(4).trim();
            file = p === '/dev/null' ? null : p.replace(/^b\//, '');
            if (file && !files.has(file)) files.set(file, new Set());
            continue;
        }
        const h = raw.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
        if (h) {
            oldLeft = h[1] === undefined ? 1 : Number(h[1]);
            line = Number(h[2]);
            newLeft = h[3] === undefined ? 1 : Number(h[3]);
        }
    }
    return files;
}

// Findings that got no thread are listed in the summary under one of these headings.
const OUTSIDE_HEADING = '**Findings outside the diff lines:**';
export const REFUSED_ANCHORS_HEADING = '**Inline findings (GitHub refused the line anchors):**';
// On the one forced re-review a head may get, so a second is refused from the PR itself, on any machine.
export const REROLL_MARK = (sha) => `<!-- bugbot-reroll sha=${sha} -->`;

const escapeCell = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
const VERDICT_LABEL = { approve: '✅ No blocking issues', comment: '💬 Minor findings', request_changes: '⛔ Changes needed' };

/**
 * Turn a parsed review (lib.mjs parseReview) into a GitHub review payload.
 * Findings above nit that point at a line visible in the diff become inline
 * threads (no `<!-- imp-` marker, so the imp fix round treats them as
 * feedback); the rest go in the summary.
 */
export function buildBugbotReview(rv, { diff = '', headSha, reason = '', model = 'MAX', served = [], partial = false, reroll = false, parts = 1 } = {}) {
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

// On a reply where bugbot accepted the answer, so a resolve that failed is retried without another judgement.
export const ACCEPTED_MARK = '<!-- bugbot-accepted -->';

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
 * commit, unless the review also carried blocker/major findings it could not
 * place inline: those were never answerable on a thread.
 */
export function canClearVerdict({ verdict, scope = 'full', openBugbotThreads = 0, reviewBody = '' } = {}) {
    if (verdict !== 'request_changes' || scope === 'partial' || openBugbotThreads > 0) return false;
    const outside = String(reviewBody).split(OUTSIDE_HEADING)[1] || '';
    return !/\| \*\*(blocker|major)\*\* \|/.test(outside);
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
export function prioritizeCandidates(prs = [], { answeredFirst = answeredFirstOn() } = {}) {
    const age = (p) => ts(p.headAt) || Number.POSITIVE_INFINITY;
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

export const HANDOFF_MARK = '<!-- bugbot-handoff';
export const AUTOFIX_MAX_LINES = 30;
export function patchStats(patch = '') {
    const files = [];
    let lines = 0;
    for (const raw of String(patch).split('\n')) {
        const file = (raw.match(/^diff --git a\/.+ b\/(.+)$/) || raw.match(/^\+\+\+ b\/(.+)$/) || [])[1];
        if (file && file !== '/dev/null' && !files.includes(file)) files.push(file);
        if (/^[+-]/.test(raw) && !/^[+-]{3} /.test(raw)) lines++;
    }
    return { files, lines };
}
export function extractPatch(text = '') {
    const blocks = [...String(text).matchAll(/```(?:diff)?\s*\n([\s\S]*?)\n```/g)].map((m) => m[1]);
    return blocks.reverse().find((b) => /^diff --git /m.test(b) || /^\+\+\+ /m.test(b)) || '';
}
export function canAutoFix({ fork = false, isDefaultBranch = false, findings = [], prPaths = [], patch = null, attemptsThisHead = 0, attemptsToday = 0, maxLines = AUTOFIX_MAX_LINES, perHead = 1, perPrPerDay = 2 } = {}) {
    const no = (reason) => ({ ok: false, reason });
    if (fork) return no('fork');
    if (isDefaultBranch) return no('default branch');
    if (attemptsThisHead >= perHead) return no('already tried this head');
    if (attemptsToday >= perPrPerDay) return no(`daily auto-fix cap (${perPrPerDay})`);
    const blocking = (findings || []).filter((f) => f.severity === 'blocker' || f.severity === 'major');
    if (!blocking.length) return no('no blocking findings');
    const named = [...new Set(blocking.map((f) => f.file).filter(Boolean))];
    if (!named.length) return no('findings name no file');
    const allowed = new Set(prPaths || []);
    if (named.some((f) => !allowed.has(f))) return no('finding is outside the PR diff');
    if (patch != null) {
        const { files, lines } = patchStats(patch);
        if (!files.length || !lines) return no('empty patch');
        if (files.some((f) => !allowed.has(f))) return no('patch touches a file outside the PR');
        if (lines > maxLines) return no(`patch is ${lines} lines (max ${maxLines})`);
    }
    return { ok: true, reason: 'eligible' };
}
export function autofixAttempts(events = [], prUrl, sha, now = Date.now()) {
    const day = events.filter((e) => e && e.event === 'bugbot-autofix-attempt' && !e.dryRun && e.pr === prUrl && now - ts(e.at) < 24 * 3600_000);
    return { today: day.length, thisHead: day.filter((e) => e.sha === sha).length };
}
export function findingsFromThreads(threads = []) {
    return (threads || []).flatMap((t) => {
        const body = String(t.comments?.[0]?.body || '');
        if (t.isResolved || !body.includes(THREAD_MARK)) return [];
        const m = body.match(/\*\*(blocker|major)\*\* · ([^\n]+)/);
        if (!m) return [];
        return [{ severity: m[1], title: m[2].trim(), detail: body, file: t.path, line: t.line, quote: '' }];
    });
}
export function alreadyHandedBack(comments = [], sha) {
    const needle = `${HANDOFF_MARK} sha=${sha}`;
    return (comments || []).some((c) => String(c.body || '').includes(needle));
}
export function buildHandoffComment({ sha, findings = [], autoFixReason = '', isImp = false } = {}) {
    const rows = (findings || []).filter((f) => f.severity === 'blocker' || f.severity === 'major').map((f) => ({
        severity: f.severity, file: f.file || '', line: f.line || null, title: f.title || '',
        quote: f.quote || '', detail: String(f.detail || '').slice(0, 1000), fix: String(f.fix || f.detail || '').slice(0, 1000),
    }));
    const who = isImp ? 'The imp fix round should take these next.' : 'A human needs to take these next.';
    const why = autoFixReason ? ` Auto-fix was not applied (${autoFixReason}).` : '';
    return `${HANDOFF_MARK} sha=${sha} -->\n### Bugbot hand-back\n\n${who}${why}\n\n\`\`\`json\n${JSON.stringify({ sha, findings: rows }, null, 2)}\n\`\`\``;
}
export function parseHandoffComment(body = '') {
    if (!String(body).includes(HANDOFF_MARK)) return null;
    const block = String(body).match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
    if (!block) return null;
    try {
        const raw = parseJsonLenient(block[1]);
        return { sha: raw.sha || '', findings: Array.isArray(raw.findings) ? raw.findings : [] };
    } catch {
        return null;
    }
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
        errorsLastHour: events.filter((e) => e && e.event === 'bugbot-error' && now - ts(e.at) < 3600_000).length,
        blocked,
        lastAt: last || null,
        lastSweepAt: lastSweep || null,
        lastReview: reviews.length ? { pr: prName(reviews[reviews.length - 1].pr), verdict: reviews[reviews.length - 1].verdict } : null,
    };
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

/**
 * A PR's own changes, as compare-API files: per file, only the added and removed
 * lines (no context, no hunk headers), so the same change measured against an
 * older and a newer base compares equal. Returns null (fail closed) when the
 * file list may be truncated or a changed file has no patch to compare.
 */
export function ownChanges(files = [], { maxFiles = 300 } = {}) {
    if (!Array.isArray(files) || files.length >= maxFiles) return null;
    const out = new Map();
    for (const f of files) {
        if (typeof f.patch !== 'string') {
            // No patch: a binary or oversized change whose content we cannot compare. Only a
            // deletion is safe to compare by status alone; anything else forces a full review.
            if (f.status !== 'removed') return null;
            out.set(f.filename, 'removed');
            continue;
        }
        // A per-file compare patch has no file headers, so every +/- line is content
        // (a source line "++i;" appears as "+++i;" and must be kept).
        const lines = f.patch.split('\n').filter((l) => l.startsWith('+') || l.startsWith('-'));
        out.set(f.filename, `${f.status}${f.previous_filename ? `<${f.previous_filename}` : ''}\n${lines.join('\n')}`);
    }
    return out;
}

/** True only when both change sets are known and identical file by file. */
export function sameOwnChanges(a, b) {
    if (!a || !b || a.size !== b.size) return false;
    for (const [file, change] of a) if (b.get(file) !== change) return false;
    return true;
}

/**
 * Numbered lines around `line` (1-based) for the thread judge, so it can check
 * evidence that sits outside the diff. With no line, the start of the file.
 */
export function excerptLines(text = '', line = null, radius = 60) {
    const all = String(text).split('\n');
    const center = Number.isInteger(line) && line > 0 ? line : 1;
    const from = Math.max(1, center - radius);
    const to = Math.min(all.length, center + radius);
    const width = String(to).length;
    return all.slice(from - 1, to).map((l, i) => `${String(from + i).padStart(width)}  ${l}`).join('\n');
}

/**
 * `path:line` locations cited in reply text (e.g. "app/lib/db.js:140"), deduped,
 * at most `max`. URLs are ignored; only repo-relative paths with an extension.
 * After those, paths named without a line (line: null, read from the top): backticked
 * ones, then any `known` path (e.g. the files changed since the finding) the text names.
 */
export function citedLocations(text = '', max = 3, { known = [] } = {}) {
    const out = [];
    const seen = new Set();
    const cleaned = String(text).replace(/https?:\/\/\S+/g, ' ');
    for (const m of cleaned.matchAll(/(?<![\w/.-])((?:\.\/)?(?:[\w@-]+\/)*[\w@.-]+\.[A-Za-z0-9]{1,8}):(\d{1,6})\b/g)) {
        const path = m[1].replace(/^\.\//, '');
        if (path.startsWith('/') || path.includes('..')) continue;
        const key = `${path}:${m[2]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ path, line: Number(m[2]) });
        if (out.length >= max) break;
    }
    const bare = [...cleaned.matchAll(/`((?:\.\/)?(?:[\w@-]+\/)*[\w@.-]+\.[A-Za-z0-9]{1,8})`/g)].map((m) => m[1].replace(/^\.\//, ''));
    const named = (p) => {
        for (let i = cleaned.indexOf(p); i >= 0; i = cleaned.indexOf(p, i + 1))
            // A sentence's full stop may follow; `.bak` or `/more` may not.
            if (!/[\w/.-]/.test(cleaned[i - 1] || '') && !/^(?:[\w/-]|\.\w)/.test(cleaned.slice(i + p.length, i + p.length + 2))) return true;
        return false;
    };
    bare.push(...known.filter((p) => p && named(p)));
    for (const path of bare) {
        if (out.length >= max) break;
        if (path.startsWith('/') || path.includes('..') || out.some((l) => l.path === path)) continue;
        out.push({ path, line: null });
    }
    return out;
}

/** Paths in a unified diff (`diff --git a/x b/x` headers), in order. */
export function diffPaths(diff = '') {
    return [...String(diff).matchAll(/^diff --git a\/.+? b\/(.+)$/gm)].map((m) => m[1]);
}

/**
 * Text of a contents-API JSON response (base64), untrimmed so line numbers stay
 * exact; null for anything that is not a readable text file.
 */
export function decodeContents(json = '') {
    let d;
    try {
        d = typeof json === 'string' ? JSON.parse(json) : json;
    } catch {
        return null;
    }
    if (!d || d.type !== 'file' || d.encoding !== 'base64' || typeof d.content !== 'string') return null;
    const text = Buffer.from(d.content, 'base64').toString('utf8');
    return text.includes('\u0000') ? null : text;
}

// ── settled findings ──────────────────────────────────────────────────────
// A finding bugbot raised, someone pushed back on with evidence, and bugbot
// accepted, is settled for the PR. A later review of a new head must not raise
// it again (vhs#208 got the same false blocker twice). Threads accepted as
// "Fixed in …" are not settled: a regression there must still be caught.
const FIX_REPLY = /^\s*(<!--[^>]*-->\s*)*\**\s*fixed\b/i;
// "Not in this PR" (and an unlabelled skip): the finding was accepted as deferred, not shown to be wrong.
const DEFER_REPLY = /^\s*(<!--[^>]*-->\s*)*\**\s*(not in this pr|skipped)\b/i;
const titleWords = (s = '') => new Set(String(s).toLowerCase().replace(/[`'"*_]/g, '').split(/[^a-z0-9.:-]+/).filter((w) => w.length > 2));

/** Findings bugbot accepted a pushback on: [{ path, title, reply }]. Pure. */
export function settledFindings(threads = []) {
    const out = [];
    for (const t of threads) {
        const cs = t.comments || [];
        const first = String(cs[0]?.body || '');
        if (!first.includes(THREAD_MARK)) continue;
        const at = cs.findIndex((c, i) => i > 0 && String(c.body || '').includes(ACCEPTED_MARK));
        if (at < 0) continue;
        const answer = [...cs.slice(1, at)].reverse().find((c) => !String(c.body || '').includes(THREAD_MARK));
        if (!answer || FIX_REPLY.test(String(answer.body || ''))) continue;
        const m = first.match(/\*\*(?:blocker|major|minor|nit)\*\*\s*·\s*(.+)/);
        if (!m) continue;
        out.push({ path: t.path || '', title: m[1].trim(), reply: String(answer.body || '').split('\n').filter((l) => !l.trim().startsWith('<!--')).join('\n').replace(/[<>]/g, '').trim().slice(0, 500) });
    }
    return out;
}

/** Same file and most title words shared (Jaccard ≥ 0.5). */
export function matchesSettled(f, settled = []) {
    const a = titleWords(f.title);
    return settled.find((s) => {
        if (!s.path || s.path !== f.file) return false;
        const b = titleWords(s.title);
        const inter = [...a].filter((w) => b.has(w)).length;
        const union = new Set([...a, ...b]).size;
        return union > 0 && inter / union >= 0.5;
    }) || null;
}

/** The review without settled findings, counts and verdict recomputed. Pure. */
export function withoutSettled(rv, settled = []) {
    if (!settled.length || !rv?.findings) return { rv, dropped: [] };
    const dropped = [];
    const findings = rv.findings.filter((f) => (matchesSettled(f, settled) ? (dropped.push(f), false) : true));
    if (!dropped.length) return { rv, dropped };
    return { rv: recount(rv, findings), dropped };
}

function recount(rv, findings) {
    const sev = ['blocker', 'major', 'minor', 'nit'];
    const counts = Object.fromEntries(sev.map((s) => [s, findings.filter((f) => f.severity === s).length]));
    const verdict = counts.blocker || counts.major ? 'request_changes' : findings.some((f) => f.severity !== 'nit') ? 'comment' : 'approve';
    return { ...rv, findings, counts, verdict };
}

// ── evidence rule ─────────────────────────────────────────────────────────
// A blocker or major blocks the merge, so it must quote a line that is really
// in the diff. "X is not a valid key / does not exist" claims come from the
// model's possibly stale knowledge (vhs#208: a documented key called invalid
// twice) and never block on their own.
const EXISTENCE_CLAIM = /\b(invalid|not (a )?valid|unsupported|not supported|does not exist|doesn't exist|unknown (key|option|flag|property|field)|no such (key|option|flag|api|method)|not a recognized)\b/i;
const squash = (s = '') => String(s).replace(/\s+/g, ' ').trim();

/** Added and context lines of a unified diff, whitespace-squashed. Pure. */
export function diffLineSet(diff = '') {
    const out = new Set();
    for (const l of String(diff).split('\n')) {
        if (l.startsWith('+++') || l.startsWith('---')) continue;
        if (l.startsWith('+') || l.startsWith(' ')) {
            const t = squash(l.slice(1));
            if (t) out.add(t);
        }
    }
    return out;
}

/** Downgrade unproven blockers/majors to minor and recompute the verdict. Pure. */
export function requireEvidence(rv, diff = '') {
    if (!rv?.findings) return { rv, downgraded: [] };
    const lines = diffLineSet(diff);
    const downgraded = [];
    const findings = rv.findings.map((f) => {
        if (f.severity !== 'blocker' && f.severity !== 'major') return f;
        const q = squash(f.quote).replace(/^[+ ]/, '').trim();
        const quoted = q.length >= 6 && [...lines].some((l) => l.includes(q));
        const why = !quoted ? 'no quoted diff line' : EXISTENCE_CLAIM.test(`${f.title} ${f.detail}`) ? 'existence claim without a reproduction' : null;
        if (!why) return f;
        downgraded.push({ ...f, why });
        return { ...f, severity: 'minor', detail: `${f.detail}\n\n_Downgraded from ${f.severity}: ${why}._` };
    });
    return { rv: downgraded.length ? recount(rv, findings) : rv, downgraded };
}

// ── forced re-review of a comment verdict ─────────────────────────────────
// `risk:medium` needs `approve`, so a `comment` caused only by findings bugbot
// itself later accepted as wrong could not be cleared without a new commit.
// `review --force` may then review that head once more; settled findings are
// dropped from the new review as usual. Everything here fails closed.

/** The line buildBugbotReview writes with its thread count. Only a direct review of a head has it. */
const INLINE_COUNT = /^CodeRabbit could not review this head \(.*\), so this adversarial review stands in for it\. (\d+) finding\(s\) are inline threads\.\r?$/gm;

/**
 * May `--force` review a head that already has this verdict? Only a full-scope
 * `comment` whose every finding is an inline thread on which bugbot accepted a
 * pushback, with no bugbot thread open and no earlier re-review of the head.
 * Nits never make a verdict `comment`, so the ones in the summary do not count.
 * @returns {{ok:boolean, reason:string}}
 */
export function canRerollVerdict({ bugbot, headSha, reviews = [], threads = [], trustedAuthors = [], historyComplete = false } = {}) {
    const no = (reason) => ({ ok: false, reason });
    if (!headSha || !bugbot || bugbot.sha !== headSha) return no('no bugbot verdict on the head');
    if (bugbot.verdict !== 'comment') return no(`the head verdict is ${bugbot.verdict}; only a comment verdict can be re-reviewed`);
    if (bugbot.scope !== 'full') return no('the head verdict covers only part of the diff');
    if (!historyComplete) return no('review or thread history is incomplete; cannot rule out an earlier re-review or an open thread');
    const trusted = new Set(trustedAuthors.map((a) => String(a).toLowerCase()));
    const isTrusted = (author) => trusted.has(String(author || '').toLowerCase());
    if (reviews.some((r) => isTrusted(r.author) && String(r.body || '').includes(REROLL_MARK(headSha)))) return no('this head already had its one re-review');
    const review = reviews.find((r) => r.url && r.url === bugbot.url && r.commit === headSha && isTrusted(r.author));
    if (!review?.id) return no('the review that gave the verdict was not found');
    const body = String(review.body || '');
    if (body.includes(OUTSIDE_HEADING) || body.includes(REFUSED_ANCHORS_HEADING)) return no('the verdict lists findings only in its summary, so they were never answered on a thread');
    const counts = [...body.matchAll(INLINE_COUNT)];
    if (counts.length !== 1) return no('the verdict is not a direct review of this head (a cleared or carried-over verdict lists no findings of its own)');
    const isBugbot = (t) => String(t.comments?.[0]?.body || '').includes(THREAD_MARK);
    const open = threads.filter((t) => !t.isResolved && isBugbot(t)).length;
    if (open) return no(`${open} bugbot thread(s) still open`);
    const own = threads.filter((t) => isBugbot(t) && t.comments[0].reviewId === review.id && isTrusted(t.comments[0].author));
    const expected = Number(counts[0][1]);
    if (!expected) return no('the verdict has no finding that could have been refuted');
    if (own.length !== expected) return no(`found ${own.length} of the verdict's ${expected} finding thread(s)`);
    for (const t of own) {
        const accepted = t.comments.findIndex((c, i) => i > 0 && String(c.body || '').includes(ACCEPTED_MARK));
        if (accepted < 0 || !isTrusted(t.comments[accepted].author)) return no(`bugbot did not accept the answer on ${t.path}`);
        const answer = [...t.comments.slice(1, accepted)].reverse().find((c) => !String(c.body || '').includes(THREAD_MARK));
        if (!settledFindings([t]).length || DEFER_REPLY.test(String(answer?.body || ''))) return no(`the finding on ${t.path} was not accepted as a pushback (fixed, deferred or unreadable)`);
    }
    return { ok: true, reason: `all ${expected} finding(s) of the comment verdict were accepted as pushbacks` };
}

/** Written on the decision record, so a later sweep knows which head the kit's own `risk-ack` covers. */
export const UNJAM_MARK = (sha) => `<!-- bugbot-unjam sha=${sha} -->`;
const UNJAM_ANY = /<!-- bugbot-unjam sha=([0-9a-f]{7,40}) -->/g;

export const UNJAM_HOLD_LABELS = ['hold', 'do-not-merge', 'bugbot:skip'];
/** High-risk reasons the kit never acknowledges by itself: a change here could widen what the kit may do. */
export const UNJAM_HOLD_REASONS = ['CI workflow or action', 'CODEOWNERS', 'environment file'];
const RISK_GUARD_CHECK = /risk[- ]guard/i;

/** Heads the kit has acknowledged on this PR, oldest first, from records its own account wrote. */
export function unjamHeads(comments = [], trustedAuthors = []) {
    const trusted = new Set(trustedAuthors.map((a) => String(a).toLowerCase()));
    return comments
        .filter((c) => trusted.has(String(c.author || '').toLowerCase()))
        .flatMap((c) => [...String(c.body || '').matchAll(UNJAM_ANY)].map((m) => m[1]));
}

/** The checks that must pass before the kit acknowledges: all but the guard that is waiting for the ack. */
export const checksBesidesRiskGuard = (checks = []) => checks.filter((c) => !RISK_GUARD_CHECK.test(c.name || ''));

/**
 * The way out when only CodeRabbit stands between a PR and its merge.
 *   drop-ack  the kit's `risk-ack` was given to an older commit
 *   ack       high risk, everything else done: record the decision, then add `risk-ack`
 *   merge     every check green: dismiss CodeRabbit's stale block and merge this exact head
 *   none      with the reason
 * It never acts while CodeRabbit is working, on a failing or partial bugbot verdict, with a thread
 * open, over a person's change request, or on someone else's PR.
 */
export function planUnjam({
    enabled = true, headSha, crStatus, bugbot, openThreads = 0, checksGreen = false, otherChecksGreen = false,
    risk = 'high', holdReason = null, labels = [], ackedHeads = [], ownerAcked = false,
    trustedAuthor = false, crossRepository = true, humanBlocks = false, historyComplete = false, conflicting = false, ackAddedAfterHead = false,
    baseRef = '', defaultBranch = '', env = process.env,
} = {}) {
    const no = (reason) => ({ action: 'none', reason });
    const names = labels.map((l) => (typeof l === 'string' ? l : l?.name));
    if (!enabled) return no('unjam disabled');
    const last = ackedHeads.at(-1);
    // A label added after this head arrived was meant for it (a person acking by hand): keep it.
    if (last && last !== headSha && names.includes('risk-ack') && !ackAddedAfterHead) return { action: 'drop-ack', reason: `risk-ack was given to ${last.slice(0, 7)}` };
    if (!crStatus?.stalled) return no(`CodeRabbit is ${crStatus?.state || 'unknown'} on the head`);
    if (crossRepository || !trustedAuthor) return no('not a same-repository PR by the owner');
    const held = UNJAM_HOLD_LABELS.find((l) => names.includes(l));
    if (held) return no(`held by the ${held} label`);
    if (humanBlocks) return no('a person requested changes');
    if (!historyComplete) return no('review history is incomplete');
    if (!bugbot || bugbot.sha !== headSha) return no('no bugbot verdict on the head');
    if (!bugbotPassed(bugbot)) return no(bugbot.scope === 'partial' ? 'bugbot only reviewed part of the diff' : 'bugbot requests changes on the head');
    if (openThreads > 0) return no(`${openThreads} review thread(s) still open`);
    if (conflicting) return no('merge conflict');
    if (stackedOnBranch({ baseRef, defaultBranch, env })) return no(`stacked on ${baseRef}: unjam merges only into ${defaultBranch}`);
    if (risk === 'high' && !ownerAcked) {
        if (holdReason) return no(`high risk (${holdReason}) is left for the owner`);
        if (!otherChecksGreen) return no('checks other than the risk guard are not green');
        return { action: 'ack', reason: 'only risk-ack is missing' };
    }
    if (!checksGreen) return no('checks are not green');
    return { action: 'merge', reason: `CodeRabbit ${crStatus.state}; bugbot passed the head, no open thread, checks green` };
}

/** The decision record posted before the kit acknowledges. */
export function unjamRecord({ headSha, risk, crStatus, bugbot }) {
    return [
        UNJAM_MARK(headSha),
        '### risk-ack decision record (bugbot unjam)',
        '',
        '**Who:** the imps kit sweep, using the owner account. No person reviewed this commit.',
        '**Authority:** the owner, 2026-11-29: "merge pr\'s when ci is green and comments are fixed if we are blocked by coderabbit reviews do urown assessment and push past coderabbits review as needed".',
        `**Commit:** \`${headSha}\` (risk:${risk}).`,
        `**Why:** CodeRabbit is ${crStatus.state} on this commit. bugbot's full review of it (${bugbot.url || 'no link'}) ended \`${bugbot.verdict}\`, no thread is open, and every check besides the risk guard is green.`,
        '**Limits:** one automated model review stands in for CodeRabbit. Nothing was checked in production.',
        '**Undo:** before the merge, remove `risk-ack` and add `hold`; after it, revert the squash commit. Turn this path off with `IMPS_UNJAM=0`.',
    ].join('\n');
}
