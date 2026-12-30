// Claim leases (who holds an issue, until when) and the cycle lock, moved out of lib.mjs unchanged in small
// pure-move PRs. lib.mjs re-exports everything here, so existing imports keep working. Pure helpers, no I/O.
import { DEFAULTS } from './defaults.mjs';
import { parseBriefAuthors } from './brief-comments.mjs';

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

// A marker is not authorization: on a public repo a stranger could post a claim and hold an issue for ever. Trusted: write
// access, or a brief author (IMPS_BRIEF_AUTHORS). A comment that carries no association is one gh did not shape; it counts.
export function fromOutsider(c = {}, env = process.env) {
    const association = c.authorAssociation || c.author_association;
    if (!association || ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(association)) return false;
    return !parseBriefAuthors(env.IMPS_BRIEF_AUTHORS).includes(String(c.author?.login || c.user?.login || '').toLowerCase());
}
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

export const DEAD_CLAIM_GRACE_MS = 15 * 60_000;
export function claimOver(parsed, machine = '', alive = isPidAlive, now = Date.now(), deadSince = null) {
    if (!parsed || parsed.legacy) return null;
    if (parsed.endedAt) return `claim closed at ${parsed.endedAt}${parsed.outcome ? ` (${parsed.outcome})` : ''} but imp:working was left on`;
    if (parsed.machine === machine && Number.isInteger(parsed.pid) && parsed.pid > 0 && !alive(parsed.pid)) {
        const since = Number.isFinite(deadSince) ? deadSince : Date.parse(parsed.heartbeatAt || parsed.startedAt || '');
        if (!Number.isFinite(since) || now - since < DEAD_CLAIM_GRACE_MS) return null;
        return `claimed by ${machine}, dispatcher pid ${parsed.pid} is gone — claim stranded`;
    }
    return null;
}
export const deadPidKey = (machine, pid) => `${machine}:${pid}`;
export function firstSeenDeadAt(store, machine, pid, now) {
    const at = Date.parse(store?.[deadPidKey(machine, pid)] || '');
    return Number.isFinite(at) ? at : now;
}
export function withFirstSeenDead(store, machine, pid, now) {
    const key = deadPidKey(machine, pid);
    return store && Number.isFinite(Date.parse(store[key] || '')) ? store : { ...(store || {}), [key]: new Date(now).toISOString() };
}
export function touchDeadPid(store, claim, machine, alive, now) {
    if (!claim || claim.legacy || claim.machine !== machine || !Number.isInteger(claim.pid) || claim.pid <= 0) return { store, deadSince: null, changed: false };
    const key = deadPidKey(machine, claim.pid);
    if (alive(claim.pid)) {
        if (!store?.[key]) return { store, deadSince: null, changed: false };
        const next = { ...store }; delete next[key];
        return { store: next, deadSince: null, changed: true };
    }
    const next = withFirstSeenDead(store, machine, claim.pid, now);
    return { store: next, deadSince: firstSeenDeadAt(next, machine, claim.pid, now), changed: next !== store };
}
export const COMMIT_RECOVERY_MARK = '<!-- imp-commit-recovery -->';
export function commitRecoveryBody(c = {}) {
    return [COMMIT_RECOVERY_MARK, `<!-- ${JSON.stringify(c)} -->`, `Commit recovery ${c.endedAt ? 'ended' : 'in progress'} on **${c.machine}**.`].join('\n');
}
export function parseCommitRecovery(body = '') {
    const s = String(body || '');
    if (!s.trimStart().startsWith(COMMIT_RECOVERY_MARK)) return null;
    const line = s.split('\n').find((l) => l.trim().startsWith('<!-- {') && l.trim().endsWith(' -->'));
    try { return line ? JSON.parse(line.trim().slice(5, -4)) : null; } catch { return null; }
}
export function liveCommitRecoveryClaim(comments = [], now = Date.now(), lease = COMMIT_RECOVERY_LEASE_MS) {
    const rec = [...comments].reverse().find((c) => !fromOutsider(c) && String(c.body || '').trimStart().startsWith(COMMIT_RECOVERY_MARK));
    const parsed = parseCommitRecovery(rec?.body || '');
    const at = Date.parse(parsed?.claimedAt || '');
    return !!(parsed && !parsed.endedAt && Number.isFinite(at) && now - at < lease);
}
// The newest claim comment on an issue, or null. Comments come from the API
// in creation order.
export function latestClaim(comments = []) {
    return [...comments].reverse().find((c) => !fromOutsider(c) && (c.body || '').trimStart().startsWith(CLAIM_MARK)) || null;
}

