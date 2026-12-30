// bugbot unjam: the way past a stalled CodeRabbit, and the records that go with it.
// Moved out of bugbot-lib.mjs unchanged; bugbot-lib.mjs re-exports everything here. Pure, no I/O.

import { stackedOnBranch } from './stack.mjs';
import { bugbotPassed } from './bugbot-marks.mjs';
import { isSwarmBranch } from './lease.mjs';

/** Written on the decision record, so a later sweep knows which head the kit's own `risk-ack` covers. */
export const UNJAM_MARK = (sha) => `<!-- bugbot-unjam sha=${sha} -->`;
const UNJAM_ANY = /<!-- bugbot-unjam sha=([0-9a-f]{7,40}) -->/g;

export const UNJAM_HOLD_LABELS = ['hold', 'do-not-merge', 'bugbot:skip', 'security-review'];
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
 * A hold-class path (workflow, env file, CODEOWNERS) needs a `riskReview` ({ ok, sha, reason }) for this head.
 * It never acts while CodeRabbit is working, on a failing or partial bugbot verdict, with a thread
 * open, over a person's change request, or on someone else's PR.
 */
export function planUnjam({
    enabled = true, headSha, crStatus, bugbot, openThreads = 0, checksGreen = false, otherChecksGreen = false,
    risk = 'high', holdReason = null, riskReview = null, labels = [], ackedHeads = [], ownerAcked = false,
    trustedAuthor = false, crossRepository = true, humanBlocks = false, historyComplete = false, conflicting = false, ackAddedAfterHead = false,
    baseRef = '', defaultBranch = '', env = process.env, headRef = '',
} = {}) {
    const no = (reason) => ({ action: 'none', reason });
    const names = labels.map((l) => (typeof l === 'string' ? l : l?.name));
    if (!enabled) return no('unjam disabled');
    const last = ackedHeads.at(-1);
    // A label added after this head arrived was meant for it (a person acking by hand): keep it, except on a hold-class PR,
    // where only a record for this exact head counts (the kit labels with the owner's account, so "by hand" cannot be told apart).
    const holdClass = UNJAM_HOLD_REASONS.includes(holdReason) || holdReason === 'unreadable file list';
    if (last && !ackedHeads.includes(headSha) && names.includes('risk-ack') && (holdClass || !ackAddedAfterHead)) return { action: 'drop-ack', reason: `risk-ack was given to ${last.slice(0, 7)}` };
    // CodeRabbit approving the head is enough to reach the ack; only a stall opens the merge path.
    if (!crStatus?.stalled && !(crStatus?.state === 'approved' && risk === 'high' && !ownerAcked)) return no(`CodeRabbit is ${crStatus?.state || 'unknown'} on the head`);
    if (crossRepository || !trustedAuthor) return no('not a same-repository PR by the owner');
    if (isSwarmBranch(headRef)) return no('swarm branch: its lead merges it');
    const held = UNJAM_HOLD_LABELS.find((l) => names.includes(l));
    if (held) return no(`held by the ${held} label`);
    if (humanBlocks) return no('a person requested changes');
    // `imp:needs-human` is automatic on a high-risk PR, which the owner lets unjam finish; anywhere else it means stop.
    const parked = ['needs-human', 'imp:failed', ...(risk === 'high' ? [] : ['imp:needs-human'])].find((l) => names.includes(l));
    if (parked) return no(`held by the ${parked} label`);
    if (!historyComplete) return no('review history is incomplete');
    if (!bugbot || bugbot.sha !== headSha) return no('no bugbot verdict on the head');
    if (!bugbotPassed(bugbot)) return no(bugbot.scope === 'partial' ? 'bugbot only reviewed part of the diff' : 'bugbot requests changes on the head');
    if (openThreads > 0) return no(`${openThreads} review thread(s) still open`);
    if (conflicting) return no('merge conflict');
    if (stackedOnBranch({ baseRef, defaultBranch, env })) return no(`stacked on ${baseRef}: unjam merges only into ${defaultBranch}`);
    if (risk === 'high' && !ownerAcked) {
        if (holdReason === 'unreadable file list') return no(`high risk (${holdReason}): the file list could not be read`);
        if (holdReason && !(riskReview && riskReview.sha === headSha && riskReview.ok)) return no(`high risk (${holdReason}): ${riskReview ? riskReview.reason : 'no risk review on the head'}`);
        if (!otherChecksGreen) return no('checks other than the risk guard are not green');
        return { action: 'ack', reason: 'only risk-ack is missing' };
    }
    if (!checksGreen) return no('checks are not green');
    return { action: 'merge', reason: `CodeRabbit ${crStatus.state}; bugbot passed the head, no open thread, checks green` };
}

/** The decision record posted before the kit acknowledges. */
export function unjamRecord({ headSha, risk, crStatus, bugbot, riskReview = null, scan = null }) {
    const reviewed = riskReview && scan
        ? [`**Risk review:** reviewed ${scan.files.join(', ') || 'no files'}; rule scan: ${scan.findings.length} findings; model verdict: ${riskReview.verdict ?? 'none'}; checklist items: ${riskReview.itemCount ?? 0}.`]
        : [];
    return [
        UNJAM_MARK(headSha),
        '### risk-ack decision record (bugbot unjam)',
        '',
        '**Who:** the imps kit sweep, using the owner account. No person reviewed this commit.',
        '**Authority:** the owner, 2026-12-12: "YOU OR ONE OF OUR BOTS (IDC WHICH) NEEDS TO DO THE RISK ASSESSMENTS".',
        ...reviewed,
        `**Commit:** \`${headSha}\` (risk:${risk}).`,
        `**Why:** CodeRabbit is ${crStatus.state} on this commit. bugbot's full review of it (${bugbot.url || 'no link'}) ended \`${bugbot.verdict}\`, no thread is open, and every check besides the risk guard is green.`,
        '**Limits:** one automated model review stands in for CodeRabbit. Nothing was checked in production.',
        '**Undo:** before the merge, remove `risk-ack` and add `hold`; after it, revert the squash commit. Turn this path off with `IMPS_UNJAM=0`.',
    ].join('\n');
}
