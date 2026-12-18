// Stacked PRs: a PR whose base is another PR's branch, e.g. a stack of small pure-move splits.

/**
 * A PR whose base is another PR's branch (a stack of pure-move splits) must not be squash-merged
 * into that branch: it would fold into the parent PR and push it past the size cap. Unknown base or
 * default branch fails open, as before. Kill switch: IMPS_UNJAM_STACK_GUARD=0.
 */
export function stackedOnBranch({ baseRef = '', defaultBranch = '', env = process.env } = {}) {
    if (env.IMPS_UNJAM_STACK_GUARD === '0') return false;
    return Boolean(baseRef && defaultBranch && baseRef !== defaultBranch);
}
