// Router health with a reason (not a boolean) and a per-machine circuit breaker (.github#499).
// On 2026-12-01 the dispatcher kept launching three runs at a time into a route that answered a 5-token
// probe but stalled real requests, and requeued six parked issues at once into it. This module:
// - routerHealth(): probes 9router's GET /api/health and an authenticated POST /messages, and says why it failed
// - nextCircuit(): opens after N consecutive infra stalls on this machine and backs off 15 → 30 → 60 min
// State lives in IMPS_HOME/circuit.json. Kill switch: IMPS_CIRCUIT=0.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

export const CIRCUIT_THRESHOLD = 3;
export const CIRCUIT_BASE_MS = 15 * 60_000;
export const CIRCUIT_MAX_MS = 60 * 60_000;
// Ledger `infra` kinds that mean the model route itself stalled (not a model-switch park or a GitHub blip).
export const STALL_KINDS = new Set(['router-stall', 'silent-timeout', 'transport', 'api-error']);

/** Classify a probe outcome into a short, key-free reason. */
export function probeReason({ status = null, error = null } = {}) {
    if (error) {
        const msg = String(error.name || '') + ' ' + String(error.message || error.cause?.code || '');
        if (/abort|timeout/i.test(msg)) return 'timeout';
        if (/ECONNREFUSED/i.test(msg + (error.cause?.code || ''))) return 'refused';
        return 'network';
    }
    if (status == null) return 'unknown';
    if (status >= 200 && status < 300) return 'ok';
    if (status === 401 || status === 403) return 'auth';
    if (status === 429) return 'rate-limited';
    if (status >= 500) return `upstream-${status}`;
    return `http-${status}`;
}

/**
 * Probe the router. Returns { ok, reason, status, latencyMs, health } where health is the GET /api/health result
 * ('ok' | 'down' | 'absent' | 'skipped'). Never includes the key or a response body.
 */
export async function routerHealth({ baseUrl, key, model = 'MAX', timeoutMs = 60_000, fetchImpl = fetch, now = Date.now } = {}) {
    if (!key) return { ok: false, reason: 'no-key', status: null, latencyMs: 0, health: 'skipped' };
    const base = String(baseUrl || '').replace(/\/$/, '');
    let health = 'absent';
    try {
        const root = base.replace(/\/v1$/, '');
        const h = await fetchImpl(`${root}/api/health`, { signal: AbortSignal.timeout(Math.min(10_000, timeoutMs)) });
        health = h.ok ? 'ok' : h.status === 404 ? 'absent' : 'down';
    } catch (e) {
        health = probeReason({ error: e }) === 'refused' ? 'down' : 'absent';
    }
    const t0 = now();
    try {
        const r = await fetchImpl(`${base}/messages`, {
            method: 'POST',
            signal: AbortSignal.timeout(timeoutMs),
            headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
            body: JSON.stringify({ model, max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'Reply with the word ok.' }] }),
        });
        const reason = probeReason({ status: r.status });
        return { ok: reason === 'ok', reason, status: r.status, latencyMs: now() - t0, health };
    } catch (e) {
        return { ok: false, reason: probeReason({ error: e }), status: null, latencyMs: now() - t0, health };
    }
}

/** Consecutive stall rows at the newest end of this machine's finished runs (ledger order by startedAt). */
export function trailingStalls(rows = [], machine = null) {
    const done = rows.filter((r) => r && r.endedAt && r.startedAt && (!machine || !r.machine || r.machine === machine))
        .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    const out = [];
    for (const r of done) {
        if (STALL_KINDS.has(r.infra)) out.push(r);
        else break;
    }
    return out;
}

/**
 * Next circuit state. prev = { open, openUntil, level, trippedOn }. Opens when `threshold` trailing stalls exist and
 * the newest of them was not already counted (trippedOn); each re-open within 2 h of the last doubles the window.
 * A finished non-stall run closes it and resets the level.
 */
export function nextCircuit({ rows = [], prev = {}, now = Date.now(), machine = null, threshold = CIRCUIT_THRESHOLD, baseMs = CIRCUIT_BASE_MS, maxMs = CIRCUIT_MAX_MS } = {}) {
    const stalls = trailingStalls(rows, machine);
    const level0 = Number(prev.level) || 0;
    if (!stalls.length) {
        return { open: false, openUntil: null, level: 0, consecutive: 0, trippedOn: prev.trippedOn || null, reason: null };
    }
    const newest = stalls[0].id || stalls[0].startedAt;
    const stillOpen = prev.open && Date.parse(prev.openUntil) > now;
    if (stalls.length >= threshold && newest !== prev.trippedOn && !stillOpen) {
        const recentlyOpen = prev.openUntil && now - Date.parse(prev.openUntil) < 2 * 3600_000;
        const level = recentlyOpen ? level0 + 1 : 0;
        const ms = Math.min(maxMs, baseMs * 2 ** level);
        return { open: true, openUntil: new Date(now + ms).toISOString(), level, consecutive: stalls.length, trippedOn: newest, reason: `${stalls.length} consecutive router stalls (${[...new Set(stalls.slice(0, threshold).map((r) => r.infra))].join(', ')})` };
    }
    return { open: Boolean(stillOpen), openUntil: stillOpen ? prev.openUntil : (prev.openUntil || null), level: level0, consecutive: stalls.length, trippedOn: prev.trippedOn || null, reason: stillOpen ? prev.reason : null };
}

export function readCircuit(home) {
    try { return JSON.parse(readFileSync(join(home, 'circuit.json'), 'utf8')); } catch { return {}; }
}
export function writeCircuit(home, state) {
    const file = join(home, 'circuit.json');
    writeFileSync(file + '.tmp', JSON.stringify(state, null, 2));
    renameSync(file + '.tmp', file);
}

/** How many parked/failed issues may be released back to imp:ready in one cycle (IMPS_REQUEUE_CAP, default 2). */
export function requeueCap(env = process.env, config = {}) {
    const v = env.IMPS_REQUEUE_CAP ?? config.requeueCap;
    const n = Number(v);
    return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 2;
}
