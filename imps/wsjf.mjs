// Deterministic queue priority: WSJF = (repo tier value + work urgency) / job size. No model calls.
//   Repo tier value: imps/repo-tiers.json (Tier 0 = 3 with a dispatch budget, Tier 1 = 5, Tier 2 = 3, Tier 3 = 1).
//   Work urgency:    security / vulnerability / broken prod deploy 8, user-facing bug or red main CI 5,
//                    feature or blocking fix 3, refactor / test gap / docs / chore / anything else 1.
//   Job size:        1 small (single file, <= 150 lines), 2 medium (the default when unknown), 5 large (epic, split, multi-file).
// Used by pickIssues (queue.mjs) and the deterministic groomer (groom-det.mjs); the feeder pause and tier throttle follow in a second PR.
// Kill switch: IMPS_WSJF=0 (the old order: quiet repos, then bot:review, bugs, oldest). Contract: STANDARD.md § Priority.
import { readFileSync } from 'node:fs';
import { DEFAULTS } from './defaults.mjs';

export const URGENCY = { security: 8, bug: 5, feature: 3, other: 1 };
export const SIZE = { small: 1, medium: 2, large: 5 };
const SMALL_LINES = 150;
const LARGE_LINES = 400;
// Without a readable repo-tiers.json the kit repos stay Tier 0 and budgeted, so nothing feeds or floods them.
const FALLBACK = { defaultTier: 2, values: { 0: 3, 1: 5, 2: 3, 3: 1 }, tierOf: new Map([['nitsuah/.github', 0], ['nitsuah/security-program', 0]]), budget: { repos: ['nitsuah/.github'], share: 0.2, minSlots: 1 }, feed: { tiers: [1, 2], fallbackTiers: [3] } };

/** owner/name, lower case, for a queue ref (bare name = the default owner's repo) or a slug. */
export const tierSlug = (ref = '', owner = DEFAULTS.owner) => (String(ref).includes('/') ? String(ref) : `${owner}/${ref}`).toLowerCase();

/** Parse repo-tiers.json text into the lookup tables below; a missing or broken file gives the built-in defaults. */
export function parseRepoTiers(text) {
    let j;
    try { j = JSON.parse(text); } catch { return FALLBACK; }
    const num = (v, d) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : d);
    const tierOf = new Map(FALLBACK.tierOf);
    const values = { ...FALLBACK.values };
    for (const [tier, t] of Object.entries(j?.tiers || {})) {
        if (!Number.isInteger(Number(tier))) continue;
        values[Number(tier)] = num(t?.value, values[Number(tier)] ?? FALLBACK.values[FALLBACK.defaultTier]);
        for (const repo of t?.repos || []) tierOf.set(tierSlug(repo), Number(tier));
    }
    const list = (v, d) => (Array.isArray(v) ? v.map(Number).filter(Number.isInteger) : d);
    return {
        defaultTier: Number.isInteger(j?.defaultTier) ? j.defaultTier : FALLBACK.defaultTier,
        values, tierOf,
        budget: {
            repos: (j?.budget?.repos || FALLBACK.budget.repos).map((r) => tierSlug(r)),
            share: Math.max(0, num(j?.budget?.share, FALLBACK.budget.share)),
            minSlots: Math.max(0, num(j?.budget?.minSlots, FALLBACK.budget.minSlots)),
        },
        feed: { tiers: list(j?.feed?.tiers, FALLBACK.feed.tiers), fallbackTiers: list(j?.feed?.fallbackTiers, FALLBACK.feed.fallbackTiers) },
    };
}

export function loadRepoTiers(path = new URL('./repo-tiers.json', import.meta.url)) {
    try { return parseRepoTiers(readFileSync(path, 'utf8')); } catch { return FALLBACK; }
}
export const REPO_TIERS = loadRepoTiers();

export const wsjfOn = (env = process.env) => env.IMPS_WSJF !== '0' && env.IMPS_WSJF !== 'false';
export const repoTier = (ref, cfg = REPO_TIERS) => cfg.tierOf.get(tierSlug(ref)) ?? cfg.defaultTier;
export const tierValue = (ref, cfg = REPO_TIERS) => cfg.values[repoTier(ref, cfg)] ?? cfg.values[cfg.defaultTier] ?? 3;

