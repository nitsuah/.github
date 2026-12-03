// Issue comments, markers and labels: which comment is the trusted brief, and which issues are not imp work.
// Pure.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.

// When the latest trusted brief comment was posted (ms), or 0.
export function briefCommentAt(comments = [], options = {}) {
    const c = trustedBriefComment(comments, options);
    return c ? Date.parse(c.createdAt || c.created_at || '') || 0 : 0;
}

export const CAP_MARK = '<!-- imp-cap -->';
export const VISUAL_MARK = '<!-- imp-visual -->';
/**
 * Labels that mark visual or UX work: composing promo spots, capturing or judging screenshots.
 * No test can verify that, so an imp explores until the no-edit watchdog ends it (11 such runs
 * on 2026-11-30, all "no commits" at 21 turns). These issues are never picked, whoever briefs them.
 */
export const VISUAL_LABELS = ['ux-review'];
export const isVisualWork = (labels = []) => labels.some((l) => VISUAL_LABELS.includes(typeof l === 'string' ? l : l?.name));
export const NO_BRIEF_MARK = '<!-- imp-no-brief -->';
export const EPIC_MARK = '<!-- imp-epic -->';

// Tracking-only parents stay open until every child and manual acceptance is complete.
export const isEpicIssueBody = (body) => typeof body === 'string' && body.includes(EPIC_MARK);
// Has the dispatcher already left this one-time note on the issue?
export const hasMark = (comments = [], mark) => comments.some((c) => (c.body || '').includes(mark));

// Labels to strip when an issue closes. imp:pr is kept: it records that an imp
// shipped here, so the dispatcher will not pick the repo up again (#58).
export const STALE_ON_CLOSE = ['imp:ready', 'imp:working', 'imp:failed', 'imp:needs-human'];
const STALE_IMP = new Set(STALE_ON_CLOSE);

export function staleImpLabels(labels = []) {
    if (!Array.isArray(labels)) return [];
    return labels
        .map((l) => (typeof l === 'string' ? l : l?.name))
        .filter((n) => STALE_IMP.has(n));
}

// A brief lives on the issue as a comment that starts with this marker, so
// it's reviewable on GitHub and the dispatcher needs no local state.
export const BRIEF_MARK = '<!-- imp-brief -->';

// Parse the trusted author allowlist once, and fail closed on an explicitly empty value.
export function parseBriefAuthors(value) {
    const names = value == null ? ['nitsuah'] : String(value).split(',').map((name) => name.trim()).filter(Boolean);
    const normalized = [...new Set(names.map((name) => name.toLowerCase()))];
    if (!normalized.length) throw new Error('IMPS_BRIEF_AUTHORS must contain at least one trusted GitHub login');
    return normalized;
}

export function trustedBriefComment(comments = [], { allowedAuthors = ['nitsuah'] } = {}) {
    // A marker is not authorization. Only an explicitly trusted author may supply
    // task instructions; public issue commenters are untrusted.
    const trusted = new Set(allowedAuthors.map((name) => String(name).trim().toLowerCase()).filter(Boolean));
    return [...comments].reverse().find((x) => {
        const login = String(x.author?.login || x.user?.login || '').toLowerCase();
        return trusted.has(login) && (x.body || '').trimStart().startsWith(BRIEF_MARK);
    }) || null;
}

export function missingBriefRequiresUnready(labels = [], brief = null) {
    if (brief) return false;
    return labels.some((label) => (typeof label === 'string' ? label : label?.name) === 'imp:ready');
}

export function briefFromComments(comments = [], options = {}) {
    const c = trustedBriefComment(comments, options);
    if (!c) return null;
    // Prose may sit around the brief: take the fenced block if there is one.
    const body = c.body.trimStart().slice(BRIEF_MARK.length).replace(/\r\n/g, '\n');
    const fenced = body.match(/```(?:markdown|md)?\n([\s\S]*?)\n```/);
    return (fenced ? fenced[1] : body).trim() + '\n';
}