// A failed commit-only recovery must not be automatically requeued by the
// stale-claim sweep. A later claim comment represents an explicit new attempt.
export function commitRecoveryFailureBlocksReclaim(comments = []) {
    const failure = [...comments].reverse().find((c) =>
        !fromOutsider(c) && String(c.body || '').trimStart().startsWith(COMMIT_RECOVERY_FAILED_MARK));
    if (!failure) return false;
    const claim = latestClaim(comments);
    if (!claim) return true;
    const parsed = parseClaim(claim.body || '');
    const claimAt = Date.parse(parsed?.heartbeatAt || parsed?.startedAt || claim.createdAt || claim.created_at || '');
    const failureAt = Date.parse(failure.createdAt || failure.created_at || '');
    if (!Number.isFinite(claimAt) || !Number.isFinite(failureAt)) return true;
    return claimAt <= failureAt;
}

// Check if a PID is alive (cross-platform).
export function isPidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM'; // exists, owned by someone else
    }
}

// Is the claim on this issue stale? Staleness needs all three: the issue is on
// imp:working, the newest claim is older than ttl, and this machine has no
// ledger row for it (a row means a run may still be alive here — the hourly
// lock already serialises this machine). Returns a reason string or null.
// ledgerRow can be the full row to check endedAt; if true, treat as row without endedAt.
// If the claim has a PR (claim.pr), do not reclaim — the PR is the delivery artifact.
// Extract claim timestamp from comment body (handles JSON, legacy prose, and malformed JSON)
function claimTimeFromBody(body) {
    const lines = body.split('\n');
    if (lines.length < 2) return null;

    // Try JSON from line 1
    const line1 = lines[1].trim();
    if (line1.startsWith('<!-- ') && line1.endsWith(' -->')) {
        try {
            const parsed = JSON.parse(line1.slice(5, -4));
            return Date.parse(parsed.heartbeatAt || parsed.startedAt || '');
        } catch {
            // Malformed JSON - fall through to prose
        }
    }

    // Try prose from line 2: "Imp claim: **MACHINE**, started TIME, last heartbeat TIME"
    if (lines.length >= 3) {
        const line2 = lines[2];
        const match = line2.match(/last heartbeat\s+([^,]+)/);
        if (match) return Date.parse(match[1].trim());
        const match2 = line2.match(/started\s+([^,]+)/);
        if (match2) return Date.parse(match2[1].trim());
    }

    return null;
}

/**
 * Check if the latest claim on an issue is from another machine and still fresh.
 * - Bare session claim (no JSON or malformed JSON): foreign and live for < CLAIM_HEARTBEAT_TTL_MS (90 min)
 * - Older bare claim: stale (false)
 * - Valid JSON claim from this machine: not foreign (false)
 * - Valid JSON claim from another machine: foreign and live if heartbeat < TTL
 * - No claim: false
 * - Malformed JSON: fail-closed as foreign while fresh
 */
export function foreignLiveClaim(comments, machine, now = Date.now()) {
    const claim = latestClaim(comments);
    if (!claim) return false;

    const body = claim.body || '';
    const lines = body.split('\n');
    if (lines.length < 2) return false;

    const line1 = lines[1].trim();

    // Check if it's a JSON claim
    if (line1.startsWith('<!-- ') && line1.endsWith(' -->')) {
        try {
            const parsed = JSON.parse(line1.slice(5, -4));
            // Valid JSON claim
            if (parsed.machine === machine) {
                return false; // Our own claim
            }
            if (parsed.endedAt) return false; // closed: the run is over
            // Foreign JSON claim - check if fresh
            const heartbeatAt = Date.parse(parsed.heartbeatAt || '');
            if (Number.isFinite(heartbeatAt) && now - heartbeatAt < CLAIM_HEARTBEAT_TTL_MS) {
                return true;
            }
            return false;
        } catch {
            // Malformed JSON - treat as bare claim, fail-closed as foreign while fresh
        }
    }

    // Bare claim (legacy prose or malformed JSON)
    // Get timestamp from body or comment createdAt
    const at = claimTimeFromBody(body) || Date.parse(claim.createdAt || '');
    if (!Number.isFinite(at)) return false;

    // Bare claim is foreign and live if fresh
    return now - at < CLAIM_HEARTBEAT_TTL_MS;
}

