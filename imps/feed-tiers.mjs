// Feeder pause and tier throttle. Austin, Dec 12 2026: "turn off feed for a bit for everything until we clean the current issue backlog".
//   feedPaused:  paused unless IMPS_FEED_PAUSED=0, "feedPaused": false in ~/.imps/config.json, or feed.mjs --force.
//   feedOrder:   file only into Tier 1-2 repos (imps/repo-tiers.json "feed"); Tier 3 only when those filed nothing; Tier 0 never.
import { DEFAULTS } from './defaults.mjs';
import { REPO_TIERS, repoTier } from './wsjf.mjs';

const OFF = new Set(['0', 'false', 'off', 'no']);
const ON = new Set(['1', 'true', 'on', 'yes']);

/** { paused, why }. Precedence: --force, then IMPS_FEED_PAUSED, then config.feedPaused, then DEFAULTS.feedPaused. Pure. */
export function feedPaused({ config = {}, env = process.env, force = false } = {}) {
    if (force) return { paused: false, why: '--force' };
    const e = String(env.IMPS_FEED_PAUSED ?? '').trim().toLowerCase();
    if (OFF.has(e)) return { paused: false, why: 'IMPS_FEED_PAUSED=' + e };
    if (ON.has(e)) return { paused: true, why: 'IMPS_FEED_PAUSED=' + e };
    if (typeof config.feedPaused === 'boolean') return { paused: config.feedPaused, why: 'config feedPaused: ' + config.feedPaused };
    return { paused: DEFAULTS.feedPaused === true, why: 'default' };
}

/** The one line feed.mjs prints when paused. */
export const pausedLine = (why) => 'feed: paused (' + why + ') until the issue backlog is cleaned; resume with IMPS_FEED_PAUSED=0, "feedPaused": false in ~/.imps/config.json, or --force';

/**
 * Order repos for feeding. `repos` arrives in fairness order (least recently fed first); Tier 1 comes before Tier 2, ties keep that order.
 * Returns { order, fallback, dropped }: `fallback` are the Tier 3 repos, appended last and to be fed only when nothing above them filed.
 */
export function feedOrder(repos = [], cfg = REPO_TIERS) {
    const rank = repos.map((r, i) => ({ r, i, t: repoTier(r, cfg) }));
    const primary = rank.filter((x) => cfg.feed.tiers.includes(x.t)).sort((a, b) => a.t - b.t || a.i - b.i);
    const fallback = rank.filter((x) => !cfg.feed.tiers.includes(x.t) && cfg.feed.fallbackTiers.includes(x.t)).sort((a, b) => a.t - b.t || a.i - b.i);
    const dropped = rank.filter((x) => !primary.includes(x) && !fallback.includes(x));
    return { order: [...primary, ...fallback].map((x) => x.r), fallback: new Set(fallback.map((x) => x.r)), dropped: dropped.map((x) => x.r) };
}