export const labelNames = (labels = []) => labels.map((l) => String(typeof l === 'string' ? l : l?.name || '').toLowerCase()).filter(Boolean);
const has = (labels, set) => labels.some((l) => set.has(l));
const SECURITY_LABELS = new Set(['security', 'vulnerability', 'vuln', 'incident', 'outage', 'prod-down', 'sev1', 'p0', 'broken-deploy', 'deploy-broken']);
const BUG_LABELS = new Set(['bug', 'regression', 'user-facing', 'ci-red', 'main-red', 'red-main']);
const FEATURE_LABELS = new Set(['feature', 'feat', 'enhancement', 'blocker', 'blocking', 'kit-blocker']);
const LARGE_LABELS = new Set(['epic', 'imp:epic', 'imp:split', 'split', 'size:l', 'size:xl', 'size:large', 'large']);
const SMALL_LABELS = new Set(['size:xs', 'size:s', 'size:small', 'small', 'trivial', 'good first issue']);
const QUIET_PREFIX = /^\s*(docs|test|chore|refactor|style|ci)(\(|:|!)/i;
const SECURITY_TITLE = /\b(security|vuln(erabilit(y|ies))?|cve-\d{4}|ghsa-|(prod|production)\s+(is\s+)?(down|outage|broken)|deploy(ment)?s?\s+(is\s+)?(broken|failing|failed|down)|outage)\b/i;
const BUG_TITLE = /^\s*(fix|bug|hotfix)(\(|:|!|\s)|\b(red|broken|failing)\s+(main|ci)\b|\b(main|ci)\s+(is\s+)?(red|broken|failing)\b/i;
const FEATURE_TITLE = /^\s*feat(\(|:|!)/i;
const LARGE_TITLE = /^\s*\[?(epic|split)\b|\bsplit\b.*\b(files?|modules?)\b|\bfiles? over \d+/i;

/** Work urgency from labels and title: 8, 5, 3 or 1. */
export function workUrgency({ title = '', labels = [] } = {}) {
    const l = labelNames(labels);
    const t = String(title);
    if (has(l, SECURITY_LABELS) || (!QUIET_PREFIX.test(t) && SECURITY_TITLE.test(t))) return URGENCY.security;
    if (has(l, BUG_LABELS) || BUG_TITLE.test(t)) return URGENCY.bug;
    if (has(l, FEATURE_LABELS) || FEATURE_TITLE.test(t)) return URGENCY.feature;
    return URGENCY.other;
}

/** Job size from labels, title and an optional line estimate (`lines` or `maxLines`): 1, 2 or 5. */
export function jobSize({ title = '', labels = [], lines, maxLines } = {}) {
    const l = labelNames(labels);
    const n = Number(lines ?? maxLines);
    if (has(l, LARGE_LABELS) || LARGE_TITLE.test(String(title)) || (Number.isFinite(n) && n >= LARGE_LINES)) return SIZE.large;
    if (has(l, SMALL_LABELS) || /\btypo\b/i.test(String(title)) || (Number.isFinite(n) && n > 0 && n <= SMALL_LINES)) return SIZE.small;
    return SIZE.medium;
}

/** The WSJF score of one queue issue { repo, title, labels, lines? }. Higher runs first. */
export const wsjfScore = (issue = {}, cfg = REPO_TIERS) => (tierValue(issue.repo, cfg) + workUrgency(issue)) / jobSize(issue);

/** Same score with its parts, for logs and tests. */
export function wsjfParts(issue = {}, cfg = REPO_TIERS) {
    const tier = repoTier(issue.repo, cfg), value = tierValue(issue.repo, cfg), urgency = workUrgency(issue), size = jobSize(issue);
    return { tier, value, urgency, size, score: (value + urgency) / size };
}

/** Stable sort of items by WSJF score, highest first. `toIssue` maps an item to { repo, title, labels }. */
export function rankByWsjf(items = [], toIssue = (x) => x, cfg = REPO_TIERS) {
    return items.map((item, i) => ({ item, i, s: wsjfScore(toIssue(item), cfg) })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.item);
}

/** Budgeted repos (the kit) are not product work. */
export const isBudgeted = (ref, cfg = REPO_TIERS) => cfg.budget.repos.includes(tierSlug(ref));
const isProduct = (ref, cfg) => !isBudgeted(ref, cfg) && [1, 2].includes(repoTier(ref, cfg));

/**
 * The dispatch cap. `picks` is in run order. While any Tier 1-2 product repo has work in it, a budgeted repo (the kit)
 * keeps at most max(minSlots, floor(share * max)) imp PRs in flight, counting `repos[ref].impPRs` already open.
 * Urgency-8 work (security, broken deploy) is never held back. `max` is the whole cycle's --max, not a refill batch's remainder.
 * The cap holds while product work is in `picks`, still in `pool`, or already in flight (`repos`, which counts this cycle's earlier picks);
 * with none of that, nothing is capped.
 */
export function applyBudget(picks = [], { repos = {}, max = DEFAULTS.max, cfg = REPO_TIERS, pool = [] } = {}) {
    const inFlight = Object.entries(repos).some(([r, v]) => isProduct(r, cfg) && (v?.impPRs || 0) > 0);
    if (!inFlight && ![...picks, ...pool].some((p) => isProduct(p.repo, cfg))) return picks;
    const slots = Math.max(cfg.budget.minSlots, Math.floor(cfg.budget.share * max));
    const used = new Map();
    return picks.filter((p) => {
        if (!isBudgeted(p.repo, cfg)) return true;
        const n = used.get(p.repo) ?? (repos[p.repo]?.impPRs || 0);
        const exempt = workUrgency(p) >= URGENCY.security;
        if (n >= slots && !exempt) return false;
        used.set(p.repo, n + 1); // an exempt pick still takes a slot, so an ordinary kit pick behind it cannot
        return true;
    });
}
