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
//   review   bugbot blocking open PRs, or erroring
//   human    PRs waiting on the owner (needs-human / changes requested)
//   vuln     vuln train stale while items are open
//
// Thresholds are the ones that separated good and bad days in the all-time
// ledger (2026-10-22 .. 2026-11-29): see WARLOCK.md "Reading the status line".

export const WINDOW_MS = 6 * 3600_000;

const ts = (x) => Date.parse(x);
const within = (e, now, ms) => Number.isFinite(ts(e?.at)) && now - ts(e.at) <= ms;
const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);

/** The most common failure reason in a set of dispatch events, e.g. "no commits". */
function topReason(events) {
    const n = {};
    for (const e of events) for (const r of Array.isArray(e.reasons) && e.reasons.length ? e.reasons : [e.reason || e.event]) {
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
 * @param {number}   [i.needYou] imp PRs waiting on the owner
 * @returns {{stage:string, severity:number, evidence:string, action:string}[]} worst first, at most 2
 */
export function findBottlenecks({ events = [], runs = [], bugbot = null, vuln = null, needYou = 0, now = Date.now(), windowMs = WINDOW_MS } = {}) {
    const ev = events.filter((e) => within(e, now, windowMs));
    const out = [];
    const add = (stage, severity, evidence, action) => out.push({ stage, severity, evidence, action });

    // supply: the warlock is up but has nothing to pick.
    const cycles = ev.filter((e) => e.event === 'cycle');
    const empty = cycles.filter((e) => !(Number(e.queued) > 0)).length;
    if (cycles.length >= 4 && empty / cycles.length >= 0.8) {
        add('supply', empty === cycles.length ? 2 : 1, `queue empty ${empty}/${cycles.length} cycles`, 'brief imp:needs-brief / imp:failed issues');
    }

    // Finished runs in the window, from the ledger.
    const rs = runs.filter((r) => Number.isFinite(ts(r.startedAt)) && now - ts(r.startedAt) <= windowMs && r.endedAt);
    const infra = ev.filter((e) => e.event === 'infra-fail' || e.event === 'infra-giveup');
    const attempts = rs.length + infra.filter((e) => e.event === 'infra-fail').length;
    if (attempts >= 4) {
        const share = infra.filter((e) => e.event === 'infra-fail').length / attempts;
        if (share >= 0.3) {
            const tr = topReason(infra);
            add('router', share >= 0.5 ? 3 : 2, `${pct(share * attempts, attempts)}% infra-fail${tr ? ` (${tr[0]})` : ''}`, 'check 9router / provider; floatConcurrency is already shedding burst');
        }
    }

    // model: a run that changed served model part-way (models.length > 1) or got <synthetic>.
    const checked = rs.filter((r) => Array.isArray(r.servedCheck?.models) && r.servedCheck.models.length);
    const mixed = checked.filter((r) => r.servedCheck.models.length > 1 || r.servedCheck.models.some((m) => /synthetic/.test(m)));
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

    // review: bugbot holding PRs or failing.
    if (bugbot) {
        const blocked = (bugbot.blocked || []).length;
        if (bugbot.errorsLastHour >= 3) add('review', 2, `bugbot ${bugbot.errorsLastHour} errors/h`, 'check ~/.imps/bugbot.jsonl errors');
        else if (blocked >= 3) add('review', 1, `bugbot blocking ${blocked} PRs`, 'answer or fix the blocking threads');
    }

    // human: PRs only the owner can move.
    if (needYou >= 2) add('human', needYou >= 4 ? 2 : 1, `${needYou} PRs need you`, 'review needs-human / risk:high PRs');

    // vuln: train not ticking while work is open.
    if (vuln && (vuln.open || 0) > 0 && vuln.lastTick?.t && now - ts(vuln.lastTick.t) > 2 * 3600_000) {
        add('vuln', 1, `train idle ${Math.round((now - ts(vuln.lastTick.t)) / 3600_000)}h with ${vuln.open} open`, 'run vuln/train.mjs');
    }

    return out.sort((a, b) => b.severity - a.severity).slice(0, 2);
}
