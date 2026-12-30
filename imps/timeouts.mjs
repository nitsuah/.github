// A brief that hits the run limit twice goes back for a new brief instead of running again (#1108). The count comes from
// the run records trusted authors posted on the issue (every machine sees those) plus this machine's ledger.
// Pure; callers read GitHub and the ledger.
import { createHash } from 'node:crypto';
import { DEFAULTS } from './defaults.mjs';
import { BRIEF_MARK, briefFromComments, parseBriefAuthors } from './brief-comments.mjs';
import { briefSourceHash } from './queue.mjs';
import { failureDiagnosticSummary, outputSection, redactSecrets, sanitizeDiagnostic } from './diagnostics.mjs';

export const TIMEOUT_MARK = '<!-- imp-timeout-rebrief -->';
export const TIMEOUT_LIMIT = 2;
export const timeoutRebriefOn = (env = process.env) => env.IMPS_TIMEOUT_REBRIEF !== '0';

/** Did this run stop at the wall-clock limit? Takes a ledger row's metrics or a posted imp-run record. */
export function hitLimit(m, limitMin = DEFAULTS.runMinutes) {
    if (!m) return false;
    // No tool use and no edit: the router never answered, which says nothing about the brief.
    if ((m.toolTurns ?? 2) <= 1 && m.firstEditTurn == null) return false;
    if (m.end === 'killed-timeout') return true;
    // The CLI can report the kill its own way (and old kits record that).
    const minutes = m.minutes ?? (m.durationMs || 0) / 60_000;
    return /^(?:no-result|exit-\d+|error_during_execution)$/.test(String(m.end)) && minutes >= limitMin * 0.95;
}

/**
 * The brief's instructions, without what the kit adds around them: felguard's "Start here", a dead PR's pitfalls, the
 * size cap and spacing. Two briefs with one key ask the model for the same thing.
 */
