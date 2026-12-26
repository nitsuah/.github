#!/usr/bin/env node
// Keeps ~/.imps/statusline-prs.json fresh for the status line's gate/review/ci/merge counts.
// The render path only calls refreshIfStale(): it checks the cache age and, when stale, starts this
// file as a detached child (`--refresh`) behind a lock file, then returns at once. The child does the
// network work (gh), classifies each open imp/swarm PR into a stage, and writes the cache atomically.
import { spawn, execFileSync } from 'node:child_process';
import { renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CACHE_TTL_MS = 120_000;
export const LOCK_MS = 90_000;
const OWNERS = ['nitsuah', 'Nitsuah-Labs'];
const gh = (args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', timeout: 30_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }));

/**
 * Stage for one PR from its checks and review state: gate (no checks yet), ci (pending or red), review, merge. `need`
 * says who moves it: `owner` only for a needs-human label; `fix` for red checks or requested changes, which agents handle.
 */
export function classify(pr) {
    const checks = pr.statusCheckRollup || [];
    const pending = checks.filter((c) => (c.status ? c.status !== 'COMPLETED' : c.state === 'PENDING' || c.state === 'EXPECTED'));
    const failed = checks.filter((c) => /^(FAILURE|TIMED_OUT|ERROR)$/.test(c.conclusion || c.state || ''));
    const updated = Date.parse(pr.updatedAt) || Date.now();
    const owner = (pr.labels || []).some((l) => l.name === 'imp:needs-human' || l.name === 'felguard:needs-austin');
    const need = owner ? 'owner' : failed.length || pr.reviewDecision === 'CHANGES_REQUESTED' ? 'fix' : null;
    const base = { ref: `${pr.repository?.name || pr.repo}#${pr.number}`, since: updated, ...(need ? { need } : {}) };
    if (!checks.length) return { ...base, stage: 'gate' };
    if (pending.length) return { ...base, stage: 'ci', since: Math.min(...pending.map((c) => Date.parse(c.startedAt) || updated)) };
    if (failed.length) return { ...base, stage: 'ci' };
    if (pr.reviewDecision === 'CHANGES_REQUESTED') return { ...base, stage: 'review' };
    return { ...base, stage: pr.isDraft || pr.reviewDecision === 'REVIEW_REQUIRED' ? 'review' : 'merge' };
}

/** One refresh: list open imp and swarm PRs (gh ANDs --label values, so two searches), classify, write atomically. */
export function refresh(home, { run = gh, now = Date.now() } = {}) {
    const found = new Map();
    for (const label of ['imp', 'swarm']) {
        const rows = run(['search', 'prs', ...OWNERS.flatMap((o) => ['--owner', o]), '--state', 'open', '--label', label, '--json', 'repository,number', '--limit', '40']);
        for (const r of rows) found.set(`${r.repository.nameWithOwner}#${r.number}`, r);
    }
    const prs = [...found.values()].slice(0, 40).map((r) => classify({ ...run(['pr', 'view', String(r.number), '-R', r.repository.nameWithOwner, '--json', 'number,updatedAt,isDraft,reviewDecision,statusCheckRollup,labels']), repo: r.repository.name || String(r.repository.nameWithOwner).split('/').pop() }));
    const file = join(home, 'statusline-prs.json');
    writeFileSync(`${file}.tmp`, JSON.stringify({ at: now, prs }));
    renameSync(`${file}.tmp`, file);
    return prs.length;
}

/** Start a detached refresh when the cache is older than the TTL and no refresh holds the lock. Never waits; returns whether it started one. */
export function refreshIfStale(home, { now = Date.now(), start = null } = {}) {
    const age = (f) => { try { return now - statSync(f).mtimeMs; } catch { return Infinity; } };
    const lock = join(home, 'statusline-prs.lock');
    if (process.env.IMPS_STATUSLINE_REFRESH === '0') return false;
    if (age(join(home, 'statusline-prs.json')) < CACHE_TTL_MS || age(lock) < LOCK_MS) return false;
    try {
        writeFileSync(lock, String(process.pid));
        const go = start || (() => spawn(process.execPath, [fileURLToPath(import.meta.url), '--refresh', '--home', home], { detached: true, stdio: 'ignore', windowsHide: true }).unref());
        go();
        return true;
    } catch { return false; }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url && process.argv.includes('--refresh')) {
    const home = process.argv[process.argv.indexOf('--home') + 1] || join(homedir(), '.imps');
    // On failure the lock is left to expire (LOCK_MS), which doubles as the retry back-off.
    try { refresh(home); rmSync(join(home, 'statusline-prs.lock'), { force: true }); } catch { /* gh missing, offline or rate limited */ }
}
