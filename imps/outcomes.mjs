// Outcome-aware liveness (.github#499 follow-up). The off-machine watchdog only checks that the heartbeat moved,
// so on 2026-12-01 the loop was "alive" for hours while every run failed. The heartbeat now reports outcomes over
// a window and raises one `imps:stalled` notice when runs are being attempted but none succeed.
export const OUTCOME_HOURS = 6;
export const STALLED_MARK = '<!-- imps-heartbeat:stalled -->';
export const RECOVERED_MARK = '<!-- imps-heartbeat:recovered -->';

/** A run that produced something: a passing gate, a PR, or a merge. */
export function isSuccess(r = {}) {
    return Boolean(r.gate?.pass || r.pr || r.outcome === 'merged');
}

/** Counts over the last `hours`: attempted runs, successes, infra-flagged runs, and the latest success overall. */
export function outcomeWindow(rows = [], now = Date.now(), hours = OUTCOME_HOURS) {
    const since = now - hours * 3600_000;
    const recent = rows.filter((r) => r && r.startedAt && Date.parse(r.startedAt) >= since && !r.retriedBy);
    const lastSuccess = rows.filter(isSuccess).map((r) => r.endedAt || r.startedAt).filter(Boolean).sort().at(-1) || null;
    return {
        hours,
        attempted: recent.length,
        succeeded: recent.filter(isSuccess).length,
        infra: recent.filter((r) => r.infra).length,
        lastSuccessAt: lastSuccess,
    };
}

/** Stalled = at least `minAttempts` runs tried in the window and none succeeded. An idle machine is not stalled. */
export function isStalled(w, minAttempts = 2) {
    return Boolean(w && w.attempted >= minAttempts && w.succeeded === 0);
}

/** Which notice is owed given the newest marker among the issue's comments ('stalled' | 'recovered' | 'none'). */
export function noticeOwed(lastMarker, stalled) {
    if (stalled && lastMarker !== 'stalled') return 'stalled';
    if (!stalled && lastMarker === 'stalled') return 'recovered';
    return null;
}

/** The newest stalled/recovered marker in a list of comment bodies. */
export function lastNotice(bodies = []) {
    let last = 'none';
    for (const b of bodies) {
        if (String(b).includes(STALLED_MARK)) last = 'stalled';
        else if (String(b).includes(RECOVERED_MARK)) last = 'recovered';
    }
    return last;
}

export function circuitLine(c = {}) {
    if (!c || !c.open) return c?.consecutive ? `closed (${c.consecutive} trailing stall(s))` : 'closed';
    return `**open** until ${c.openUntil} (${c.reason || 'router stalls'}${c.switch?.lastServed ? `; last served ${c.switch.lastServed}` : ''})`;
}