export function briefKey(brief = '') {
    const text = String(brief).replace(/\r\n/g, '\n')
        // Exactly the lines focusBrief (felguard-lib.mjs) and rewriteBrief (felguard-dead-pr.mjs) add, never the body after them.
        .replace(/^## Start here \(felguard\)\n(?:(?:Previous attempt:|1\. Open |2\. Make the edit |3\. (?:If a path named|Commit as soon)).*\n|\n)*/gm, '')
        .replace(/^### Known pitfalls \(from PR #\d+\)\n(?:(?:The last attempt did not land|- ).*(?:\n|$)|\n)*/gm, '')
        .replace(/^maxLines:.*$/m, '')
        .replace(/\s+/g, ' ').trim();
    return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

const recordOf = (body) => {
    const json = [...String(body).matchAll(/<!-- imp-run (\{.*?\}) -->/g)].at(-1)?.[1];
    try { return json ? JSON.parse(json) : null; } catch { return null; }
};
const login = (c) => String(c.author?.login || c.user?.login || '').toLowerCase();

/**
 * The runs of the current brief (or of `briefHash`) that hit the limit. `comments` are GitHub comments with their authors,
 * oldest first; a comment from anyone not in `allowedAuthors` is ignored. A record names its brief by hash; one from an
 * older kit is given the brief in force when it was posted.
 */
export function timeoutRuns({ comments = [], rows = [], repo, issue, allowedAuthors = parseBriefAuthors(), briefHash = null } = {}) {
    const trusted = new Set(allowedAuthors.map((a) => String(a).toLowerCase()));
    const byHash = new Map();
    const posted = [];
    let inForce = null;
    const briefs = []; // { at, key }, oldest first
    for (const c of comments) {
        if (!trusted.has(login(c))) continue;
        const body = String(c.body || '');
        if (body.trimStart().startsWith(BRIEF_MARK)) {
            const brief = briefFromComments([c], { allowedAuthors });
            inForce = briefKey(brief);
            briefs.push({ at: Date.parse(c.createdAt || c.created_at || '') || 0, key: inForce });
            byHash.set(briefSourceHash(brief).slice(0, 16), inForce);
            continue;
        }
        const rec = recordOf(body);
        if (rec && hitLimit(rec)) posted.push({ id: rec.run || body.match(/\(run `?(imp_[\w.-]+)/)?.[1] || `comment-${posted.length}`, hash: rec.brief, inForce });
    }
    const target = (briefHash && byHash.get(String(briefHash).slice(0, 16))) || inForce;
    if (!target) return [];
    const ids = new Set(posted.filter((p) => (p.hash ? byHash.get(p.hash) : p.inForce) === target).map((p) => p.id));
    for (const r of rows) {
        if (r.repo !== repo || Number(r.issue) !== Number(issue) || r.ingested || r.infra || !r.endedAt || r.gate?.pass || !hitLimit(r.metrics)) continue;
        // A row with no hash ran the brief in force when it started, so a repost of the same text does not clear it.
        const same = r.sourceBriefHash ? byHash.get(String(r.sourceBriefHash).slice(0, 16)) === target
            : briefs.findLast((b) => b.at <= Date.parse(r.startedAt))?.key === target;
        if (same) ids.add(r.id);
    }
    return [...ids];
}

/**
 * Test output fit for a public comment, or '' to post none. Anything that looked like a credential withholds the whole
 * output (redaction is a safety net, not a guarantee); paths, addresses and long opaque strings are blanked, and HTML
 * comment openers are broken so test output cannot pass for a kit marker.
 */
export function publicOutput(tail = '') {
    const raw = String(tail);
    if (!raw || raw.includes('[redacted]') || redactSecrets(raw) !== raw
        || /\b(?:basic|bearer)\s+[A-Za-z0-9+/_.=-]{8,}/i.test(raw)
        || /-----BEGIN [A-Z ]*KEY|:\/\/[^\s/:@]+:[^\s/@]+@|\b(?:password|secret|token|cookie|authorization)\b["']?\s*(?:is\s+|[:=]\s*)["']?\S{8}/i.test(raw)) return '';
    return String(sanitizeDiagnostic({ raw }).raw)
        .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
        .replace(/(?=[A-Za-z0-9+/_=-]*\d)[A-Za-z0-9+_=-]{32,}/g, '[long string]')
        .replace(/<!--/g, '‹!--').replace(/imp-/g, 'imp‑');
}

/** The note that sends the issue back. `rows` supply the last red test output this machine has for these runs. */
export function timeoutNote({ runs = [], rows = [], gate = null, env = process.env } = {}) {
    const red = gate?.testTail ? gate : rows.findLast((r) => runs.includes(r.id) && r.gate?.testTail)?.gate;
    // The repo is public: raw output is posted only when this machine opted in (the same switch as other failure comments).
    const shown = env.IMPS_COMMENT_OUTPUT === '1' ? publicOutput(red?.testTail) : '';
    const output = shown ? outputSection('Last red test', 1, shown)
        : red?.testTail ? '\n\nThe last red test output is kept in the runner\'s local ledger, not posted here.' : '';
    return `${TIMEOUT_MARK}\nThis brief hit the ${DEFAULTS.runMinutes}-minute limit ${runs.length} times (${runs.map((id) => `\`${id}\``).join(', ')}), so it will not run again unchanged. `
        + 'Needs a new brief: a smaller slice (say what is left for later), or the exact code to write. Post a new brief comment, then re-add `imp:ready`.'
        + output + (red ? failureDiagnosticSummary(red) : '');
}

/** Has this note been posted since the latest brief? */
export function timeoutNoted(comments = [], allowedAuthors = parseBriefAuthors()) {
    const trusted = new Set(allowedAuthors.map((a) => String(a).toLowerCase()));
    const bodies = comments.filter((c) => trusted.has(login(c))).map((c) => String(c.body || '').trimStart());
    return bodies.findLastIndex((b) => b.startsWith(TIMEOUT_MARK)) > bodies.findLastIndex((b) => b.startsWith(BRIEF_MARK));
}

/**
 * The gate the dispatcher asks before a run: null when the brief may run, else the runs that hit the limit and the note
 * to post ('' when it is already on the issue).
 */
export function timeoutHold({ comments, rows, repo, issue, allowedAuthors, env = process.env }) {
    if (!timeoutRebriefOn(env)) return null;
    const runs = timeoutRuns({ comments, rows, repo, issue, allowedAuthors });
    if (runs.length < TIMEOUT_LIMIT) return null;
    return { runs, note: timeoutNoted(comments, allowedAuthors) ? '' : timeoutNote({ runs, rows, env }) };
}
