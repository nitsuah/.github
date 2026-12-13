// Deterministic "where is the pipeline slow right now" check. Pure: it reads the
// dispatch log, the run ledger and the bugbot/vuln summaries the status line
// already has, applies fixed thresholds, and names at most two stages with the
// evidence and the next move. No model calls, no network.
//
// Stages, in pipeline order:
//   supply   no briefed work: most recent cycles had an empty queue
//   router   provider/9router failures (infra-fail share of runs)
//   model    runs that fell back mid-run to another model (they almost never pass)
//   imp      gate failures dominate finished runs (top reason shown)
//   exhaust  runs killed by the turn / time cap, named by their top failure signature
//   review   bugbot blocking open PRs, or erroring
//   human    PRs waiting on the owner (needs-human / changes requested)
//   vuln     vuln train stale while items are open
//
// Thresholds are the ones that separated good and bad days in the all-time
// ledger (2026-10-22 .. 2026-11-29): see WARLOCK.md "Reading the status line".

import { KILLED, runSignature, SIG_FIX } from './run-signature.mjs';

export const WINDOW_MS = 6 * 3600_000;

const ts = (x) => Date.parse(x);
const within = (e, now, ms) => Number.isFinite(ts(e?.at)) && now - ts(e.at) <= ms;
const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);

/** The most common failure reason in a set of dispatch events, e.g. "no commits". */
function topReason(events) {
    const n = {};
    // An event with no recorded cause is skipped: its event name ("gate-fail") would only repeat the stage.
    for (const e of events) for (const r of Array.isArray(e.reasons) && e.reasons.length ? e.reasons : e.reason ? [e.reason] : []) {
        const k = String(r).replace(/\d{3,}/g, 'N').slice(0, 32);
        n[k] = (n[k] || 0) + 1;
    }
    return Object.entries(n).sort((a, b) => b[1] - a[1])[0] || null;
}

/**
 * @param {object} i
 * @param {object[]} i.events   dispatch.jsonl rows (any order)
 * @param {object[]} [i.runs]   runs.jsonl rows merged by id
 * @param {object}   [i.bugbot] bugbotSummary() result
 * @param {object}   [i.vuln]   vuln watch summary
 * @param {number}   [i.needYou] imp PRs plus vuln items waiting on the owner
 * @returns {{stage:string, severity:number, evidence:string, action:string}[]} worst first, at most 2
 */
