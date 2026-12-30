// Infrastructure failures: transient network and router errors, read retries, and rate-limit cooling.
// Pure; callers inject the command runner.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.

// The machine could not reach GitHub or the router (not a verdict on the issue or the imp).
export function isTransientNetworkError(text = '') {
    return /Could not resolve host|Failed to connect|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|dial tcp|connectex|i\/o timeout|error connecting to api\.github\.com|TLS handshake timeout|Connection timed out|Operation timed out|Network is unreachable|githubstatus\.com|HTTP 50[0-4]\b|requested URL returned error: 50[0-4]|\b50[0-4] (?:Bad Gateway|Service Unavailable|Gateway Time-?out)|ssh: connect to host \S+ port \d+: (Connection (refused|timed out)|Network is unreachable)/i.test(String(text));
}

// Only repeat commands whose semantics are read-only. gh api defaults to GET.
export function isReadOnlyGh(args = []) {
    const [cmd, sub] = args;
    if (cmd === 'api') {
        const methodAt = args.findIndex((x) => x === '-X' || x === '--method');
        const method = methodAt < 0 ? 'GET' : String(args[methodAt + 1] || '').toUpperCase();
        return method === 'GET' && !args.some((x) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(x));
    }
    if (cmd === 'search') return true;
    return (cmd === 'pr' && ['view', 'list', 'checks'].includes(sub)) || (cmd === 'issue' && ['view', 'list'].includes(sub));
}

// Run a gh command once, retrying only idempotent reads after a transient network failure.
export function runGhWithReadRetry(args, run, pause = () => {}) {
    let result = run(args);
    if (result.status && isReadOnlyGh(args) && isTransientNetworkError(result.stderr)) {
        pause();
        result = run(args);
    }
    return result;
}

// A run that ended before the imp did anything because the router or its upstream provider failed
// (stash#346: one turn, "API Error: upstream connection lost", then "no commits, tests not run").
// That is infrastructure, not a verdict on the issue, so it must not use up an attempt.
// Transport-level failure text from the CLI's stderr or final text: router/upstream rate limits, 5xx,
// connection resets, timeouts. Permanent request errors (400-404, prompt too long) are not infra.
const TRANSIENT = /\b(?:429|5\d\d)\b|overloaded|rate.?limit|too many requests|upstream|ECONN(?:RESET|REFUSED|ABORTED)|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|connection (?:error|lost|reset|refused)|time.?d? ?out|unavailable|retrying in/i;
const PERMANENT = /\b40[0-4]\b|prompt is too long|invalid.?request|context.?(?:length|window)|too many tokens/i;
export function transientText(text) {
    const t = String(text || '');
    return TRANSIENT.test(t) && !PERMANENT.test(t);
}