export function staleClaim({ labels = [], comments = [], ledgerHasRow = false, ledgerRow = null, machine = '', ttl = CLAIM_HEARTBEAT_TTL_MS, now = Date.now(), alive = isPidAlive, deadSince = null } = {}) {
    if (!labels.includes('imp:working')) return null;
    const rowEnded = ledgerRow && ledgerRow.endedAt;
    const rowPid = Number.isInteger(ledgerRow?.pid) && ledgerRow.pid > 0 ? ledgerRow.pid : null;
    if (ledgerHasRow && !rowEnded && (!rowPid || alive(rowPid))) return null;
    const cr = ledgerRow?.commitRecovery;
    const crFresh = now - Date.parse(cr?.claimedAt || '') < COMMIT_RECOVERY_LEASE_MS;
    if (cr?.inProgress && crFresh && (cr.pid ? alive(Number(cr.pid)) : true)) return null;
    if (liveCommitRecoveryClaim(comments, now)) return null;
    const claim = latestClaim(comments);
    if (!claim) return 'imp:working with no claim comment — pre-lease claim, or the label was set by hand';
    const parsed = parseClaim(claim.body);
    // If the claim has an associated PR, don't reclaim — the work has been delivered.
    if (parsed?.pr) return null;
    if (parsed && !parsed.legacy && !parsed.endedAt && parsed.machine === machine && Number.isInteger(parsed.pid) && parsed.pid > 0 && alive(parsed.pid)) return null;
    const over = claimOver(parsed, machine, alive, now, deadSince);
    if (over) return over;
    if (Number.isFinite(deadSince) && now - deadSince < DEAD_CLAIM_GRACE_MS) return null;
    const at = Date.parse((parsed && (parsed.heartbeatAt || parsed.startedAt)) || claim.createdAt || '');
    if (!Number.isFinite(at)) return `unparseable claim time on ${claim.createdAt || 'comment'}`;
    if (now - at < ttl) return null;
    const who = (parsed && parsed.machine) || 'unknown';
    // If the claim is from this machine but the local run has ended (or never started a row),
    // the claim is stranded and recoverable — the lock only guards a live run.
    if (who === machine && rowEnded) return `claimed by ${machine}, run ended — claim stranded`;
    if (who === machine && !ledgerHasRow) return `claimed by ${machine}, no local row — machine likely crashed before row creation`;
    // If the claim is from this machine and a row exists, check if the local run is still alive.
    // A run is alive if it has no endedAt AND the process is still running (PID exists).
    if (who === machine && ledgerHasRow && !rowEnded) {
        const pid = ledgerRow?.pid;
        if (pid && alive(pid)) return null; // our run is still alive, claim is valid
        return `claimed by ${machine}, run ${pid || 'unknown pid'} not alive — claim stranded`;
    }
    return `claimed by ${who}, no heartbeat for ${Math.round((now - at) / 60_000)}min, and no run here`;
}

// ── the cycle lock ────────────────────────────────────────────────────────
// A hard kill or a reboot skips the exit handler, so the lock file survives and
// every tick skips for three hours. Staleness is therefore decided from what the
// lock says, not only from its age (#68).
export function lockBody({ pid = process.pid, host = '', startedAt = new Date().toISOString() } = {}) {
    return JSON.stringify({ pid, host, startedAt });
}

