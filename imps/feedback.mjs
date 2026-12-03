// PR feedback and fix rounds: which threads, comments and checks to act on, and what the fix imp decided.
// Pure.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.

// ── fix rounds ────────────────────────────────────────────────────────────
// Everything a runner posts carries an `<!-- imp-` marker, so it never
// mistakes its own replies for feedback.
export const IMP_MARK = /<!-- imp-[a-z-]+ -->/;
const botLogin = (login = '') => /\[bot\]$|^app\/|^(coderabbitai|netlify|dependabot|github-actions|copilot-pull-request-reviewer)$/i.test(login);
const norm = (login = '') => login.replace(/\[bot\]$/, '').toLowerCase();
// Feedback is acted on only from the same trusted logins as briefs (plus the review bots on threads).
const reviewBot = (login = '') => /^(coderabbitai|copilot-pull-request-reviewer)$/.test(norm(login));

// Turn a PR's raw state into the items a fix round should act on. Pure.
//   threads: [{ id, isResolved, isOutdated, path, line, comments: [{ databaseId, author, body }] }]
//   comments: PR conversation comments [{ id, author, body, createdAt }]
//   checks: [{ name, state }]   impReview: the run's ledger review (or null)
// Noise (bot summaries, skip/rate-limit notices, deploy previews, confirmations,
// our own replies) never becomes an item: no model is woken for it.
// The reusable guard's own job, as a caller reports it ("guard / Risk guard"). Not any check that mentions it.
const RISK_GUARD_CHECK = /^([^/]+ \/ )?Risk guard$/;

export function feedbackItems({ threads = [], comments = [], checks = [], impReview = null, since = null, allowedAuthors = ['nitsuah'] }) {
    const items = [];
    const trusted = new Set(allowedAuthors.map((name) => String(name).trim().toLowerCase()).filter(Boolean));
    const trustedThread = (login) => trusted.has(norm(login)) || reviewBot(login);
    for (const t of threads) {
        if (t.isResolved || t.isOutdated || !t.comments?.length) continue;
        const last = t.comments[t.comments.length - 1];
        if (IMP_MARK.test(last.body || '')) continue; // we answered it last; waiting on them
        const voices = t.comments.filter((c) => trustedThread(c.author));
        if (!voices.length) continue;
        const first = voices[0];
        items.push({
            kind: 'thread', id: t.id, commentId: first.databaseId, author: norm(first.author), path: t.path, line: t.line,
            text: voices.map((c) => {
                let cleaned = c.body || '';
                let prev;
                do { prev = cleaned; cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, ''); } while (cleaned !== prev);
                return `${norm(c.author)}: ${cleaned.trim()}`;
            }).join('\n\n').slice(0, 4000),
        });
    }
    for (const c of comments) {
        if (botLogin(c.author) || IMP_MARK.test(c.body || '') || !trusted.has(norm(c.author))) continue;
        if (since && c.createdAt <= since) continue;
        if (!(c.body || '').trim() || /^@coderabbitai\b/i.test(c.body.trim())) continue;
        if ((c.body || '').includes('<!-- bugbot-handoff')) {
            let findings = [];
            const block = (c.body || '').match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
            try { findings = JSON.parse(block?.[1] || '{"findings":[]}').findings || []; } catch { /* raw comment below */ }
            if (findings.length) {
                for (const [i, f] of findings.entries())
                    items.push({ kind: 'comment', id: `c${c.id}:${i}`, author: norm(c.author), path: f.file, line: f.line, text: `${f.severity}: ${f.title}\n${f.detail || ''}\n${f.fix || ''}`.trim().slice(0, 4000) });
                continue;
            }
        }
        items.push({ kind: 'comment', id: `c${c.id}`, author: norm(c.author), text: c.body.slice(0, 4000) });
    }
    if (impReview && !impReview.error && impReview.verdict === 'request_changes' && !impReview.handled)
        for (const [i, f] of (impReview.findings || []).entries())
            if (f.severity === 'blocker' || f.severity === 'major')
                items.push({ kind: 'review', id: `r${i}`, author: 'imp-reviewer', path: f.file, line: f.line, text: `${f.severity}: ${f.title}\n${f.detail}` });
    for (const c of checks)
        // The risk guard stays red and still blocks the merge. Only the fix round skips it: it asks for a
        // CHANGELOG line or an owner's label, neither of which an imp may add.
        // Netlify's deploy checks ("Pages changed - x", "Header rules - x", "Redirect rules - x") aren't code feedback.
        if (/^(FAILURE|ERROR|TIMED_OUT|CANCELLED|ACTION_REQUIRED|fail)$/i.test(c.state || '') && !/netlify|coderabbit|^(Pages changed|Header rules|Redirect rules) - /i.test(c.name) && !RISK_GUARD_CHECK.test(c.name))
            items.push({ kind: 'ci', id: `ci:${c.name}`, author: 'ci', text: `Check "${c.name}" is failing.${c.log ? `\n\n${c.log}` : ''}` });
    return items;
}

