// Queue picking and budgets: the daily cap, repo cooldowns, issue choice, lane count and pending picks.
// Pure.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.
import { isNoopRun, isSizeOnlyFailure } from './attempts.mjs';
import { COMMIT_RECOVERY_FAILED } from './claims.mjs';
import { DEFAULTS } from './defaults.mjs';
import { closesIssue } from './guards/pr-guard.mjs';
import { createHash } from 'node:crypto';
import { REPO_TIERS, applyBudget, labelNames, wsjfOn, wsjfScore } from './wsjf.mjs';

/**
 * Issues a dispatch cycle has picked (its lock's `picks`, `repo#n`) that have
 * no ledger row started since that cycle began: accepted but not yet run, so
 * invisible to the daily cap's ledger count. 0 for a legacy or unreadable lock.
 */
export function pendingPicks(lockText, rows = []) {
    let j;
    try {
        j = JSON.parse(lockText);
    } catch {
        return 0;
    }
    const picks = Array.isArray(j?.picks) ? j.picks : [];
    const since = Date.parse(j?.startedAt || '') || 0;
    return picks.filter((key) => !rows.some((r) => `${r.repo}#${r.issue}` === key && r.startedAt && Date.parse(r.startedAt) >= since)).length;
}

// The hourly dispatcher's choice. Pure so it can be tested.
//   candidates: [{ repo, number, labels, createdAt }]  open `imp:ready` issues that have a brief
//   repos: { [repo]: { humanPRs, impPRs, lastCommitHours } }
// Rules: at most `max` issues, at most `perRepo` per repo counting imp PRs
// already open there (default 1: one in flight avoids conflicting PRs), and never past
// `wip` imp PRs open in total (review is the bottleneck). Quiet repos first:
// no open human PRs, no commit in the last few hours. Within a repo,
// bot:review (already diagnosed) before bugs, then oldest first.
// Limits learned from the ledger, so a bad day can't turn into a runaway:
// `runsLast24h` counts imp runs in the last 24 h (the daily cap), and a repo
// whose last two gated runs both failed sits out for 24 h after the latest
// failure (`cooldown`), until triage fixes the brief or the cause. A failure
// whose issue has moved on since (see isStaleFailure) leaves that streak.
// `evidence(repo, issue)` is asked only about failures that could still cause a
// cooldown; without it, or when it returns null, every failure counts.
// A non-negative number from ~/.imps/config.json, else the fallback (bad or missing values never reach the budget as NaN).
export function configNumber(cfg, key, fallback) {
    const v = cfg?.[key];
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function loopBudget(rows, now = Date.now(), { kit, evidence, cooldownMs = DEFAULTS.cooldownMs } = {}) {
    const day = 24 * 3600_000;
    const runs = rows.filter((r) => r.startedAt && !r.ingested && /^imp_\d/.test(r.id));
    const runsLast24h = runs.filter((r) => now - Date.parse(r.startedAt) < day).length;
    const cooldown = {};
    for (const repo of new Set(runs.map((r) => r.repo))) {
        const gated = runs.filter((r) => r.repo === repo && r.gate && !r.infra && r.outcome !== COMMIT_RECOVERY_FAILED && !isSizeOnlyFailure(r.gate) && !isNoopRun(r) && !r.retriedBy && (!kit || r.kitSha === kit)).sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
        if (gated.length < 2) continue;
        const streak = []; // newest first
        for (let n = gated.length - 1; n >= 0 && streak.length < 2; n--) {
            const r = gated[n];
            // The newest failure that counts must be recent, and older rows are older still.
            if (!streak.length && now - Date.parse(r.startedAt) >= cooldownMs) break;
            // Only failures go stale: a pass still breaks the streak after its issue closes.
            if (r.gate.pass) break;
            if (evidence && r.issue != null && isStaleFailure(r, evidence(repo, r.issue))) continue;
            streak.push(r);
        }
        if (streak.length === 2) cooldown[repo] = streak[0].startedAt;
    }
    return { runsLast24h, cooldown };
}

/** Identity of an issue's brief as posted, before labels or retry feedback are added to it. */
export const briefSourceHash = (brief) => createHash('sha256').update(String(brief).replace(/\r\n/g, '\n').trim()).digest('hex');

// Has this failed run stopped saying anything about its issue? Yes when the issue
// is closed, a PR merged since the run started covers it, or its brief changed.
// A row with no recorded `sourceBriefHash` cannot be compared, so it still counts.
export function isStaleFailure(row, ev) {
    if (!ev) return false;
    if (ev.closed) return true;
    if (ev.mergedAt && Date.parse(ev.mergedAt) >= Date.parse(row.startedAt)) return true;
    return Boolean(row.sourceBriefHash && ev.briefHash && row.sourceBriefHash !== ev.briefHash);
}

/** When the latest of the merged PRs that covers `issue` in `slug` (owner/repo) merged, or null. */
export function coveringMergeAt(prs = [], issue, slug = '') {
    const covers = (p) => closesIssue(p.body, issue, slug) || (p.closingIssuesReferences || []).some((ref) => Number(ref.number) === Number(issue)
        && `${ref.repository?.owner?.login}/${ref.repository?.name}`.toLowerCase() === slug.toLowerCase());
    return prs.filter((p) => p.mergedAt && covers(p)).map((p) => p.mergedAt).sort().at(-1) || null;
}

/**
 * Build a sorted list of active cooldowns with their expiry timestamps.
 * Uses the `cooldown` object from loopBudget (repo -> latest failed-gate startedAt).
 * `cooldownMs` must be the same window the budget was computed with (config.json
 * `cooldownMs` overrides the default), or the reported expiry is wrong.
 * Returns [{ repo, cooldownUntil }] sorted by cooldownUntil ascending.
 * Empty array when no active cooldowns.
 */
export function activeCooldowns(loopBudgetResult, now = Date.now(), cooldownMs = DEFAULTS.cooldownMs) {
    const { cooldown } = loopBudgetResult;
    const out = [];
    for (const [repo, failedAt] of Object.entries(cooldown)) {
        const until = Date.parse(failedAt) + cooldownMs;
        if (until > now) out.push({ repo, cooldownUntil: new Date(until).toISOString() });
    }
    out.sort((a, b) => a.cooldownUntil.localeCompare(b.cooldownUntil));
    return out;
}

export function pickIssues({
    candidates, repos,
    max = DEFAULTS.max, wip = DEFAULTS.wip, perRepo = 1,
    quietHours = DEFAULTS.quietHours, dailyCap = Infinity,
    runsLast24h = 0, cooldown = {}, wsjf = wsjfOn(), tiers = {},
    cycleMax = max, // the whole cycle's --max: the .github cap is sized from it, `max` only bounds this batch
}) {
    const openImp = Object.values(repos).reduce((n, r) => n + (r.impPRs || 0), 0);
    const room = Math.max(0, Math.min(max, wip - openImp, dailyCap - runsLast24h));
    const kind = (i) => { const l = labelNames(i.labels); return l.includes('bot:review') ? 0 : l.includes('bug') ? 1 : 2; }; // labels may be gh objects or names
    const score = (i) => (wsjf ? wsjfScore(i, REPO_TIERS) : 0); // WSJF: wsjf.mjs, repo-tiers.json
    const tierOf = (repo) => tiers[String(repo).toLowerCase()] ?? 3; // T1=1, T2=2, T3=3, T4=4, unknown=3
    const busy = (r) => (r.humanPRs || 0) * 10 + ((r.lastCommitHours ?? 99) < quietHours ? 20 : 0);
    const byRepo = new Map();
    for (const i of candidates) {
        const r = repos[i.repo] || {};
        if (cooldown[i.repo] || (r.impPRs || 0) >= perRepo) continue;
        byRepo.set(i.repo, [...(byRepo.get(i.repo) || []), i]);
    }
    const picks = [];
    for (const [repo, list] of byRepo) {
        // Sort within repo: tier first (T1 first), then WSJF score, then kind, then age
        list.sort((a, b) => tierOf(a.repo) - tierOf(b.repo) || score(b) - score(a) || kind(a) - kind(b) || (a.createdAt < b.createdAt ? -1 : 1));
        picks.push(...list.slice(0, perRepo - ((repos[repo] || {}).impPRs || 0)));
    }
    // A repo a human is working in still waits (their commits would collide); within each group the best tier+WSJF score goes first.
    const sorted = picks.sort((a, b) => Number(busy(repos[a.repo] || {}) > 0) - Number(busy(repos[b.repo] || {}) > 0)
        || tierOf(a.repo) - tierOf(b.repo)
        || score(b) - score(a)
        || busy(repos[a.repo] || {}) - busy(repos[b.repo] || {})
        || kind(a) - kind(b)
        || (a.createdAt < b.createdAt ? -1 : 1));
    return (wsjf ? applyBudget(sorted, { repos, max: cycleMax, cfg: REPO_TIERS, pool: [...byRepo.values()].flat() }) : sorted).slice(0, room);
}

/**
 * Parallel repo lanes for one cycle: `base`, plus up to `burst` more when enough repos are queued,
 * held back when the model route is struggling. Over the last hour's runs (at least 4): an infra share
 * of 30%+ (429/503/api errors) allows no burst, 15%+ allows one. Never more lanes than repos, never < 1.
 */
export function floatConcurrency({ base = 3, burst = 2, repos = 0, rows = [], now = Date.now() } = {}) {
    if (repos <= 0) return 0;
    const recent = rows.filter((r) => Date.parse(r.startedAt) >= now - 3600_000);
    const share = recent.length >= 4 ? recent.filter((r) => r.infra).length / recent.length : 0;
    const allowed = share >= 0.3 ? 0 : share >= 0.15 ? Math.min(1, burst) : burst;
    const want = Math.max(0, repos - base);
    return Math.max(1, Math.min(repos, base + Math.min(allowed, want)));
}
