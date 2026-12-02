// Claim leases (who holds an issue, until when) and the cycle lock, moved out of lib.mjs unchanged in small
// pure-move PRs. lib.mjs re-exports everything here, so existing imports keep working. Pure helpers, no I/O.

export const COMMIT_RECOVERY_FAILED = 'commit-recovery-failed';
export const COMMIT_RECOVERY_IN_PROGRESS = 'commit-recovery-in-progress';
export const COMMIT_RECOVERY_FAILED_MARK = '<!-- imp-commit-recovery-failed -->';

// ── claim lease ───────────────────────────────────────────────────────────
// `imp:ready` → `imp:working` is the queue lock across machines, but a label
// has no owner and no expiry: a machine that dies mid-run leaves the issue on
// imp:working for everyone, and no other machine can release it because
// runs.jsonl is per machine (#60). So a claim is written as a comment carrying
// who took it and when, and the dispatcher reclaims stale ones.
export const CLAIM_MARK = '<!-- imp-claim -->';
export const RECLAIM_MARK = '<!-- imp-reclaim -->';

// Generous: an imp run is `--minutes 25`, plus gate, PR, review. A claim older
// than this with no ledger row on this machine is stranded, not slow.
export const CLAIM_TTL_MS = 3 * 3600_000;

export function claimBody(c = {}) {
    const lines = [
        CLAIM_MARK,
        `<!-- ${JSON.stringify(c)} -->`,
        `Imp claim: **${c.machine}**, started ${c.startedAt}, last heartbeat ${c.heartbeatAt}${c.pr ? `, PR ${c.pr}` : ''}${c.endedAt ? `; ended ${c.endedAt}${c.outcome ? ` (${c.outcome})` : ''}` : ''}.`
    ];
    return lines.join('\n');
}

// The hidden JSON line makes a claim machine-readable (who, when, last heartbeat,
// PR) without a second comment. Kept as a marker pair so an imp reviewer does
// not read it as feedback.
export const CLAIM_META_OPEN = '<!-- imp-claim-meta ';
export const CLAIM_META_CLOSE = ' -->';

export function parseClaim(body = '') {
    const s = String(body || '');
    if (!s.startsWith(CLAIM_MARK)) return null;
    const lines = s.split('\n');
    if (lines.length < 2) return null;
    // Check line 1 for JSON format
    const line1 = lines[1].trim();
    // New format: <!-- {"machine":"X",...} -->
    if (line1.startsWith('<!-- ') && line1.endsWith(' -->')) {
        try {
            const parsed = JSON.parse(line1.slice(5, -4));
            return { ...parsed, legacy: false };
        } catch {
            // Corrupted JSON - fall through to prose fallback on next lines
        }
    }
    // Old prose format: Claimed by `OLD-BOX` as `imp_1` at ... (could be on line 1 or 2)
    for (let i = 1; i < lines.length; i++) {
        const m = lines[i].match(/Claimed by\s+`([^`]+)`\s+as\s+`([^`]+)`/);
        if (m) {
            return { machine: m[1], legacy: true };
        }
    }
    return null;
}

export const CLAIM_HEARTBEAT_TTL_MS = 90 * 60_000;
export const COMMIT_RECOVERY_LEASE_MS = 10 * 60_000;

export function claimExpired(claim, now = Date.now(), ttlMs = CLAIM_HEARTBEAT_TTL_MS) {
    return !!claim && now - Date.parse(claim.heartbeatAt) > ttlMs;
}
