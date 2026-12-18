// The one place the kit runs `gh pr merge`. Merging needs the `merge` role (roles.mjs); on any other machine or loop the
// PR is only labelled `imps:merge-ready`, and the machine with the merge role picks it up. Callers keep their own safety
// checks (review gate, head match, attribution body); this only decides who may press the button.
import { roleOn, homeConfig } from './roles.mjs';
export { mergedByAgentCommitBody } from './merge-attribution.mjs';

export const MERGE_READY_LABEL = 'imps:merge-ready';

/**
 * run(args) -> { code, out, err } is the caller's gh (so its own stale-head guard or retries still apply); `pr` is a number or URL.
 * Returns the merge's { code, out, err }, or { code: 1, deferred: true, err } when this machine lacks the merge role.
 */
export function mergePr({ run, repo, pr, headSha, body, deleteBranch = false, config = homeConfig(), env = process.env }) {
    if (!roleOn('merge', config, env)) {
        run(['label', 'create', MERGE_READY_LABEL, '-R', repo, '-c', '0e8a16', '-d', 'Ready to merge; the machine with the merge role merges it', '--force']);
        const r = run(['pr', 'edit', String(pr), '-R', repo, '--add-label', MERGE_READY_LABEL]);
        return { code: 1, out: '', deferred: true, err: `this machine has no merge role; ${r.code ? 'could not label' : 'labelled'} ${MERGE_READY_LABEL}` };
    }
    return run(['pr', 'merge', String(pr), '-R', repo, '--squash', ...(deleteBranch ? ['--delete-branch'] : []), '--match-head-commit', headSha, '--body', body]);
}