export function findBottlenecks({ events = [], runs = [], bugbot = null, vuln = null, needYou = 0, now = Date.now(), windowMs = WINDOW_MS } = {}) {
    const ev = events.filter((e) => within(e, now, windowMs));
    const out = [];
    const add = (stage, severity, evidence, action) => out.push({ stage, severity, evidence, action });

    // supply: the warlock is up but has nothing to pick.
    const cycles = ev.filter((e) => e.event === 'cycle');
    // Only cycles that recorded a queue size count, so an older log line without `queued` can't read as empty.
    const sized = cycles.filter((e) => e.queued != null && Number.isFinite(Number(e.queued)));
    const empty = sized.filter((e) => Number(e.queued) === 0).length;
    if (sized.length >= 4 && empty / sized.length >= 0.8) {
        add('supply', empty === sized.length ? 2 : 1, `queue empty ${empty}/${sized.length} cycles`, 'brief imp:needs-brief / imp:failed issues');
    }

    // router down: cycles skipped because 9router never answered (Docker engine or container down).
    const down = ev.filter((e) => e.event === 'skip' && /9router not up/.test(String(e.reason || '')));
    if (down.length >= 2) {
        add('router', 3, `9router down: ${down.length} skipped cycles`, 'run `docker info`; if the engine errors restart Docker Desktop, then `docker compose up -d` in the 9router checkout');
    }

    // Finished runs in the window, from the ledger.
    const rs = runs.filter((r) => Number.isFinite(ts(r.startedAt)) && now - ts(r.startedAt) <= windowMs && r.endedAt);
    // A run that ends on the router logs infra-fail, or infra-giveup once its retry cap is hit: both are
    // provider failures. A run with a ledger row is counted once (its event names the same id).
    const infra = ev.filter((e) => e.event === 'infra-fail' || e.event === 'infra-giveup');
    const ledgerIds = new Set(rs.map((r) => r.id));
    const attempts = rs.length + infra.filter((e) => !e.id || !ledgerIds.has(e.id)).length;
    // Only check infra-share router if router isn't already down.
    if (down.length < 2 && attempts >= 4) {
        const share = Math.min(1, infra.length / attempts);
        if (share >= 0.3) {
            const tr = topReason(infra);
            add('router', share >= 0.5 ? 3 : 2, `${pct(share * attempts, attempts)}% infra-fail${tr ? ` (${tr[0]})` : ''}`, 'check 9router / provider; floatConcurrency is already shedding burst');
        }
    }

    // model: a run that changed served model part-way or got <synthetic>. A swap the runner tolerated (approved models, .github#555) is not a problem.
    const checked = rs.filter((r) => Array.isArray(r.servedCheck?.models) && r.servedCheck.models.length);
    const mixed = checked.filter((r) => (r.servedCheck.models.length > 1 && !r.metrics?.switchTolerated) || r.servedCheck.models.includes('<synthetic>'));
    if (checked.length >= 4 && mixed.length / checked.length >= 0.25) {
        add('model', 2, `${mixed.length}/${checked.length} runs switched model mid-run`, 'treat a mid-run model switch as infra and retry, not gate');
    }

    // imp: gate failures dominate.
    const gated = rs.filter((r) => r.gate);
    const failed = gated.filter((r) => !r.gate.pass);
    if (gated.length >= 4 && failed.length / gated.length >= 0.6) {
        const tr = topReason(ev.filter((e) => e.event === 'gate-fail'));
        add('imp', failed.length / gated.length >= 0.8 ? 2 : 1, `${failed.length}/${gated.length} gate-fail${tr ? ` (top: ${tr[0]})` : ''}`,
            tr && /no commits|tests not run/.test(tr[0]) ? 'tighten briefs: exact file + function + test' : 'read the gate reasons on imp:failed');
    }

    // exhaust: runs killed by the turn / time cap, named by their most common signature.
    const killed = rs.filter((r) => KILLED.has(r.metrics?.end));
    if (rs.length >= 4 && killed.length / rs.length >= 0.4) {
        const by = {};
        for (const r of killed) { const s = runSignature(r)?.sig; if (s) by[s] = (by[s] || 0) + 1; }
        const top = Object.entries(by).sort((a, b) => b[1] - a[1])[0];
        add('exhaust', killed.length / rs.length >= 0.6 ? 2 : 1, `${killed.length}/${rs.length} runs hit the cap${top ? ` (top: ${top[0]} ×${top[1]})` : ''}`,
            top ? SIG_FIX[top[0]] : 'read metrics.lastTools on the killed runs');
    }

    // review: bugbot holding PRs or failing.
    if (bugbot) {
        const blocked = (bugbot.blocked || []).length;
        if (bugbot.errorsLastHour >= 3) add('review', 2, `bugbot ${bugbot.errorsLastHour} errors/h`, 'check ~/.imps/bugbot.jsonl errors');
        else if (blocked >= 3) add('review', 1, `bugbot blocking ${blocked} PRs`, 'answer or fix the blocking threads');
    }

    // human: PRs only the owner can move.
    if (needYou >= 2) add('human', needYou >= 4 ? 2 : 1, `${needYou} items need you`, 'review needs-human / risk:high PRs and vuln attention items');

    // vuln: train not ticking while work is open.
    if (vuln && (vuln.open || 0) > 0 && vuln.lastTick?.t && now - ts(vuln.lastTick.t) > 2 * 3600_000) {
        add('vuln', 1, `train idle ${Math.round((now - ts(vuln.lastTick.t)) / 3600_000)}h with ${vuln.open} open`, 'run vuln/train.mjs');
    }

    return out.sort((a, b) => b.severity - a.severity).slice(0, 2);
}
