// Router health with a reason (not a boolean) and a per-machine circuit breaker (.github#499): on 2026-12-01 the
// dispatcher kept launching into a route that answered a 5-token probe but stalled real requests.
// State lives in IMPS_HOME/circuit.json. Kill switch: IMPS_CIRCUIT=0.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { PROBE_MAX_TOKENS } from './router-config.mjs';
import { machineModel } from './job-model.mjs';

export const CIRCUIT_THRESHOLD = 3;
export const CIRCUIT_BASE_MS = 15 * 60_000;
export const CIRCUIT_MAX_MS = 60 * 60_000;
// Ledger `infra` kinds that mean the model route itself stalled (not a model-switch park or a GitHub blip).
export const STALL_KINDS = new Set(['router-stall', 'silent-timeout', 'transport', 'api-error']);
// A mid-run model switch (nemotron-3-ultra -> nano-omni) aborts the run too (.github#538): it counts toward the breaker,
// and the circuit then stays shut until a probe is served by the model the runs started on. Kill switch: IMPS_CIRCUIT_SWITCH=0.
export const SWITCH_KIND = 'model-switch';
export const switchBreakerOn = (env = process.env) => env.IMPS_CIRCUIT_SWITCH !== '0';
export const circuitKinds = (env = process.env) => (switchBreakerOn(env) ? new Set([...STALL_KINDS, SWITCH_KIND]) : STALL_KINDS);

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
export async function routerHealth({ baseUrl, key, model = machineModel(), timeoutMs = 60_000, fetchImpl = fetch, now = Date.now } = {}) {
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
            body: JSON.stringify({ model, max_tokens: PROBE_MAX_TOKENS, stream: false, messages: [{ role: 'user', content: 'Reply with the word ok.' }] }),
        });
        const reason = probeReason({ status: r.status });
        let served = null;
        try { const j = reason === 'ok' && typeof r.json === 'function' ? await r.json() : null; served = typeof j?.model === 'string' ? j.model.slice(0, 120) : null; } catch { /* no model id */ }
        return { ok: reason === 'ok', reason, status: r.status, latencyMs: now() - t0, health, ...(served ? { served } : {}) };
    } catch (e) {
        return { ok: false, reason: probeReason({ error: e }), status: null, latencyMs: now() - t0, health };
    }
}

/** Consecutive stall rows at the newest end of this machine's finished runs (ledger order by startedAt). */
export function trailingStalls(rows = [], machine = null, { kinds = STALL_KINDS, since = null } = {}) {
    const after = Date.parse(since || '') || 0; // a confirmed served-model probe resets the streak
    const done = rows.filter((r) => r && r.endedAt && r.startedAt && Date.parse(r.startedAt) > after && (!machine || !r.machine || r.machine === machine))
        .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    const out = [];
    for (const r of done) {
        if (kinds.has(r.infra)) out.push(r);
        else break;
    }
    return out;
}

/**
 * Next circuit state. prev = { open, openUntil, level, trippedOn }. Opens when `threshold` trailing stalls exist and
 * the newest of them was not already counted (trippedOn); each re-open within 2 h of the last doubles the window.
 * A finished non-stall run closes it and resets the level.
 */
