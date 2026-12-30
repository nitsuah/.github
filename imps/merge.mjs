// The one place the kit runs `gh pr merge`. Merging needs the `merge` role (roles.mjs); on any other machine or loop the
// PR is only labelled `imps:merge-ready`, and the machine with the merge role picks it up. Callers keep their own safety
// checks (review gate, head match, attribution body); this only decides who may press the button.
import { roleOn, homeConfig } from './roles.mjs';
import { stopState } from './fleet-stop.mjs';
export { mergedByAgentCommitBody } from './merge-attribution.mjs';

export const MERGE_READY_LABEL = 'imps:merge-ready';
export const HOLD_LABEL = 'security-review'; // nothing in the kit merges a PR carrying it until it is removed

/** Why this PR must not be merged now, or null. A label list that cannot be read holds it too. */
export function holdReason({ run, repo, pr }) {
    const r = run(['pr', 'view', String(pr), '-R', repo, '--json', 'labels']);
    try {
        if (r.code) return 'held: could not read the PR labels';
        return (JSON.parse(r.out).labels || []).some((l) => l.name === HOLD_LABEL) ? `held by the ${HOLD_LABEL} label` : null;
    } catch {
        return 'held: could not read the PR labels';
    }
}

/**
 * run(args) -> { code, out, err } is the caller's gh (so its own stale-head guard or retries still apply); `pr` is a number or URL.
 * Returns the merge's { code, out, err }, or { code: 1, deferred: true, err } when this machine lacks the merge role.
 */
export function mergePr({ run, repo, pr, headSha, body, deleteBranch = false, config = homeConfig(), env = process.env }) {
    const stop = stopState({ run, config, env }); // fleet-stop.mjs: no merge while stopped, or while that cannot be read
    if (stop.stopped) return { code: 1, out: '', held: true, err: `fleet stopped (${stop.source}): ${stop.why}` };
    const held = holdReason({ run, repo, pr });
    if (held) return { code: 1, out: '', held: true, err: held };
    if (!roleOn('merge', config, env)) {
        run(['label', 'create', MERGE_READY_LABEL, '-R', repo, '-c', '0e8a16', '-d', 'Ready to merge; the machine with the merge role merges it', '--force']);
        const r = run(['pr', 'edit', String(pr), '-R', repo, '--add-label', MERGE_READY_LABEL]);
        return { code: 1, out: '', deferred: true, err: `this machine has no merge role; ${r.code ? 'could not label' : 'labelled'} ${MERGE_READY_LABEL}` };
    }
    return run(['pr', 'merge', String(pr), '-R', repo, '--squash', ...(deleteBranch ? ['--delete-branch'] : []), '--match-head-commit', headSha, '--body', body]);
}
