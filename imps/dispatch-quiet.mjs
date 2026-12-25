// Cycle-noise and cycle-length fixes for the dispatcher (.github#880): blocked-dep logs on a state change only,
// every sibling-script step has a time box and a duration record, and a cycle with 9router down still runs the
// steps that need no model. Pure on purpose (no dispatch-ctx import, so tests can load it): dispatch-sweeps.mjs binds
// it to the dispatcher's state, and dispatch-proc.mjs applies the step time box.
import { readFileSync, writeFileSync } from 'node:fs';
import { isGroomable } from './groom/groom-select.mjs';

const HOUR = 3600_000;
const readState = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')) || {}; } catch { return {}; } };

// A search hit's repo ref, from the tagged `repo` or the raw `repository`; null when it has neither. repoSlug(undefined) is
// `nitsuah/undefined`, which failed ~35 times per issue in the requeue sweep (2026-12-12 to 12-18): a row with no repo is skipped.
export const hitRepo = (hit = {}) => hit.repo || hit.repository?.name || hit.repository?.nameWithOwner || null;

// ── blocked-dep: one line when a brief becomes blocked or its blockers change, one reminder a day ──────────────────
/** Pure: should this blocked brief be logged now? `seen` is { sig, at } from the last time it was logged. */
export const blockedDue = (seen, sig, now = Date.now()) => !seen || seen.sig !== sig || !(now - Date.parse(seen.at) < 24 * HOUR);

/** Logs `blocked-dep` for a held brief only when due. State: `file` (~/.imps/blocked-dep.json; entries expire after a week). */
export function noteBlocked(issue, blockers, { file, now = Date.now(), emit = () => {}, dry = false } = {}) {
    const on = blockers.map((b) => `${b.owner ? b.owner + '/' : ''}${b.repo}#${b.number}`);
    let state = {};
    try { state = JSON.parse(readFileSync(file, 'utf8')) || {}; } catch { /* first time */ }
    const key = `${issue.repo}#${issue.number}`;
    const sig = on.join(',');
    if (!on.length) { // its blockers are gone: forget the note, so the feeder counts the issue as ready again
        if (!state[key]) return false;
        delete state[key];
        if (!dry) try { writeFileSync(file, JSON.stringify(state)); } catch { /* it expires by itself */ }
        return false;
    }
    if (!blockedDue(state[key], sig, now)) return false;
    emit({ event: 'blocked-dep', repo: issue.repo, number: issue.number, on });
    if (!dry) {
        state[key] = { sig, at: new Date(now).toISOString() };
        for (const [k, v] of Object.entries(state)) if (now - Date.parse(v.at) > 7 * 24 * HOUR) delete state[k];
        try { writeFileSync(file, JSON.stringify(state)); } catch { /* the log line is still out */ }
    }
    return true;
}

/** Keys (repo#number) of briefs held on an open dependency: a blocked brief is noted again daily, so an older entry is stale. Pure. */
export const blockedKeys = (state = {}, now = Date.now()) => new Set(Object.entries(state || {}).filter(([, v]) => now - Date.parse(v?.at) < 26 * HOUR).map(([k]) => k));

/**
 * How many queued rows ({ repo, number, labels }) an imp could really run: not held on a dependency (`file` is blocked-dep.json), and
 * without a label the dispatcher always skips (imp:split, epic, parked, ...). The dispatcher used to pass the feeder its whole queue, so
 * nine issues that could never run read as a full queue, and the feeder did not start once between 2026-12-18 and 12-25.
 */
export function runnableCount(rows, file) {
    const held = blockedKeys(readState(file));
    return rows.filter((i) => isGroomable({ labels: i.labels }).ok && !held.has(`${i.repo}#${i.number}`)).length;
}

// ── step time boxes ─────────────────────────────────────────────────────────────────────────────────────────────────
// Sibling scripts run by node() in dispatch-proc.mjs. `fix.mjs` runs a model round on the imp's PR and `imp.mjs` runs
// imps (no script): those are long by design and keep their own watchdogs. Everything else is bounded work and gets
// 20 minutes (IMPS_STEP_TIMEOUT_MS, or `stepTimeoutMs` in config.json), so one stuck felguard or groom cannot hold
// the cycle lock past the hour. A step over a minute logs `step-slow`, so the step that overruns is visible.
export const UNBOUNDED_STEPS = new Set(['fix.mjs']);
export function stepTimeoutMs(script, env = process.env, config = {}) {
    if (!script || UNBOUNDED_STEPS.has(script)) return 0;
    const n = Number(env.IMPS_STEP_TIMEOUT_MS ?? config.stepTimeoutMs ?? 20 * 60_000);
    return Number.isFinite(n) && n >= 0 ? n : 20 * 60_000;
}
export const SLOW_STEP_MS = 60_000;

/** Starts a step's time box on child `p`; `finish(code, out)` at close gives the result (code 124 when the box killed it) and logs slow steps. */
export function watchStep(p, { script, limit = 0, kill, emit = () => {}, now = Date.now }) {
    const t0 = now();
    let timedOut = false;
    const timer = limit ? setTimeout(() => { timedOut = true; kill(p); }, limit) : null;
    return {
        finish(code, out) {
            clearTimeout(timer);
            const ms = now() - t0;
            if (script && (timedOut || ms >= SLOW_STEP_MS)) emit({ event: timedOut ? 'step-timeout' : 'step-slow', step: script, ms, limitMs: limit });
            return { code: timedOut ? 124 : code, out: timedOut ? `${out}\n[timed out after ${limit} ms]` : out };
        },
    };
}

// ── 9router down: the steps that need no model still run ───────────────────────────────────────────────────────────
// Steps in cycle order. Each is [script, args, env switch that turns it off].
export const DEGRADED_STEPS = [
    ['demonguard.mjs', ['demonguard'], 'IMPS_DEMONGUARD'],
    ['felguard.mjs', ['felguard'], 'IMPS_FELGUARD'],
    ['lockfile-lane.mjs', ['lockfile-lane'], 'IMPS_LOCKFILE_LANE'],
    ['splitter.mjs', ['splitter'], 'IMPS_SPLIT'],
    ['groom-det.mjs', ['groom-det'], 'IMPS_GROOM'],
    ['merge-sweep.mjs', ['merge-sweep'], 'IMPS_MERGE_SWEEP'],
];
/** The steps to run now, given the environment. Pure. */
export const degradedSteps = (env = process.env) => DEGRADED_STEPS.filter(([, , sw]) => env[sw] !== '0');

/** Runs the model-free steps one at a time; a failing step is logged and the rest still run. Returns what ran. */
export async function runDegradedCycle({ node, dry = false, env = process.env, emit = () => {} } = {}) {
    if (dry || env.IMPS_DEGRADED === '0') return [];
    const ran = [];
    for (const [script, args] of degradedSteps(env)) {
        try {
            const r = await node(args, script);
            ran.push(`${args[0]}:${r.code}`);
            if (r.code) emit({ event: 'degraded-step-error', step: args[0], code: r.code, out: String(r.out || '').slice(-200) });
        } catch (e) { emit({ event: 'degraded-step-error', step: args[0], error: String(e.message).slice(0, 200) }); }
    }
    emit({ event: 'degraded-cycle', steps: ran });
    return ran;
}