export function nextCircuit({ rows = [], prev = {}, now = Date.now(), machine = null, threshold = CIRCUIT_THRESHOLD, baseMs = CIRCUIT_BASE_MS, maxMs = CIRCUIT_MAX_MS, kinds = STALL_KINDS } = {}) {
    if (prev.switch && kinds.has(SWITCH_KIND) && !(prev.open && Date.parse(prev.openUntil) > now)) return { ...prev, open: false }; // confirmSwitch decides
    const stalls = trailingStalls(rows, machine, { kinds, since: prev.probeOkAt });
    const level0 = Number(prev.level) || 0;
    if (!stalls.length) return { open: false, openUntil: null, level: 0, consecutive: 0, trippedOn: prev.trippedOn || null, reason: null };
    const newest = stalls[0].id || stalls[0].startedAt;
    const stillOpen = prev.open && Date.parse(prev.openUntil) > now;
    if (stalls.length >= threshold && newest !== prev.trippedOn && !stillOpen) {
        const recentlyOpen = prev.openUntil && now - Date.parse(prev.openUntil) < 2 * 3600_000;
        const level = recentlyOpen ? level0 + 1 : 0;
        const ms = Math.min(maxMs, baseMs * 2 ** level);
        const sw = switchInfo(stalls[0]);
        const reason = sw ? `router-switch streak: ${stalls.length} aborts (${sw.pinned} -> ${sw.lastServed})` : `${stalls.length} consecutive router stalls (${[...new Set(stalls.slice(0, threshold).map((r) => r.infra))].join(', ')})`;
        return { open: true, openUntil: new Date(now + ms).toISOString(), level, consecutive: stalls.length, trippedOn: newest, reason, ...(sw ? { switch: sw } : {}), ...(prev.probeOkAt ? { probeOkAt: prev.probeOkAt } : {}) };
    }
    return { open: Boolean(stillOpen), openUntil: stillOpen ? prev.openUntil : (prev.openUntil || null), level: level0, consecutive: stalls.length, trippedOn: prev.trippedOn || null, reason: stillOpen ? prev.reason : null, ...(stillOpen && prev.switch ? { switch: prev.switch } : {}), ...(prev.probeOkAt ? { probeOkAt: prev.probeOkAt } : {}) };
}

/** { pinned, lastServed } from a model-switch row: the model the run started on and the one it was switched to. */
function switchInfo(row) {
    if (row?.infra !== SWITCH_KIND) return null;
    const m = row.metrics?.modelSwitch?.length ? row.metrics.modelSwitch : row.metrics?.served || [];
    return { pinned: m[0] || 'unknown', lastServed: m.at(-1) || 'unknown' };
}

/**
 * After a router-switch trip, the window ending is not enough: the next claim waits for a probe served by the
 * pinned model. A match closes the circuit and resets the streak (probeOkAt); anything else re-opens it for the
 * next, doubled window. probe = routerHealth() result ({ ok, served }).
 */
export function confirmSwitch(state = {}, probe = null, { now = Date.now(), baseMs = CIRCUIT_BASE_MS, maxMs = CIRCUIT_MAX_MS } = {}) {
    if (!state.switch || (state.open && Date.parse(state.openUntil) > now)) return state;
    const served = probe?.ok ? probe.served || null : null;
    const id = (m) => String(m || '').toLowerCase().replace(/:free$/, '');
    const { switch: _done, ...rest } = state;
    if (served && id(served) === id(state.switch.pinned)) return { ...rest, open: false, consecutive: 0, reason: null, probeOkAt: new Date(now).toISOString() };
    // A healthy router that names no model can't confirm either way: close, but keep the streak, so one more switch re-trips.
    if (probe?.ok && !served) return { ...rest, open: false, reason: null };
    const level = (Number(state.level) || 0) + 1;
    return { ...state, open: true, level, openUntil: new Date(now + Math.min(maxMs, baseMs * 2 ** level)).toISOString(),
        switch: { ...state.switch, lastServed: served || state.switch.lastServed },
        reason: `router-switch streak: probe served ${served || (probe?.reason ?? 'nothing')}, not ${state.switch.pinned}` };
}

/**
 * Machines sharing a router trip together. A newly set window is made up to a quarter longer, at random, so they do
 * not all probe it again in the same second. A window already set is left as it is.
 */
export function spreadOpen(next, prev = {}, { now = Date.now(), rand = Math.random } = {}) {
    const until = Date.parse(next.openUntil);
    if (!next.open || next.openUntil === prev.openUntil || !(until > now)) return next;
    return { ...next, openUntil: new Date(until + Math.floor((until - now) * 0.25 * rand())).toISOString() };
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
