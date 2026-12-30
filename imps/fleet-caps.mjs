// Caps that hold across the fleet. Each machine's ledger is local, so: work in progress is read from the imp:working
// label every machine sets, and the daily run cap adds what the other machines' heartbeat issues report.
// The daily cap is fleet-wide only between machines with heartbeats on. Kill switch: IMPS_FLEET_CAPS=0.
import { DEFAULTS } from './defaults.mjs';

const TITLE = 'imps heartbeat: ';
const DAY = 24 * 3600_000;

/** One repo name per issue being worked on, from searchOwners hits (which carry the queue's spelling in `repo`). */
export const inFlightRepos = (hits = []) => hits.map((h) => h.repo).filter(Boolean);

/**
 * Runs the other machines report for the last 24 hours. A silent machine (row older than a day) counts for nothing.
 * A kit that has no `runs (24 h)` row reports `runs today`, which counts only if reported today (UTC).
 */
export function peerRuns(issues = [], machine = '', now = Date.now()) {
    let sum = 0;
    for (const i of issues) {
        if (!String(i.title || '').startsWith(TITLE) || i.title === TITLE + machine) continue;
        const cell = (name) => String(i.body || '').split('\n').map((l) => l.split('|').map((c) => c.trim())).find((c) => c[1] === name)?.[2];
        const at = Date.parse(cell('reported at'));
        if (!(now - at < DAY)) continue;
        const today = new Date(at).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10);
        const n = Number(cell('runs (24 h)') ?? (today ? cell('runs today') : 0));
        if (Number.isFinite(n) && n > 0) sum += n;
    }
    return sum;
}

/** { runs, error }. A failed read gives runs = Infinity, so the cycle picks nothing. `gh(args)` throws on failure. */
export function fleetRuns({ gh, config = {}, machine, env = process.env, now = Date.now() }) {
    const beats = config.heartbeat === true || ['1', 'true'].includes(String(env.IMPS_HEARTBEAT || '').toLowerCase());
    if (!beats || env.IMPS_FLEET_CAPS === '0') return { runs: 0, error: null };
    try {
        const list = JSON.parse(gh(['issue', 'list', '-R', config.kitRepo || DEFAULTS.kitRepo, '--state', 'open', '--label', 'imp', '--json', 'title,body', '--limit', '200']) || '');
        return { runs: peerRuns(list, machine, now), error: null };
    } catch (e) {
        return { runs: Infinity, error: String(e.message).slice(0, 200) };
    }
}