// CodeRabbit keeps its old CHANGES_REQUESTED after the fixes land (and often
// can't re-review because of the free-tier limit). When CI is green and every
// thread is resolved, one `@coderabbitai approve` clears it.
// Each reviewer's latest *decisive* review, the way GitHub computes
// reviewDecision: COMMENTED reviews don't replace an earlier CHANGES_REQUESTED.
export function latestDecisiveReviews(reviews = []) {
    const out = {};
    for (const rv of reviews)
        if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(rv.state)) out[rv.author?.login || rv.author] = rv.state;
    return out;
}

export function shouldAskCodeRabbitApprove({ reviewDecision, latestBy = {}, threads = [], checks = [], askedAt = null }) {
    if (askedAt || reviewDecision !== 'CHANGES_REQUESTED') return false;
    const blockers = Object.entries(latestBy).filter(([, s]) => s === 'CHANGES_REQUESTED').map(([who]) => norm(who));
    if (!blockers.length || blockers.some((who) => who !== 'coderabbitai')) return false;
    if (threads.some((t) => !t.isResolved && !t.isOutdated)) return false;
    return checks.every((c) => /^(SUCCESS|NEUTRAL|SKIPPED|pass|skipping)$/i.test(c.state || '') || /coderabbit/i.test(c.name));
}

export function shouldResolveFixDecision(decision) {
    return ['fix', 'skip'].includes(decision?.action);
}

/** Preserve the previous feedback cutoff when a fix round fails and is rolled back. */
export function feedbackCutoff({ previousSince = null, failed = false, completedAt = null } = {}) {
    return failed ? previousSince : completedAt;
}

/** Measure actual fix-round progress separately for review threads and CI feedback. */
export function fixRoundProgress(items = [], decisions = []) {
    const byId = new Map(decisions.map((decision) => [decision.id, decision]));
    const threads = items.filter((item) => item.kind === 'thread');
    const addressedThreads = threads.filter((item) => {
        const decision = byId.get(item.id);
        return decision?.action === 'fix' || (['skip', 'pushback'].includes(decision?.action) && decision.reply?.trim().length > 0);
    });
    const unanswered = items.filter((item) => !byId.get(item.id)?.answered);
    return { hasThreads: threads.length > 0, addressedThreads: addressedThreads.length, unanswered: unanswered.map((item) => item.id) };
}

// The fix imp ends with a json block: { "decisions": [{ id, action, reply }] }.
// Missing, malformed, duplicate and unknown ids stay unanswered (null), never a
// synthesised skip, so incomplete threads do not close silently.
export function parseFixDecisions(text = '', items = []) {
    const blocks = [...String(text).matchAll(/```json\s*\n([\s\S]*?)\n```/g)];
    let raw = [];
    try {
        raw = blocks.length ? JSON.parse(blocks[blocks.length - 1][1]).decisions || [] : [];
    } catch {
        raw = [];
    }
    if (!Array.isArray(raw)) raw = [];
    const actions = new Set(['fix', 'pushback', 'skip']);
    const byId = new Map();
    const dupIds = new Set();
    for (const d of raw) {
        if (!d || typeof d.id === 'undefined' || typeof d.id !== 'string') continue;
        const id = d.id;
        if (byId.has(id) && !dupIds.has(id)) {
            byId.set(id, null);
            dupIds.add(id);
        } else if (!dupIds.has(id)) {
            byId.set(id, d);
        }
    }
    return items.map((it) => {
        const d = byId.get(it.id) ?? null;
        const action = actions.has(d?.action) ? d.action : null;
        return { id: it.id, kind: it.kind, action, reply: String(d?.reply || (d ? '' : 'Not addressed in this round.')).slice(0, 1500), answered: action !== null };
    });
}
