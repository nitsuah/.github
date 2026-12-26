// bugbot: what happens to a review's findings: parts merged, settled ones dropped, unproven ones downgraded,
// and when a head may be reviewed again.
// Moved out of bugbot-lib.mjs unchanged; bugbot-lib.mjs re-exports everything here. Pure, no I/O.

import { THREAD_MARK, ACCEPTED_MARK, OUTSIDE_HEADING, REFUSED_ANCHORS_HEADING, REROLL_MARK } from './bugbot-marks.mjs';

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
        let at = cs.findIndex((c, i) => i > 0 && String(c.body || '').includes(ACCEPTED_MARK));
        let answer;
        if (at >= 0) answer = [...cs.slice(1, at)].reverse().find((c) => !String(c.body || '').includes(THREAD_MARK));
        else {
            const last = cs[cs.length - 1];
            if (!t.isResolved || cs.length < 2 || String(last?.body || '').includes(THREAD_MARK) || DEFER_REPLY.test(String(last?.body || ''))) continue;
            answer = last;
        }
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

export function recount(rv, findings) {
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

const TEST_FILE = /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[^/]+$/;

/** Removed lines of a unified diff, whitespace-squashed: a test line that is both here and added was only moved. Pure. */
export const removedLineSet = (diff = '') => new Set(String(diff).split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---')).map((l) => squash(l.slice(1))).filter((l) => l.length >= 20));

/** Downgrade unproven blockers/majors to minor, ones about a moved test line to nit, and recompute the verdict. Pure. */
export function requireEvidence(rv, diff = '') {
    if (!rv?.findings) return { rv, downgraded: [] };
    const lines = diffLineSet(diff), removed = removedLineSet(diff);
    const downgraded = [];
    const findings = rv.findings.map((f) => {
        if (f.severity !== 'blocker' && f.severity !== 'major') return f;
        const q = squash(f.quote).replace(/^[+ ]/, '').trim();
        const quoted = q.length >= 6 && [...lines].some((l) => l.includes(q));
        // PRs were held on 2026-12-26 by findings about tests that were moved unchanged (ats-fill#433, darkmoon#713).
        const moved = TEST_FILE.test(f.file || '') && lines.has(q) && removed.has(q);
        const why = moved ? 'the PR only moves this test line' : !quoted ? 'no quoted diff line' : EXISTENCE_CLAIM.test(`${f.title} ${f.detail}`) ? 'existence claim without a reproduction' : null;
        if (!why) return f;
        downgraded.push({ ...f, why });
        return { ...f, severity: moved ? 'nit' : 'minor', detail: `${f.detail}\n\n_Downgraded from ${f.severity}: ${why}._` };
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
