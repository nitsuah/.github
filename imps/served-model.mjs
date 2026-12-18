// Served-model identity guard (.github#258). The router answers with the model that actually
// served a request; if that is a different model FAMILY than the one we expect, the run must not
// start (hard fail, issue back on imp:ready, no attempt consumed).
//
// Where the served id lives is not confirmed against the real 9router yet, so both places are
// accepted: the response body `model` field, else an `x-served-model` / `x-model` header.
// Never logs or returns prompts, keys or response content: only the two model ids.

export const SERVED_MODEL_HEADERS = ['x-served-model', 'x-model'];
export const MODEL_MISMATCH_MARK = 'served model mismatch';
// The Claude CLI puts this in `model` on messages it writes itself (an "API Error: 503 …" turn).
// No model served those, so they are not evidence either way (.github#421).
export const SYNTHETIC_MODEL = '<synthetic>';

function headerValue(headers, name) {
    if (!headers) return '';
    if (typeof headers.get === 'function') return String(headers.get(name) || '').trim();
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
    return key ? String(headers[key] || '').trim() : '';
}

/** Served model id from the response body `model` field, else an x-served-model / x-model header. */
export function servedModelId({ body, headers } = {}) {
    const fromBody = body && typeof body === 'object' && typeof body.model === 'string' ? body.model.trim() : '';
    if (fromBody) return { id: fromBody, source: 'body' };
    for (const name of SERVED_MODEL_HEADERS) {
        const v = headerValue(headers, name);
        if (v) return { id: v, source: `header:${name}` };
    }
    return { id: '', source: 'none' };
}

/**
 * Model family of an id: lowercase, provider prefix ("cc/", "openrouter/x/") dropped, then the first
 * alphabetic token. "glm-4.7-flash" -> "glm", "nvidia/Nemotron-3-super" -> "nemotron",
 * "claude-sonnet-4-5-20250929" -> "claude".
 */
export function modelFamily(id) {
    const last = String(id || '').trim().toLowerCase().split('/').pop();
    return (last.match(/^[a-z]+/) || [''])[0];
}

/** Families the run may be served by: config.expectedModelFamilies, else IMPS_EXPECT_MODEL_FAMILY (comma list). */
export function expectedFamilies(config = {}, env = {}) {
    const raw = Array.isArray(config.expectedModelFamilies) ? config.expectedModelFamilies : String(env.IMPS_EXPECT_MODEL_FAMILY || '').split(',');
    return raw.map((f) => modelFamily(f)).filter(Boolean);
}

/**
 * Compare a served id with the expected families. Only a known served id from a different family
 * is a mismatch; no expectation or no served id cannot be judged and is reported, not failed.
 */
export function checkServedModel({ served, expected = [] } = {}) {
    const families = expected.map(modelFamily).filter(Boolean);
    const id = String(served || '').trim();
    if (!families.length) return { ok: true, verdict: 'no-expectation', served: id };
    if (!id) return { ok: true, verdict: 'unknown-served', served: '', expected: families };
    const family = modelFamily(id);
    if (families.includes(family)) return { ok: true, verdict: 'match', served: id, family };
    return { ok: false, verdict: 'mismatch', served: id, family, expected: families };
}

/**
 * One minimal, bounded completion through the router (same OpenAI-format endpoint as chat()).
 * Returns { ok, verdict, served, source, ... }; a network or HTTP failure is verdict 'unreachable',
 * which is not a mismatch (the normal run reports router trouble itself).
 */
