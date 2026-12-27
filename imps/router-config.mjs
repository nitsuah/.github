// 9router settings: model strategy, URL/key resolution and the wait backoff.
// Reads only ~/.claude/settings.json.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Return a configured model strategy only when it is a non-empty string; otherwise use the safe default. */
export function normalizeModelStrategy(config) {
    const value = config?.modelStrategy;
    return typeof value === 'string' && value.length > 0 ? value : 'fallback';
}

// ── 9router URL/key resolution ────────────────────────────────────────────
// Secrets belong in OS user-level env vars; ~/.claude/settings.json `env` is
// the backwards-compatible fallback. Never throws: a fresh machine may have no
// file, bad JSON, or no `env` block.
export function readSettingsEnv(path = join(homedir(), '.claude', 'settings.json')) {
    try {
        const e = JSON.parse(readFileSync(path, 'utf8')).env;
        return e && typeof e === 'object' ? e : {};
    } catch {
        return {};
    }
}

const nonEmpty = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : '');
const trimSlash = (u) => { let t = u; while (t.endsWith('/')) t = t.slice(0, -1); return t; };
const withV1 = (u) => { const t = trimSlash(u); return t.endsWith('/v1') ? t : `${t}/v1`; };

// The generic Anthropic names (ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY) are often present in an ambient
// session env pointing at api.anthropic.com, so router-specific names win and anything on anthropic.com
// is refused: a router key must never be sent to a third party.
const DEFAULT_ROUTER_URL = 'http://localhost:20128/v1';
export function isAnthropicHost(u) {
    try {
        const h = new URL(u).hostname.toLowerCase();
        return h === 'anthropic.com' || h.endsWith('.anthropic.com');
    } catch {
        return true; // unparseable: do not trust it
    }
}

// Returns { baseUrl, key, urlFrom, keyFrom, reason? }; *From is 'env' | 'settings' | 'default' | 'none'.
// baseUrl: env NINEROUTER_URL (+/v1) > settings ANTHROPIC_BASE_URL > settings NINEROUTER_URL (+/v1)
//          > env ANTHROPIC_BASE_URL (only if not an anthropic.com host) > http://localhost:20128/v1.
// key:     env NINEROUTER_KEY > settings NINEROUTER_KEY > settings ANTHROPIC_API_KEY
//          > env ANTHROPIC_API_KEY (only when the URL itself came from env ANTHROPIC_BASE_URL).
// Hard guard: a resolved anthropic.com URL is replaced by the default and no key is returned.
// A router probe needs room to answer: MAX's first models reason before they write, so a 1-16 token cap ends them
// "empty (length)" and 9router falls through to a model that can hang ~370 s. 512 answered in under 2 s (2026-12-19).
export const PROBE_MAX_TOKENS = 512;

// claude CLI transport for 9router runs. 9router holds a dead upstream for ~370 s (four 90 s header waits) before its
// 502; the CLI default waits 600 s per attempt, so the run watchdog fired first and the CLI never retried. Time out just
// above the router's own failure and retry, so 9router locks that model and the retry goes to the next one.
export const CLI_API_TIMEOUT_MS = 420_000;
export const CLI_MAX_RETRIES = 4;

// What a worker sends must be what the model sees. 9router's token savers rewrite tool results (file contents included) and
// add "respond ultra-terse, one word" / "lazy developer" system text to every request; this header is its own opt-out.
export const RAW_ROUTE_HEADERS = { 'x-9router-token-saver': 'off' };
// Measured 2026-12-25 over 24 h: requests over 150k tokens had a p90 of 424 s, because the CLI assumes a 1M window for "MAX"
// and never compacts. (Reply size is capped in think-cap.mjs: 9router raises a max_tokens below 32,000 when tools are present.)
export const CLI_CONTEXT_TOKENS = 120_000;

/** Transport and context limits for a claude run; the IMPS_ variables override. */
export const cliTransportEnv = (src = {}, context = null) => ({
    API_TIMEOUT_MS: String(src.IMPS_API_TIMEOUT_MS || CLI_API_TIMEOUT_MS),
    CLAUDE_CODE_MAX_RETRIES: String(src.IMPS_CLI_MAX_RETRIES || CLI_MAX_RETRIES),
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', // 204 of 1,849 imp runs spent turns writing memory files instead of the fix
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(src.IMPS_CLI_CONTEXT_TOKENS || context || CLI_CONTEXT_TOKENS),
    ...(src.IMPS_TOKEN_SAVER === '1' ? {} : { ANTHROPIC_CUSTOM_HEADERS: Object.entries(RAW_ROUTE_HEADERS).map(([k, v]) => `${k}: ${v}`).join('\n') }),
});

export function resolveRouter({ env = process.env, settings } = {}) {
    const s = settings === undefined ? readSettingsEnv() : (settings || {});
    const get = (src, n) => nonEmpty(src[n]);
    let baseUrl, urlFrom, genericEnvUrl = false, v, reason;
    if ((v = get(env, 'NINEROUTER_URL'))) { baseUrl = withV1(v); urlFrom = 'env'; }
    else if ((v = get(s, 'ANTHROPIC_BASE_URL'))) { baseUrl = trimSlash(v); urlFrom = 'settings'; }
    else if ((v = get(s, 'NINEROUTER_URL'))) { baseUrl = withV1(v); urlFrom = 'settings'; }
    else if ((v = get(env, 'ANTHROPIC_BASE_URL')) && !isAnthropicHost(v)) { baseUrl = trimSlash(v); urlFrom = 'env'; genericEnvUrl = true; }
    else { baseUrl = DEFAULT_ROUTER_URL; urlFrom = 'default'; }
    let key, keyFrom = 'none';
    if ((v = get(env, 'NINEROUTER_KEY'))) { key = v; keyFrom = 'env'; }
    else if ((v = get(s, 'NINEROUTER_KEY') || get(s, 'ANTHROPIC_API_KEY'))) { key = v; keyFrom = 'settings'; }
    else if (genericEnvUrl && (v = get(env, 'ANTHROPIC_API_KEY'))) { key = v; keyFrom = 'env'; }
    if (isAnthropicHost(baseUrl)) {
        reason = `refusing to use ${baseUrl}: an anthropic.com host is never a 9router`;
        return { baseUrl: DEFAULT_ROUTER_URL, key: undefined, urlFrom: 'default', keyFrom: 'none', reason };
    }
    return { baseUrl, key, urlFrom, keyFrom };
}

// Safe-to-print description of where the router config came from. Never includes the key.
export function describeRouter(r) {
    return `url from ${r.urlFrom}, key ${r.keyFrom === 'none' ? 'MISSING' : `set (${r.keyFrom})`}${r.reason ? `; ${r.reason}` : ""}`;
}

// ── waiting for 9router ───────────────────────────────────────────────────
// One failed probe used to cost the whole hour, which meant a boot or a provider
// blip silently skipped a cycle (#65). Backoff is bounded so the lock is held for
// minutes, not for the hour.
export function routerWaitDelays({ windowMs = 600_000, firstMs = 15_000, maxMs = 120_000 } = {}) {
    const out = [];
    let total = 0;
    let d = firstMs;
    while (d > 0 && total + d <= windowMs) {
        out.push(d);
        total += d;
        d = Math.min(d * 2, maxMs);
    }
    return out;
}
