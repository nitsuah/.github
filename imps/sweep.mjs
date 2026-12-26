// PR sweep ticks and salvaged drafts: when a sweep is due or repeated, and which failed runs become draft PRs.
// Pure.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.

// fix-sweep runs on every tick (5-minute label-watch included) and a PR with nothing to fix answers
// `clean` each time, which buried real events. Log `clean` once, then only when the result changes.
export function sweepIsRepeat(events, pr, result) {
    if (result !== 'clean') return false;
    const last = [...events].reverse().find((e) => e && e.event === 'fix-sweep' && e.pr === pr);
    return !!last && last.result === 'clean';
}

// ── sweep ticks ───────────────────────────────────────────────────────────
/** Whether a label-watch tick that cannot run a cycle runs the PR sweeps instead (default on). */
/**
 * A second bugbot sweep at the end of the main cycle, after the imps ran. The first sweep runs at the start of each
 * cycle, so a PR pushed or answered just after it waited about an hour. The tail sweep runs only if the first one is
 * at least `minGapMin` old, so a short idle cycle doesn't sweep twice in a row. Kill switch: IMPS_BUGBOT_TAIL=0. Pure.
 */
export function tailSweepDue({ env = process.env, lastSweepAt = 0, now = Date.now(), minGapMin = 10 } = {}) {
    const v = String(env.IMPS_BUGBOT_TAIL ?? '').trim().toLowerCase();
    if (v === '0' || v === 'false' || env.IMPS_BUGBOT === '0') return { ok: false, reason: 'off' };
    if (!lastSweepAt) return { ok: false, reason: 'no first sweep this cycle' };
    const gap = (now - lastSweepAt) / 60000;
    if (gap < minGapMin) return { ok: false, reason: `first sweep ${gap.toFixed(1)} min ago (< ${minGapMin})` };
    return { ok: true, reason: `first sweep ${Math.round(gap)} min ago` };
}

/** Run `fn` over `items` in order, at most `limit` at a time. One rejection never stops the others; resolves when all settled. */
export async function eachLimit(items, limit, fn) {
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const item = items[next++];
            try { await fn(item); } catch { /* the caller logs inside fn */ }
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(Number(limit) || 1, items.length)) }, worker));
}

/**
 * Keep a review sweep going while a long fix round runs. One 20-minute fix round left every other stalled PR without a
 * backup review for 50 minutes (2026-12-25). `review` must leave the PRs `fix` works on alone. Returns the review count.
 */
export async function reviewWhile(fix, review, { graceMs = 20_000, everyMs = 5 * 60_000 } = {}) {
    let running = true;
    const done = fix().finally(() => { running = false; });
    const settled = done.catch(() => {});
    const pause = (ms) => new Promise((r) => { const t = setTimeout(r, ms); settled.then(() => { clearTimeout(t); r(); }); });
    let reviews = 0;
    await pause(graceMs);
    while (running) {
        await review();
        reviews += 1;
        if (running) await pause(everyMs);
    }
    await done;
    return reviews;
}

export function sweepTickOn(config = {}, env = process.env) {
    const v = String(env.IMPS_SWEEP_TICK ?? '').trim().toLowerCase();
    if (v === '0' || v === 'false') return false;
    return config.sweepTick !== false;
}

/**
 * Should a sweep tick run a fix round check on this PR? Yes when the sweep has never looked, when the PR changed
 * since (a push, review or comment bumps updatedAt), or when the last look is older than `recheckMs` (a red or
 * finished CI run does not bump updatedAt). Pure.
 */
export function sweepDue({ updatedAt = null, seen = null, now = Date.now(), recheckMs = 15 * 60_000 } = {}) {
    if (!seen || !seen.at) return true;
    if (updatedAt && updatedAt !== seen.updatedAt) return true;
    const last = Date.parse(seen.at);
    return !Number.isFinite(last) || now - last >= recheckMs;
}
// ── salvage ───────────────────────────────────────────────────────────────
// Pipeline study 2026-12-01: 99 of 234 gate failures were "tests exit N" on committed, in-scope work (median 45
// turns of model time each), and all of it was thrown away. Such a run is kept as a draft PR instead; the fix
// sweep finishes it from the gate output and CI. Only test/lint exits qualify: no-commit, dirty, oversized,
// out-of-scope, denied, high-risk, trailer and served-model failures never become PRs.
export const SALVAGE_LABEL = 'imp:salvage';
export function salvageEligible(gate) {
    if (!gate || gate.pass || !Array.isArray(gate.reasons) || !gate.reasons.length) return false;
    if (!Array.isArray(gate.files) || !gate.files.length) return false;
    return gate.reasons.every((x) => /^(tests|lint) exit \d+$/.test(String(x)));
}

/** The fix-round item for a salvaged draft whose latest gate still fails; null otherwise. Pure. */
export function salvageGateItem(row) {
    if (row?.salvaged !== true || !row.gate || row.gate.pass) return null;
    const tail = [row.gate.testTail, row.gate.lintTail].filter(Boolean).join('\n\n').slice(-3000);
    return { kind: 'ci', id: 'ci:imp-gate', author: 'ci', text: `The runner's gate fails on this branch: ${(row.gate.reasons || []).join('; ')}. Make the brief's test and lint commands pass.${tail ? `\n\n${tail}` : ''}` };
}
