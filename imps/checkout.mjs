// Which checkout, branch and owners a repo ref means.
// Pure helpers; the filesystem is only reached through callbacks the caller passes.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.
import { DEFAULTS } from './defaults.mjs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function resolveImpsCodeRoot({ env = process.env, home = homedir() } = {}) {
    const explicit = typeof env.IMPS_CODE === 'string' && env.IMPS_CODE !== '' ? env.IMPS_CODE : '';
    return explicit || join(home, 'code');
}

// A repo "ref" is the identity used by the queue, locks, ledger and run ids: the bare name for
// the default owner (so legacy ledger rows still match) and `Owner/name` for every other owner,
// so same-named repos under two owners never share a lock, a ledger row or a checkout.
export function repoRef(repo, owner, defaultOwner = DEFAULTS.owner) {
    const o = String(owner || '').trim();
    return !o || o.toLowerCase() === String(defaultOwner).toLowerCase() ? repo : `${o}/${repo}`;
}

/** The `owner/name` slug GitHub wants for a ref. */
export function repoSlug(ref, defaultOwner = DEFAULTS.owner) {
    return String(ref).includes('/') ? String(ref) : `${defaultOwner}/${ref}`;
}

/** A ref as one path or file name segment. */
export const refDirName = (ref) => String(ref).replace('/', '__');

const originOwnerName = (url) => (String(url || '').trim().match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i)?.[1] || '').toLowerCase();

/**
 * Where a ref is checked out. `Owner/name` uses IMPS_CODE/Owner__name, or IMPS_CODE/name when
 * that clone's origin is the same slug. A bare ref never uses a clone of another owner's repo.
 */
export function targetCheckout(repo, { codeRoot = resolveImpsCodeRoot(), exists = () => false, originOf = () => '' } = {}) {
    const parts = typeof repo === 'string' ? repo.split('/') : [];
    if (!parts.length || parts.length > 2 || parts.some((p) => !/^[A-Za-z0-9._-]+$/.test(p) || p === '.' || p === '..')) {
        throw new Error('Invalid repository name for checkout preflight');
    }
    const marker = (dir) => join(codeRoot, dir, '.git');
    let dir = parts.at(-1);
    let usable = true;
    if (parts.length === 2) {
        const flatIsSame = Boolean(exists(marker(dir))) && originOwnerName(originOf(join(codeRoot, dir))) === repo.toLowerCase();
        if (exists(marker(refDirName(repo))) || !flatIsSame) dir = refDirName(repo);
    } else if (exists(marker(dir))) {
        const origin = originOwnerName(originOf(join(codeRoot, dir)));
        usable = !origin || origin === repoSlug(repo).toLowerCase();
    }
    const path = join(codeRoot, dir);
    const gitMarker = join(path, '.git');
    return { repo, path, gitMarker, checkedOut: usable && Boolean(exists(gitMarker)) };
}

/**
 * Clone a queued repo that is not checked out yet, once. clone(slug, path) returns { code }.
 * True when the checkout is (now) there; never throws, so a failed clone just keeps the skip path.
 */
export function cloneMissingCheckout(repo, target, { clone } = {}) {
    if (target?.checkedOut) return true;
    if (typeof clone !== 'function') return false;
    try {
        return clone(repoSlug(repo), target.path)?.code === 0;
    } catch {
        return false;
    }
}

/**
 * Pick a fresh local branch name for an Imp run without deleting or reusing
 * a branch left by a previous attempt. The exists callback checks local refs.
 */
export function uniqueImpBranchName(issue, runSuffix, exists = () => false) {
    const issueId = String(issue ?? '').trim();
    const suffix = String(runSuffix ?? '').trim();
    if (!/^\d+$/.test(issueId) || !/^[A-Za-z0-9._-]+$/.test(suffix)) {
        throw new Error('Invalid issue or run suffix for Imp branch name');
    }
    if (typeof exists !== 'function') throw new TypeError('exists must be a function');

    const base = `imp/${issueId}-${suffix}`;
    if (!exists(base)) return base;

    for (let attempt = 2; attempt <= 100; attempt += 1) {
        const candidate = `${base}-${attempt}`;
        if (!exists(candidate)) return candidate;
    }
    throw new Error(`could not find an unused Imp branch name for issue #${issueId}`);
}

/** Resolve owner-aware queue searches; an explicit --owner keeps the legacy single-owner behavior. */
export function resolveQueueOwners(config = {}, cliOwner = null, defaultOwner = 'nitsuah') {
    const explicit = String(cliOwner ?? '').trim();
    const configured = Array.isArray(config?.owners) ? config.owners : [];
    const source = explicit ? [explicit] : configured.length ? configured : [defaultOwner];
    const seen = new Set();
    return source.map((owner) => String(owner ?? '').trim()).filter((owner) => {
        const key = owner.toLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/** Normalize configured repo exclusions while retaining the permanent deployer exclusion. */
export function normalizeRepoExclusions(configured = []) {
    const exclusions = new Set(['nitsuah-labs/deployer']);
    for (const value of Array.isArray(configured) ? configured : []) {
        const slug = String(value ?? '').trim().replace(/\\/g, '/').toLowerCase();
        if (/^[^/]+\/[^/]+$/.test(slug)) exclusions.add(slug);
    }
    return [...exclusions];
}
