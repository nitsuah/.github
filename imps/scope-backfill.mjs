// One-time backfill for the deploy of the scope record (.github#829): `node imps/scope.mjs --backfill [--dry-run]`.
// Gives live ledger rows that started without one the record `run` would have made, from the brief file that run
// used, and never from the diff. Run by hand only: the gate and the fix round stay closed without a record.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { parseBrief } from './brief.mjs';
import { isPidAlive } from './claims.mjs';
import { briefSourceHash } from './queue.mjs';
import { acceptScope } from './scope.mjs';
import { rows, update } from './runner.mjs';

const DAY = 24 * 3600_000;
// Ends after which the dispatcher returns without ever gating the run.
const NEVER_GATED = new Set(['brief-broken', 'main-red', 'script-failed', 'spawn-failed']);

/** Why a row can still reach the gate or a fix round, or null when it cannot. */
export function liveState(r, all, { now = Date.now(), alive = isPidAlive } = {}) {
    if (r.pr) return !r.outcome || r.outcome === 'open' ? 'open PR' : null;
    // Without a PR, only a run from the last day that has no verdict yet.
    if (r.outcome || r.gate || r.retriedBy || !(now - Date.parse(r.startedAt) < DAY)) return null;
    if (!r.endedAt) return alive(r.pid) ? 'running' : null;
    const m = r.metrics || {};
    if (NEVER_GATED.has(m.end) || (m.end === 'script' && m.isError)) return null;
    // A later run on the same brief file means the dispatcher has moved on from this one.
    return all.some((o) => o.brief === r.brief && o.startedAt > r.startedAt) ? null : 'waiting for the gate';
}

// Dispatch rewrites a brief file on each pick, adding only a `kind: bug` line or the last attempt's output.
function sameBrief(text, sourceHash) {
    const t = text.replaceAll('\r\n', '\n').split('\n\n## Previous attempt failed\n')[0];
    return Boolean(sourceHash) && [t, t.replace(/^---\nkind: bug\n---\n/, ''), t.replace(/^---\nkind: bug\n/, '---\n')]
        .some((c) => briefSourceHash(c) === sourceHash);
}

/** { scope } for a row, or { why } it cannot be filled. */
export function scopeFor(r) {
    if (!r.brief || !existsSync(r.brief)) return { why: 'its brief file is gone' };
    if (!r.worktree || !existsSync(r.worktree)) return { why: 'its worktree is gone' };
    const text = readFileSync(r.brief, 'utf8');
    if (!(statSync(r.brief).mtimeMs <= Date.parse(r.startedAt)) && !sameBrief(text, r.sourceBriefHash))
        return { why: 'the brief file was rewritten after the run started and cannot be matched to the brief it was given' };
    const { meta } = parseBrief(text);
    if (meta.allowInvalid) return { why: meta.allowInvalid };
    // The same placeholders loadBrief fills, so the gate reads the same list.
    const allow = String(meta.allow || '').replaceAll('{wt}', r.worktree.replaceAll('\\', '/')).replaceAll('{issue}', meta.issue || '');
    return { scope: acceptScope(allow, r.brief) };
}

export function backfill({ dryRun = false, log = console.log } = {}) {
    const all = rows();
    const count = { [dryRun ? 'would fill' : 'filled']: 0, 'already recorded': 0, 'cannot fill': 0 };
    for (const r of all) {
        const state = liveState(r, all);
        if (!state) continue;
        const { scope, why } = r.scope ? {} : scopeFor(r);
        const result = r.scope ? 'already recorded' : why ? 'cannot fill' : dryRun ? 'would fill' : 'filled';
        // Re-checked under the ledger lock: a record written meanwhile is never replaced.
        if (result === 'filled') update(r.id, (current) => (current.scope ? {} : { scope }));
        count[result] += 1;
        log(`${r.id}  ${r.repo}#${r.issue}  (${state})  ${result}${why ? `: ${why}` : scope ? `: ${scope.paths.join(', ') || '(no allow list)'}` : ''}`);
    }
    log(`${dryRun ? 'dry run, nothing written: ' : ''}${Object.entries(count).map(([k, n]) => `${k} ${n}`).join(', ')}`);
    return count;
}