export async function probeServedModel({ baseUrl, key, model = 'MAX', expected = [], fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
    let res;
    let body = {};
    try {
        res = await fetchImpl(`${String(baseUrl).replace(/\/$/, '')}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key || ''}` },
            body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ok' }], max_tokens: 1, stream: false }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        body = await res.json().catch(() => ({}));
    } catch (e) {
        return { ok: true, verdict: 'unreachable', served: '', source: 'none', error: String(e.message || e).slice(0, 120) };
    }
    if (!res.ok) return { ok: true, verdict: 'unreachable', served: '', source: 'none', error: `http-${res.status}` };
    const { id, source } = servedModelId({ body, headers: res.headers });
    return { ...checkServedModel({ served: id, expected }), source, requested: model };
}

/** The line imp.mjs prints and dispatch.mjs matches, so the issue goes back to imp:ready. */
export function mismatchLine(r) {
    return `${MODEL_MISMATCH_MARK}: requested ${r.requested || '?'}, served ${r.served} (family ${r.family}), expected ${r.expected.join('/')}; run stopped before any attempt`;
}

/**
 * Post-run audit (.github#256): every model the router actually served during the run, checked
 * against the expected families. The pre-run probe sees one request; a run can fall through to
 * several models, so the run row records the whole list and the verdict. No expectation configured
 * means nothing to judge (ok, verdict 'no-expectation').
 * SYNTHETIC_MODEL is dropped: a run with nothing else is
 * 'unknown-served', and the gate's other checks still judge it.
 */
export function auditServed({ served = [], expected = [] } = {}) {
    const models = [...new Set((Array.isArray(served) ? served : [served]).map((s) => String(s || '').trim()).filter((s) => s && s !== SYNTHETIC_MODEL))];
    const families = expected.map(modelFamily).filter(Boolean);
    if (!families.length) return { ok: true, verdict: 'no-expectation', models };
    if (!models.length) return { ok: true, verdict: 'unknown-served', models, expected: families };
    const unexpected = models.filter((m) => !families.includes(modelFamily(m)));
    if (!unexpected.length) return { ok: true, verdict: 'match', models, expected: families };
    return { ok: false, verdict: 'mismatch', models, unexpected, expected: families };
}

/** The one gate reason / stderr line for a failed audit. */
export function auditLine(a) {
    return `${MODEL_MISMATCH_MARK}: served ${a.unexpected.join(', ')}, outside expected ${a.expected.join('/')}`;
}

/**
 * Whether the router changed the serving model part-way through a run: two or more distinct models
 * (e.g. the paid route then its `:free` twin), or a `<synthetic>` turn (an API error the CLI wrote
 * itself) next to a real one. `auditServed` compares families, so these read as a `match`, but the
 * ledger shows such runs pass the gate 0 to 13% of the time against 53% for a steady route
 * (imps/docs/archive/PIPELINE-REVIEW-2026-11-29.md). A failed gate on a switched run is the provider's failure,
 * not the brief's. Returns the distinct models when switched, else null.
 */
export function modelSwitched(served = []) {
    const all = [...new Set((Array.isArray(served) ? served : [served]).map((s) => String(s || '').trim()).filter(Boolean))];
    const real = all.filter((m) => m !== SYNTHETIC_MODEL);
    if (real.length > 1 || (real.length >= 1 && all.includes(SYNTHETIC_MODEL))) return all;
    return null;
}

/** A mid-run model switch is infrastructure-fatal only after edits have begun. */
export function shouldAbortModelSwitch({ edited = false, continuedAfterSwitch = false, transitioned = false } = {}) {
    return Boolean(edited && (!continuedAfterSwitch || transitioned));
}

/** Continued switches must reach the normal gate, which can safely runner-commit scoped edits. */
export function isModelSwitchInfrastructureFailure(metrics = {}) {
    return Boolean(modelSwitched(metrics.served) && !metrics.continuedAfterSwitch);
}

/**
 * A swap between approved models is fine at any point in a run (owner, 2026-12-02): the gate judges the work and
 * never trusts the model. Approved means every real model served so far is in an expected family. With no families
 * configured nothing is approved, and only a flapping router is tolerated. Kill switch: IMPS_SWITCH_TOLERATE=0.
 */
export function approvedSwap(served = [], expected = [], env = process.env) {
    return env.IMPS_SWITCH_TOLERATE !== '0' && auditServed({ served, expected }).verdict === 'match';
}

/**
 * Router flapping (.github#547): each of this machine's last `n` finished runs in the window switched models. Then
 * aborting on a switch produces nothing at all (12:00Z Dec 2: every run aborted 1.5-5 min in, both directions), so
 * runs keep going through switches and the gate, which never trusts the model, judges the work. Kill switch:
 * IMPS_SWITCH_TOLERATE=0.
 */
export function switchFlapping(rows = [], { now = Date.now(), n = 3, windowMs = 2 * 3600_000, env = process.env } = {}) {
    if (env.IMPS_SWITCH_TOLERATE === '0') return false;
    const recent = rows.filter((r) => r?.metrics && Date.parse(r.startedAt) >= now - windowMs).slice(-n);
    return recent.length >= n && recent.every((r) => r.infra === 'model-switch' || r.metrics.end === 'model-switched' || r.metrics.modelSwitch?.length > 0);
}
