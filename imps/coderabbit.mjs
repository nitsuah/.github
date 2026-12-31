// What CodeRabbit's comments say about a commit: who CodeRabbit is, its rate-limit and clean-review notices.
// Moved out of bugbot-lib.mjs unchanged; bugbot-lib.mjs re-exports everything here. Pure, no I/O.

const CR_LOGIN = /^coderabbitai(\[bot\])?$/i;
export const isCodeRabbit = (login = '') => CR_LOGIN.test(String(login));

// CodeRabbit's own words when it will not review (free OSS quota, hourly chat limit, paused reviews).
export const CR_STALL_TEXT =
    /review(s)? rate limited|review limit reached|rate limit exceeded|used all free (oss )?reviews|rate limited by coderabbit|exceeded the limit for the number of|reviews? (are )?paused/i;

/** The text between one of CodeRabbit's own HTML comment markers, or '' when the block is not there. */
function crBlock(body, start, end) {
    const from = body.indexOf(start);
    const to = from < 0 ? -1 : body.indexOf(end, from + start.length);
    return to < 0 ? '' : body.slice(from + start.length, to);
}

/**
 * CodeRabbit edits its first summary comment in place, so a notice about a new head keeps the old
 * creation time. These read what the comment says about a commit, whenever it was written.
 */
export function crSkippedCommit(body = '', sha = '') {
    const block = crBlock(String(body), '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->',
        '<!-- end of auto-generated comment: rate limited by coderabbit.ai -->');
    return Boolean(sha) && new RegExp(`between [0-9a-f]{40} and ${sha}\\b`).test(block); // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- sha is the PR head SHA from the GitHub API (hex)
}

/** A clean incremental review posts no review object, only this: nothing actionable, and the commit it covered. */
export function crCleanCommit(body = '', sha = '') {
    const text = String(body);
    const status = crBlock(text, '<!-- recent_review_status_start -->', '<!-- recent_review_status_end -->');
    if (!sha || !/No actionable comments were generated/i.test(status)) return false;
    const covered = text.match(/<!-- final_review_risk_coverage:(\{[^}\n]*\}) -->/);
    if (!covered) return false;
    try {
        const c = JSON.parse(covered[1]);
        return c.kind === 'reviewed' && c.coveredCommitId === sha;
    } catch {
        return false;
    }
}