const QUOTA = /quota (?:has been )?(?:exceeded|exhausted|reached)|exceeded your (?:current )?quota|insufficient[_ ](?:quota|credits)|usage limit|credit balance|out of (?:credits|quota)|all accounts/i;
/** The CLI ended on the provider refusing for rate or quota (not on the model's own words about one). */
export function providerLimited(metrics) {
    const text = String(metrics?.finalText || '');
    if (!metrics?.isError || !/^(?:API Error|Claude (?:AI )?usage limit|You(?:'ve| have) (?:hit|reached) your)/i.test(text)) return false;
    if (/prompt is too long|context.?(?:length|window)/i.test(text)) return false;
    return isRateLimitError(text) || /\b402\b|hit your|reached your/i.test(text);
}

export function isApiInfraError(metrics) {
    return Boolean(infraKind(metrics));
}

// Why a run counts as infrastructure, or null. Widened after the 2026-12-01 outage, where runs that the router
// never answered were killed at 15 min with empty finalText and posted as brief failures (.github#499/#500):
// - 'api-error': the CLI ended on a transient "API Error:" (upstream, 429/5xx, timeout) before any tool use
// - 'router-stall': the watchdog stopped a run before its first edit (no reply / no event)
// - 'silent-timeout': killed or exited with no tool use and no served model (the router never answered)
// - 'transport': at most one tool turn, no edit, and the CLI's stderr shows 429/5xx/connection errors
export function infraKind(metrics) {
    if (!metrics) return null;
    const noEdit = metrics.firstEditTurn == null;
    if (metrics.end === 'main-red') return 'main-red'; // the repo's own tests fail before the imp starts
    if (metrics.end === 'router-stall') return noEdit ? 'router-stall' : null;
    if (noEdit && providerLimited(metrics)) return 'api-error'; // a 429 after twenty reads is still the provider's
    const text = String(metrics.finalText || '');
    const killed = metrics.end === 'killed-timeout' || metrics.end === 'no-result' || /^exit-\d+$/.test(String(metrics.end || ''));
    if (metrics.isError && !(metrics.toolTurns > 0)) {
        // Permanent request errors win over any transient-sounding text ("... try again with a shorter prompt").
        if (/\b40[0-4]\b|prompt is too long|invalid.?request|context.?(?:length|window)|too many tokens/i.test(text)) return null;
        if (/^API Error:/i.test(text) && /upstream|connection|overloaded|\b(?:429|5\d\d)\b|time.?d? ?out|rate.?limit|unavailable|ECONN|hang up|try again/i.test(text)) return 'api-error';
        if (killed && !(metrics.served || []).length) return 'silent-timeout';
    }
    if (killed && noEdit && !(metrics.toolTurns > 1) && transientText(metrics.stderrTail)) return 'transport';
    return null;
}

// How many infra-flagged runs this issue had since `sinceMs`: caps the free retries so a router that keeps
// failing cannot re-queue one issue every cycle and spend the shared daily budget.
export const INFRA_RETRY_CAP = 3;

// A router model switch is not the brief's attempt (.github#538): the circuit breaker backs off for it instead.
export function infraRuns(rows = [], repo, issue, sinceMs = 0, env = process.env) {
    const skip = env.IMPS_CIRCUIT_SWITCH !== '0' ? 'model-switch' : null;
    return rows.filter((r) => r.repo === repo && Number(r.issue) === Number(issue) && r.infra && r.infra !== skip && Date.parse(r.startedAt) >= sinceMs).length;
}

// 6-hour window for infra cooling (rate limits, router outages).
export const INFRA_COOLDOWN_MS = 6 * 3600_000;

// Posted once per issue when a rate limit uses up the infra retry cap.
export const RATE_LIMIT_MARK = '<!-- imp-rate-limit -->';

// "Cooling": INFRA_RETRY_CAP or more infra runs inside the window and the latest one ended on a rate limit.
// or on GitHub refusing the publish (its finalText is the model's successful reply, so the kind says it).
// Other router errors are not held back, so a human re-queue after an outage is picked up at once.
export function infraCooling(rows = [], repo, issue, now = Date.now()) {
    const since = now - INFRA_COOLDOWN_MS;
    if (infraRuns(rows, repo, issue, since) < INFRA_RETRY_CAP) return false;
    const latest = rows.filter((r) => r.repo === repo && Number(r.issue) === Number(issue) && r.infra && Date.parse(r.startedAt) >= since)
        .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
    return latest.infra === 'github' || isRateLimitError(latest.metrics?.finalText);
}

/**
 * Detects whether an infra error text indicates a 429/rate limit from the router.
 * Decides between the rate-limit cooldown and imp:failed.
 * @param {string} text - error text from metrics.finalText
 * @returns {boolean}
 */
export function isRateLimitError(text) {
    if (!text) return false;
    const t = String(text);
    // Retry-After alone is not enough (a 503 can carry it). The router can also wrap a 429 inside a 503.
    return /\b429\b|rate.?limit|too many requests/i.test(t) || QUOTA.test(t);
}
