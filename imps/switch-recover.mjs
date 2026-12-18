// Recover from one mid-run router model switch inside the run (.github#547). 9router flaps between models
// (nano <-> ultra) and every switch used to end the run as infra and park the issue. Now the first switch gets
// one fresh run on whatever the router serves next, in the same claim and worktree, told what the cut-off run
// left behind; only a second switch parks. A failed gate on a switched run that committed nothing is infra too
// (kryptos#382 was scored gate-fail). Kill switch: IMPS_SWITCH_RECOVER=0 (both).
import { modelSwitched, isModelSwitchInfrastructureFailure } from './served-model.mjs';

// A failing `git diff --stat` must not cost the recovery run: the prompt just says nothing about leftovers.
const safeStat = (fn) => { try { return fn() || ''; } catch { return ''; } };

export const switchRecoverOn = (env = process.env) => env.IMPS_SWITCH_RECOVER !== '0';

/** A run the router cut short: aborted on a switch, or it switched before any edit and then stopped without one. */
export function switchRecoverable(m = {}) {
    if (m.end === 'model-switched') return true;
    return Boolean(m.continuedAfterSwitch && m.modelSwitch?.length && m.firstEditTurn == null && m.end === 'success');
}

/** The brief again, plus what the cut-off run left in the worktree, so the new model resumes instead of redoing. */
export function resumePrompt(prompt, { models = [], diffStat = '', aborted = true } = {}) {
    const left = String(diffStat || '').trim();
    const what = aborted ? 'was cut off because the model router switched models' : 'stopped without editing after the model router switched models';
    return `${prompt}\n\nNote: an earlier attempt at this brief ${what} (${models.join(' -> ') || 'unknown'}). `
        + (left ? `It left these uncommitted edits in the worktree:\n${left}\nRun \`git diff\` first, keep what is right, fix what is not, and finish the brief.` : 'It made no edits. Start the brief from the top.');
}

/**
 * Run once; on a recoverable switch, run once more with the resume prompt. `runOnce(prompt, attempt)` returns
 * runClaude metrics. The second run's metrics are the run's (its served list decides the gate's scoring), and
 * `switchRecovery` records the cut-off run so the ledger and heartbeat still show the switch.
 */
export async function runWithSwitchRecovery(runOnce, { prompt, diffStat = () => '', env = process.env, log = console.log } = {}) {
    const first = await runOnce(prompt, 0);
    if (!switchRecoverOn(env) || !switchRecoverable(first)) return first;
    const models = first.modelSwitch || first.served || [];
    log(`  router switched models (${models.join(' -> ')}); one more run on the served model, resuming from the worktree`);
    const second = await runOnce(resumePrompt(prompt, { models, diffStat: safeStat(diffStat), aborted: first.end === 'model-switched' }), 1);
    const note = { end: first.end, models, toolTurns: first.toolTurns ?? null, durationMs: first.durationMs ?? null };
    return { ...second, durationMs: (first.durationMs || 0) + (second.durationMs || 0), switchRecovery: note };
}

/**
 * A failed gate that is the router's fault: an aborted switch, or any switched run that committed nothing. A run
 * recovered in-run is judged by its second run only: that one ran on a steady model with the brief and the
 * worktree, so its "no commits" is a real result (scoring it infra would requeue the same brief forever).
 */
export function switchScoredInfra(row = {}, env = process.env) {
    if (!modelSwitched(row.metrics?.served)) return false;
    if (isModelSwitchInfrastructureFailure(row.metrics)) return true;
    return switchRecoverOn(env) && (row.gate?.reasons || []).includes('no commits');
}

/** Heartbeat row: what the router served on this machine's newest run, against what was requested. */
export function servedLine(rows = []) {
    const r = [...rows].reverse().find((x) => x.metrics?.served?.length || x.metrics?.switchRecovery);
    if (!r) return 'none yet';
    const served = r.metrics.served || [];
    const sw = r.metrics.switchRecovery?.models || (modelSwitched(served) ? served : null);
    return `\`${served.at(-1) || '?'}\`${r.model ? ` (requested \`${r.model}\`)` : ''}${sw ? `; switched ${sw.join(' → ')}${r.metrics.switchRecovery ? ', recovered in-run' : ''}` : ''} at ${r.startedAt || '?'}`;
}
