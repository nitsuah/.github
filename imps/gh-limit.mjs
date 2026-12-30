// GitHub limits for a fleet: several machines share one account, so one machine hitting a primary or secondary limit
// means they all have. This names those errors (they are never "not found"), keeps a jittered local backoff so the
// next ticks stay off the API, and staggers cycle starts that cron would otherwise align.
// Kill switches: IMPS_GH_BACKOFF=0 (backoff and budget check), IMPS_START_JITTER=0 (or a maximum in ms).
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isTransientNetworkError } from './infra.mjs';
import { rateGate } from './rate-gate.mjs';

export const PRIMARY_BACKOFF_MS = 5 * 60_000;
export const SECONDARY_BACKOFF_MS = 2 * 60_000;
export const MAX_BACKOFF_MS = 60 * 60_000;
export const START_JITTER_MS = 20_000;
/** Below this many core (or GraphQL) points a cycle does not start: the calls would fail part-way through. */
export const CYCLE_MIN_BUDGET = 150;

const SECONDARY = /secondary rate limit|abuse detection|was submitted too quickly|\bHTTP 429\b/i;
export const isGithubRateLimit = (text = '') => SECONDARY.test(String(text)) || /API rate limit (?:already )?exceeded|rate limit exceeded for|exceeded your (?:primary )?rate limit/i.test(String(text));
/** GitHub could not answer: a rate limit or the network. The read says nothing about the thing that was asked for. */
export const isGithubUnavailable = (text = '') => isGithubRateLimit(text) || isTransientNetworkError(text);

const fileOf = (home) => join(home, 'gh-backoff.json');
const read = (home) => { try { return JSON.parse(readFileSync(fileOf(home), 'utf8')) || {}; } catch { return {}; } };

/** The active backoff { until, level }, or null. */
export function activeBackoff(home, { now = Date.now(), env = process.env } = {}) {
    if (env.IMPS_GH_BACKOFF === '0') return null;
    const s = read(home);
    return Date.parse(s.until) > now ? s : null;
}

/** Records a rate-limit failure. Doubles from the last backoff if that ended under an hour ago; up to half again of jitter. */
export function noteGithubLimit(home, text, { now = Date.now(), rand = Math.random, env = process.env } = {}) {
    if (env.IMPS_GH_BACKOFF === '0' || !isGithubRateLimit(text)) return null;
    const prev = read(home);
    const last = Date.parse(prev.until);
    if (last > now) return prev; // one burst is one backoff, however many calls it failed
    const level = now - last < 3600_000 ? (Number(prev.level) || 0) + 1 : 0;
    const base = Math.min(MAX_BACKOFF_MS, (SECONDARY.test(String(text)) ? SECONDARY_BACKOFF_MS : PRIMARY_BACKOFF_MS) * 2 ** level);
    const next = { until: new Date(now + base + Math.floor(base * 0.5 * rand())).toISOString(), level };
    try {
        mkdirSync(home, { recursive: true });
        writeFileSync(fileOf(home) + `.${process.pid}.tmp`, JSON.stringify(next));
        renameSync(fileOf(home) + `.${process.pid}.tmp`, fileOf(home));
    } catch { /* best effort: the call still failed closed */ }
    return next;
}

export function startJitterMs(env = process.env, rand = Math.random) {
    const max = env.IMPS_START_JITTER === undefined || env.IMPS_START_JITTER === '' ? START_JITTER_MS : Number(env.IMPS_START_JITTER);
    return Number.isFinite(max) && max > 0 ? Math.floor(max * rand()) : 0;
}

/** Before a cycle touches GitHub: wait a random moment, then say whether to skip it. `gh(args)` throws on failure. */
export async function githubCycleGate({ home, gh, dry = false, env = process.env, pause = (ms) => new Promise((r) => { setTimeout(r, ms); }), rand = Math.random, now = Date.now } = {}) {
    if (!dry) { const ms = startJitterMs(env, rand); if (ms) await pause(ms); }
    if (env.IMPS_GH_BACKOFF === '0') return { skip: false, why: '' };
    const held = activeBackoff(home, { now: now(), env });
    if (held) return { skip: true, why: `GitHub rate limit backoff until ${held.until}` };
    return rateGate((args) => { try { return { code: 0, out: gh(args) }; } catch { return { code: 1, out: '' }; } }, { min: CYCLE_MIN_BUDGET, now: now() });
}