export function lockIsStale({ text = '', mtimeMs = 0, now = Date.now(), bootTimeMs = 0, host = '', alive = () => false, maxAgeMs = DEFAULTS.lockMaxAgeMs } = {}) {
    let lock = null;
    try {
        lock = JSON.parse(text);
    } catch { /* legacy plain-PID lock, or a truncated write */ }
    if (!lock || typeof lock !== 'object') {
        // Legacy: a bare PID (e.g., '1234'). Only the mtime is trustworthy; no host, no startedAt.
        lock = { pid: Number(text.trim()) || 0 };
    }
    const started = Date.parse(lock.startedAt || '') || mtimeMs;
    // Only this host can answer for its own PID; another machine's lock is judged by age.
    if (lock.host && host && lock.host === host && Number.isFinite(lock.pid) && !alive(lock.pid)) return 'pid-dead';
    if (bootTimeMs && Number.isFinite(started) && started < bootTimeMs) return 'before-boot';
    if (now - started >= maxAgeMs) return 'expired';
    return null;
}

/** Repos a dispatch lock says its cycle is running imps in (`busy`), [] when unknown. */
export function lockBusyRepos(text = '') {
    try {
        const lock = JSON.parse(text);
        return Array.isArray(lock?.busy) ? lock.busy.map(String) : [];
    } catch {
        return [];
    }
}

/**
 * True when the newest overflow cycle in `lines` (dispatch.jsonl) found nothing to run less than `ms` ago. The tick then sweeps
 * PRs instead: an overflow cycle with nothing to do is over in seconds, so it would win every tick and no sweep tick would run.
 */
export function overflowWasEmpty(lines = [], now = Date.now(), ms = 9 * 60_000) {
    for (const l of [...lines].reverse()) {
        if (!l.includes('"event":"cycle"') || !l.includes('"overflow":true')) continue;
        try {
            const e = JSON.parse(l);
            return !e.picked?.length && now - Date.parse(e.at) < ms;
        } catch { /* a line cut off at the start of the tail */ }
    }
    return false;
}

/**
 * True when the newest `cycles` overflow cycles in `lines` (dispatch.jsonl) all picked nothing and the newest ended less than `ms`
 * ago. A longer back-off than overflowWasEmpty's single-cycle one. `cycles` 0 turns it off. Lines that do not parse are skipped.
 */
export function overflowBackedOff(lines = [], now = Date.now(), cycles = 3, ms = 30 * 60_000) {
    if (!(cycles > 0)) return false;
    const overflowCycles = [];
    for (const l of [...lines].reverse()) {
        if (!l.includes('"event":"cycle"') || !l.includes('"overflow":true')) continue;
        try {
            const e = JSON.parse(l);
            overflowCycles.push(e);
        } catch { /* a line cut off at the start of the tail */ }
    }
    if (overflowCycles.length < cycles) return false;
    for (let i = 0; i < cycles; i++) {
        if (overflowCycles[i].picked?.length) return false;
    }
    return now - Date.parse(overflowCycles[0].at) < ms;
}

/** Lanes this cycle may open: main and overflow cycles together stay within `ceiling` imps, and each always gets one. */
export const sharedLanes = (lanes, running, ceiling) => Math.min(lanes, Math.max(1, ceiling - running));

/**
 * Whether a tick that found the main dispatch lock held (and live) may start
 * a pick-only overflow cycle. Yes once the main cycle has held the lock for
 * `overflowAfterMs` and no live overflow cycle is running. A slow run used to
 * block every tick behind it (2026-11-19: 2.5 h of "previous cycle still
 * running"). `overflow` is the overflow lock's { text, mtimeMs } or null.
 */
export function mayOverflow({ mainText = '', mainMtimeMs = 0, overflow = null, now = Date.now(), overflowAfterMs = DEFAULTS.overflowAfterMs, staleCheck = () => null } = {}) {
    if (!(overflowAfterMs > 0)) return false;
    let started = mainMtimeMs;
    try { started = Date.parse(JSON.parse(mainText).startedAt || '') || mainMtimeMs; } catch { /* legacy lock */ }
    if (!(now - started >= overflowAfterMs)) return false;
    if (overflow && !staleCheck(overflow)) return false;
    return true;
}
