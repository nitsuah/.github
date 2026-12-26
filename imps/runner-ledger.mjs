// The run ledger (~/.imps/runs.jsonl) and its cross-process lock. Re-exported by runner.mjs.
import { readFileSync, writeFileSync, existsSync, renameSync, appendFileSync, openSync, closeSync, unlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isPidAlive } from './lib.mjs';

export const HOME = process.env.IMPS_HOME || join(homedir(), '.imps');

export const LEDGER = join(HOME, 'runs.jsonl');

// ── ledger ────────────────────────────────────────────────────────────────
export const rows = () => (existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);

// A cross-process lock around every ledger write. update() reads the whole file, patches one row and renames a
// temp file over it, while imp.mjs appends a row when a run starts: an append that landed between the read and
// the rename used to be lost. An exclusive lock file (O_EXCL) serialises them. A lock is broken ONLY by age:
// nobody holds it for more than milliseconds, and checking the owner pid first is a check-then-delete race (the
// owner can finish and a new holder take the lock between the check and the unlink, which then deletes a live
// lock and lets two writers in). A crashed holder therefore costs at most LOCK_STALE_MS. IMPS_LEDGER_LOCK=0
// turns the lock off.
export const LOCK = `${LEDGER}.lock`;

export const LOCK_STALE_MS = 10_000;

export const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export let lockDepth = 0;

export function withLedgerLock(fn, { timeoutMs = 15_000 } = {}) {
    if (process.env.IMPS_LEDGER_LOCK === '0' || lockDepth > 0) return fn(); // reentrant: update() -> save()
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            const fd = openSync(LOCK, 'wx');
            writeFileSync(fd, String(process.pid));
            closeSync(fd);
            break;
        } catch (e) {
            // Windows reports EPERM/EACCES (not EEXIST) while another process's delete of the lock is still pending.
            if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
            let age = 0;
            try {
                age = Date.now() - statSync(LOCK).mtimeMs;
            } catch (er) {
                // Vanished between our failed create and this stat: retry the create at once. Never unlink here: a new
                // holder may already have made a fresh lock at the same path, and deleting it lets two writers in.
                if (er.code === 'ENOENT') continue;
            }
            if (age > LOCK_STALE_MS) { try { unlinkSync(LOCK); } catch { /* someone else broke it first */ } continue; }
            if (Date.now() > deadline) throw new Error(`ledger lock busy for ${timeoutMs} ms (${LOCK})`);
            sleepSync(15 + Math.floor(Math.random() * 25));
        }
    }
    lockDepth++;
    try {
        return fn();
    } finally {
        lockDepth--;
        try { unlinkSync(LOCK); } catch { /* already gone */ }
    }
}

// Atomic: a crash mid-write must not truncate the run history.
export const save = (all) => withLedgerLock(() => {
    const tmp = `${LEDGER}.${process.pid}.tmp`;
    writeFileSync(tmp, all.map((r) => JSON.stringify(r)).join('\n') + '\n');
    // Windows can refuse the rename for a moment while another process (a viewer, an indexer) has the file open.
    for (let attempt = 0; ; attempt++) {
        try {
            renameSync(tmp, LEDGER);
            return;
        } catch (e) {
            if (attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
            sleepSync(25 * (attempt + 1));
        }
    }
});

export function update(id, patch) {
    return withLedgerLock(() => {
        const all = rows();
        const r = all.find((x) => x.id === id);
        if (!r) throw new Error(`no run ${id} in ${LEDGER}`);
        Object.assign(r, typeof patch === 'function' ? patch(r) : patch);
        save(all);
        return r;
    });
}

export const COMMIT_RECOVERY_CLAIM_TTL_MS = 10 * 60_000;

// Claim a run's one-shot commit recovery atomically through the ledger lock.
// A live, fresh claim blocks a second gate process; stale claims may be recovered.
export function claimCommitRecovery(id, now = Date.now()) {
    let claimed = false;
    const claimedAt = new Date(now).toISOString();
    const row = update(id, (current) => {
        const existing = current.commitRecovery;
        const at = Date.parse(existing?.claimedAt || '');
        const fresh = Number.isFinite(at) && now - at < COMMIT_RECOVERY_CLAIM_TTL_MS;
        const holderAlive = existing?.pid ? isPidAlive(Number(existing.pid)) : fresh;
        if (existing?.inProgress && fresh && holderAlive) return {};
        if (existing?.attempted && !existing.inProgress) return {};
        claimed = true;
        return {
            outcome: null,
            commitRecovery: {
                attempted: true,
                pass: null,
                inProgress: true,
                claimedAt,
                pid: process.pid,
            },
        };
    });
    return { claimed, row, claimedAt: claimed ? claimedAt : null };
}

/** Append one run row under the same lock update() takes. */
export const appendRow = (row) => withLedgerLock(() => appendFileSync(LEDGER, JSON.stringify(row) + '\n'));
