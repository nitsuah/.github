// Pure check on `gh api rate_limit`: tells a pass (groom, groom-det, felguard) to skip itself
// when the GitHub core budget is nearly spent. No imports, no I/O of its own.
export const MIN_CORE = 500;

/** { core: { remaining, reset }, search: { remaining, reset } } from `gh api rate_limit` output, or null when it is not that. */
export function parseRate(text) {
    try {
        const r = JSON.parse(String(text)).resources;
        const pick = (x) => (x && Number.isFinite(x.remaining) && Number.isFinite(x.reset) && x.reset > 0 ? { remaining: x.remaining, reset: x.reset } : null);
        const core = pick(r?.core);
        return core ? { core, search: pick(r?.search) } : null;
    } catch { return null; }
}

/** { skip, why }. Core only: the search window refills every minute and groom already paces itself (search-pace.mjs). */
export function rateVerdict(rate, { min = MIN_CORE, now = Date.now() } = {}) {
    if (!rate || rate.core.remaining >= min) return { skip: false, why: '' };
    const mins = Math.max(0, Math.ceil((rate.core.reset * 1000 - now) / 60_000));
    return { skip: true, why: `GitHub core budget ${rate.core.remaining} left (under ${min}), resets in ${mins} min` };
}

/** Asks gh (`gh(args)` returns { code, out }). Fails open: any error or odd output means do not skip. */
export function rateGate(gh, opts = {}) {
    try {
        const r = gh(['api', 'rate_limit']);
        return r.code ? { skip: false, why: '' } : rateVerdict(parseRate(r.out), opts);
    } catch { return { skip: false, why: '' }; }
}
