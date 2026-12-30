// GitHub's search API has a secondary limit on bursts. One dispatcher tick sent about 20 searches in 20 seconds, and on
// 2026-12-02 the resulting 403 crashed every tick, so no imp started for an hour. Space the searches out, and wait once
// the limit hits. Pure: `run`, `pause` and `now` are passed in. Kill switch: IMPS_SEARCH_PACE=0.
export const SEARCH_GAP_MS = 2000;
export const SEARCH_WAIT_MS = 60_000;
export const SEARCH_RETRIES = 2;
export const LABEL_CLEANUP_MS = 55 * 60_000;

export const isSecondaryLimit = (text = '') => /secondary rate limit/i.test(String(text));
// The plain limit, 30 searches a minute, is one budget for the account: machines sharing it spend it for each other.
const isSearchLimit = (text) => isSecondaryLimit(text) || /API rate limit exceeded/i.test(String(text));

/**
 * Wraps a gh runner. Only `gh search` is paced and retried; anything else passes straight through.
 * After one search has used up its retries the process stops waiting, so a long block costs minutes, not one wait per search.
 */
export function pacedGh(run, { pause, now = Date.now, env = process.env, jitter = () => 0 } = {}) {
    let lastAt = -Infinity;
    let gaveUp = false;
    const once = (args) => {
        const wait = lastAt + SEARCH_GAP_MS - now();
        if (wait > 0) pause(wait);
        const r = run(args);
        lastAt = now();
        return r;
    };
    return (args) => {
        if (args[0] !== 'search' || env.IMPS_SEARCH_PACE === '0') return run(args);
        let r = once(args);
        for (let i = 0; i < SEARCH_RETRIES && !gaveUp && r.status && isSearchLimit(r.stderr); i++) {
            pause(SEARCH_WAIT_MS + Math.floor(SEARCH_WAIT_MS / 2 * jitter())); // machines that hit it together must not retry together
            r = once(args);
        }
        if (r.status && isSearchLimit(r.stderr)) gaveUp = true;
        return r;
    };
}

/** True when the hourly label cleanup should run. A missing or unreadable time means it is due. */
export function labelCleanupDue(lastAt, now = Date.now()) {
    const t = Date.parse(lastAt || '');
    return !(now - t < LABEL_CLEANUP_MS);
}
