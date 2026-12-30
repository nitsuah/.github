// dispatch.mjs's issue claims: the heartbeat, dead-dispatcher bookkeeping and the release of stranded claims.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { claimOver, isPidAlive, withFirstSeenDead, touchDeadPid, CLAIM_HEARTBEAT_TTL_MS, claimBody, latestClaim, staleClaim, parseClaim, claimExpired, commitRecoveryFailureBlocksReclaim, repoSlug } from './lib.mjs';
import { HOME, dry, MACHINE, log, gh, ghJson, githubNow } from './dispatch-ctx.mjs';
import { searchOwners, relabel, comment } from './dispatch-github.mjs';

// How often a running claim refreshes its heartbeat. Well under the 90 min TTL
// so a live run always looks alive, and cheap enough to ignore.
export const CLAIM_BEAT_MS = 10 * 60_000;

// ── claim heartbeat ───────────────────────────────────────────────────────
// A run can take 25 minutes plus gate, PR and review, and while it runs the
// issue looks identical to one whose imp died. Editing the claim comment on a
// timer makes liveness visible from the issue alone (#67), and gives the TTL
// sweep a clock it can trust (#69). Every failure here is logged and dropped:
// a heartbeat must never fail a run.
function startClaimBeat(repo, number, id) {
    const startedAt = new Date().toISOString();
    let commentId = null;
    let pr = null;
    let at = startedAt;
    const beat = () => {
        if (dry) return;
        const body = claimBody({ machine: MACHINE, id, startedAt, heartbeatAt: at, pr });
        try {
            if (commentId) gh(['api', '-X', 'PATCH', `repos/${repoSlug(repo)}/issues/comments/${commentId}`, '-f', `body=${body}`]);
            else {
                const out = gh(['issue', 'comment', String(number), '-R', repoSlug(repo), '-b', body]);
                commentId = (String(out).match(/issuecomment-(\d+)/) || [])[1] || null;
            }
        } catch (e) {
            console.log(`claim heartbeat failed: ${e.message}`);
        }
    };
    beat();
    const timer = setInterval(() => {
        at = new Date().toISOString();
        beat();
    }, CLAIM_BEAT_MS);
    timer.unref?.(); // never keep the process alive for a heartbeat
    return {
        pr(url) { pr = url || pr; at = new Date().toISOString(); beat(); },
        stop() { clearInterval(timer); },
    };
}

// ── release stranded claims ───────────────────────────────────────────────
// A claim has no lease in GitHub itself, so a machine that dies mid-run leaves
// its issue on imp:working and no other machine can release it (runs.jsonl is
// per machine). Reclaim rather than escalate: the work is idempotent and the
// brief is still valid. See lib.mjs staleClaim and WARLOCK.md.
const DEAD_PID_FILE = join(HOME, 'dead-dispatchers.json');
export const readDeadPids = () => { try { return JSON.parse(readFileSync(DEAD_PID_FILE, 'utf8')); } catch { return {}; } };
export const writeDeadPids = (store) => { try { mkdirSync(HOME, { recursive: true }); writeFileSync(DEAD_PID_FILE, JSON.stringify(store)); } catch { /* best-effort */ } };
export const markThisDispatcherDead = () => writeDeadPids(withFirstSeenDead(readDeadPids(), MACHINE, process.pid, Date.now()));
export async function releaseStrandedClaims(ledgerRows) {
    const stranded = [];
    const liveHere = new Set(ledgerRows.filter((r) => !r.endedAt).map((r) => `${r.repo}#${r.issue}`));
    let deadPids = readDeadPids();
    let issues = [];
    try {
        issues = searchOwners('issues', ['--state', 'open', '--label', 'imp:working', '--limit', '100', '--json', 'repository,number,labels']);
    } catch (e) {
        log({ event: 'label-cleanup-error', error: e.message });
    }
    for (const issue of issues) {
        const repo = issue.repo;
        const number = issue.number;
        const key = `${repo}#${number}`;
        let labels = [];
        let comments = [];
        try {
            const live = ghJson(['issue', 'view', String(number), '-R', repoSlug(repo), '--json', 'comments,labels']);
            comments = live.comments || [];
            labels = (live.labels || []).map((l) => l.name);
        } catch (e) {
            log({ event: 'label-cleanup-error', repo, number, error: e.message });
            continue;
        }
        // Search lags by up to a minute: the run may have just finished, or another machine released it.
        if (!labels.includes('imp:working')) continue;
        const row = ledgerRows.filter((r) => `${r.repo}#${r.issue}` === key).at(-1);
        if (commitRecoveryFailureBlocksReclaim(comments)) {
            log({ event: 'commit-recovery-reclaim-held', repo, number });
            continue;
        }
        const claim = parseClaim((latestClaim(comments) || {}).body || '');
        const tracked = touchDeadPid(deadPids, claim, MACHINE, isPidAlive, Date.now());
        if (tracked.changed) { deadPids = tracked.store; writeDeadPids(deadPids); }
        const now = githubNow();
        const deadSince = tracked.deadSince === null ? null : tracked.deadSince + (now - Date.now()); // kept in local time
        const why = staleClaim({ labels, comments, ledgerHasRow: !!row, ledgerRow: row || null, machine: MACHINE, now, deadSince });
        if (!why) continue;
        // A heartbeat that stopped is a dead run even before the claim is old:
        // release it so a long-but-live run is never stolen (#69).
        const expired = !claimOver(claim, MACHINE) && claimExpired(claim, now);
        log({ event: expired ? 'claim-released' : 'reclaim', repo, number, why, machine: claim?.machine });
        if (dry) continue;
        try {
            comment(repo, number, expired
                ? `<!-- imp-reclaim -->\nReleased: ${claim.machine || 'a machine'}'s claim had no heartbeat since ${claim.heartbeatAt || '?'} (TTL ${CLAIM_HEARTBEAT_TTL_MS / 60_000} min). Back to \`imp:ready\`.`
                : `<!-- imp-reclaim -->\nReclaiming: ${why}. Putting this back on \`imp:ready\` so any machine can take it.`);
        } catch (e) {
            log({ event: 'label-cleanup-error', repo, number, error: e.message });
        }
        try {
            relabel(repo, number, 'imp:ready', ['imp:working']);
        } catch (e) {
            log({ event: 'label-cleanup-error', repo, number, error: e.message });
        }
        try { comments = ghJson(['issue', 'view', String(number), '-R', repoSlug(repo), '--json', 'comments']).comments || []; } catch { try { relabel(repo, number, 'imp:working', ['imp:ready']); } catch { /* keep ready */ } continue; }
        if (commitRecoveryFailureBlocksReclaim(comments) || !staleClaim({ labels, comments, ledgerHasRow: !!row, ledgerRow: row || null, machine: MACHINE, now, deadSince })) { try { relabel(repo, number, 'imp:working', ['imp:ready']); } catch (e) { log({ event: 'label-cleanup-error', repo, number, error: e.message }); } continue; }
        stranded.push(key);
    }
    return stranded;
}
