// Two machines can pick the same issue: each checks for a claim, sees none and starts. So a claim is only a bid. Post it,
// wait, read back, and the oldest open claim keeps the issue. GitHub's comment ids give every machine the same order, and
// each one posts before it reads, so two bids cannot miss each other. The loser deletes its comment: left behind, even
// marked ended, it would be the newest claim, and the stale-claim sweep would free the winner's run.
import { claimExpired, parseClaim, fromOutsider } from './claims.mjs';

export const CLAIM_SETTLE_MS = 4000;
const TAKEN = ['imp:working', 'imp:pr', 'imp:failed', 'imp:needs-human'];
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Pure: why claim `cid` does not hold the issue, or null when it does. */
export function claimLost({ labels = [], comments = [], cid, machine, now = Date.now() }) {
    const winner = comments.find((c) => {
        const p = Number(c.id) < Number(cid) && !fromOutsider(c) ? parseClaim(c.body || '') : null;
        return p && !p.legacy && p.machine !== machine && !p.endedAt && !claimExpired(p, now);
    });
    if (winner) return `${parseClaim(winner.body).machine} claimed it first`;
    // Picked minutes ago, and another machine has already finished with it.
    const taken = !labels.includes('imp:ready') && labels.find((l) => TAKEN.includes(l));
    return taken ? `it is ${taken} now` : null;
}

/** Reads the issue back after our claim is posted. Returns why we must leave it (our comment is then gone), or null. A failed read also leaves it. */
export async function settleClaim({ gh, slug, number, cid, machine, now = Date.now, pause = sleep }) {
    if (!cid) return 'the claim comment could not be posted';
    let why;
    try {
        await pause(CLAIM_SETTLE_MS);
        const since = new Date(now() - 3 * 3600_000).toISOString();
        const comments = JSON.parse(gh(['api', `repos/${slug}/issues/${number}/comments?per_page=100&since=${since}`]) || '[]');
        const labels = (JSON.parse(gh(['issue', 'view', String(number), '-R', slug, '--json', 'labels']) || '{}').labels || []).map((l) => l.name);
        why = claimLost({ labels, comments, cid, machine, now: now() });
    } catch (e) { why = `the claim could not be checked: ${String(e.message).slice(0, 120)}`; }
    if (why) { try { gh(['api', '-X', 'DELETE', `repos/${slug}/issues/comments/${cid}`]); } catch { /* it expires in 90 minutes */ } }
    return why;
}

/**
 * The machine that took the issue over while we ran (our claim expired: the machine slept, or GitHub was out of reach), or
 * null. Two reads, because a bid that lost is on the issue for a few seconds. A failed read says null.
 */
export async function takenOver({ gh, slug, number, cid, machine, since, pause = sleep }) {
    if (!cid) return null;
    const later = () => JSON.parse(gh(['api', `repos/${slug}/issues/${number}/comments?per_page=100&since=${since}`]) || '[]')
        .filter((c) => Number(c.id) > Number(cid) && !fromOutsider(c)).map((c) => ({ id: c.id, ...parseClaim(c.body || '') }))
        .find((p) => p.machine && !p.legacy && p.machine !== machine);
    try {
        const first = later();
        if (!first) return null;
        await pause(2 * CLAIM_SETTLE_MS);
        const again = later();
        return again?.id === first.id ? again.machine : null;
    } catch { return null; }
}
