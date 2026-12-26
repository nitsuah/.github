// bugbot: writes tied to one PR head, and who may write its markers. Moved out of bugbot.mjs unchanged.

import { STATUS_CONTEXT, isCodeRabbit, staleWriteReason } from './bugbot-lib.mjs';
import { o, C, log, gh, ghJson } from './bugbot-ctx.mjs';

/**
 * gh for a write tied to one head: re-read the PR first and refuse (bugbot-skip-stale) when it closed, merged or
 * moved on since the snapshot. Returns gh's { code, out, err }; a refused write is { code: 1, err: 'stale: …' }.
 */
export function ghOnHead(pr, sha, args, opts) {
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

/** Who may write bugbot markers: the gh account bugbot posts as, plus any configured extra. */
export let trusted = null;

export function trustedAuthors() {
    if (trusted) return trusted;
    const me = gh(['api', 'user', '--jq', '.login']);
    const list = [...(me.code ? [] : [me.out.trim()]), ...(C.trustedAuthors || [])].filter(Boolean);
    if (!me.code) trusted = list; // cache only a successful lookup, so a transient gh failure is retried
    return list;
}

export const statusDescription = (verdict, partial) => (partial ? 'Diff too large for a complete fallback review'
    : verdict === 'request_changes' ? 'Changes needed (fallback review)' : 'Passed fallback review');

export function writeStatus(pr, state, description, url) {
    const res = gh(['api', `repos/${pr.slug}/statuses/${pr.headSha}`, '-X', 'POST', '-f', `state=${state}`, '-f', `context=${STATUS_CONTEXT}`,
        '-f', `description=${description}`, ...(url ? ['-f', `target_url=${url}`] : [])]);
    if (res.code) log({ event: 'bugbot-error', pr: pr.url, sha: pr.headSha, error: `status write failed: ${res.err.slice(0, 200)}` });
    return !res.code;
}

/**
 * Dismiss only the CodeRabbit reviews the assessment saw: CHANGES_REQUESTED on an older commit. Each one is
 * re-read first, so a review CodeRabbit submits after the snapshot (it came back) is never touched.
 */
export function dismissCodeRabbit(pr, why, { before = null } = {}) {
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
