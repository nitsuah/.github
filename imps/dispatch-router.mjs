// dispatch.mjs's view of the router: the health probe, the bounded wait for it, and the circuit breaker.
// `lastRouterHealth` and `circuit` are live bindings: only this module assigns them.
import { routerWaitDelays, resolveRouter } from './lib.mjs';
import { routerHealth, nextCircuit, confirmSwitch, spreadOpen, circuitKinds, readCircuit, writeCircuit } from './circuit.mjs';
import { HOME, HOME_CONFIG, dry, MACHINE, log } from './dispatch-ctx.mjs';
import { readLedger } from './dispatch-proc.mjs';

// ── 9router must be up ────────────────────────────────────────────────────
// Returns { ok, reason, status, latencyMs, health } (.github#499): a failed probe says why (timeout, refused,
// rate-limited, upstream-503, auth, no-key) and whether 9router's own GET /api/health answered.
export let lastRouterHealth = null;
export async function routerCheck() {
    const { baseUrl, key } = resolveRouter();
    lastRouterHealth = await routerHealth({ baseUrl, key }); // never probes keyless (or a refused anthropic.com config)
    return lastRouterHealth;
}
export async function routerUp() {
    return (await routerCheck()).ok;
}

// At boot, and after a provider blip, one failed probe used to cost the whole
// hour. Wait a bounded time instead — the lock is already held, so label-watch
// ticks skip rather than pile up behind it (#65).
export async function waitForRouter() {
    if (await routerUp()) return { up: true, attempts: 1, waitedMs: 0 };
    const delays = routerWaitDelays();
    let waited = 0;
    for (let i = 0; i < delays.length; i++) {
        const ms = Math.round(delays[i] * (1 - 0.3 * Math.random())); // jitter only shortens: the wait stays bounded
        await new Promise((r) => setTimeout(r, ms));
        waited += ms;
        if (await routerUp()) return { up: true, attempts: i + 2, waitedMs: waited };
    }
    return { up: false, attempts: delays.length + 1, waitedMs: waited };
}

// Circuit breaker (.github#499): after 3 consecutive router stalls on this machine, pick nothing for 15 → 30 → 60 min.
// Housekeeping, PR sweeps and the heartbeat still run. Kill switch: IMPS_CIRCUIT=0.
const circuitOn = process.env.IMPS_CIRCUIT !== '0' && HOME_CONFIG.circuit !== false;
export let circuit = { open: false };
export function refreshCircuit() {
    if (!circuitOn) return circuit;
    const prev = readCircuit(HOME);
    const next = spreadOpen(confirmSwitch(nextCircuit({ rows: readLedger(), prev, machine: MACHINE, kinds: circuitKinds() }), lastRouterHealth), prev);
    if (next.open && !prev.open) log({ event: 'circuit-open', until: next.openUntil, level: next.level, reason: next.reason });
    if (!next.open && prev.open) log({ event: 'circuit-close', consecutive: next.consecutive });
    if (JSON.stringify(next) !== JSON.stringify(prev) && !dry) {
        try { writeCircuit(HOME, next); } catch (e) { log({ event: 'circuit-write-error', error: String(e.message).slice(0, 200) }); }
    }
    circuit = next;
    return next;
}
