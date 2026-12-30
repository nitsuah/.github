// Pure helpers for CI check evaluation and earned-trust auto-merge.
// No I/O (except callers that seed from gh). Tested in checks.test.mjs.
import { DEFAULTS } from './defaults.mjs';
import { RISK_LEVELS, maxRisk, riskClass } from './lib.mjs';

const PENDING = new Set(['PENDING', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED', 'EXPECTED']);
const GREEN = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL', 'pass', 'skipping']);

/**
 * Evaluate `gh pr checks --json name,state` (or equivalent) for merge readiness.
 * Every returned check must be finished and green. Empty list is not green yet
 * (checks often appear after the PR opens). Pending is never mergeable.
 * Non-required failing checks block merge — unlike `gh pr merge --auto`, which
 * only waits for branch-protection required checks (stash#305 lesson).
 *
 * @param {Array<{name?: string, state?: string}>} checks
 * @returns {{ green: boolean, reason?: string, pending: string[], bad: string[] }}
 */
export function evaluateChecks(checks = []) {
    if (!Array.isArray(checks) || !checks.length) {
        return { green: false, reason: 'has no checks yet', pending: [], bad: [] };
    }
    const pending = checks.filter((c) => PENDING.has(String(c.state || '').toUpperCase()) || PENDING.has(String(c.state || '')));
    if (pending.length) {
        return {
            green: false,
            reason: `still running (${pending.map((c) => c.name || '?').join(', ')})`,
            pending: pending.map((c) => c.name || '?'),
            bad: [],
        };
    }
    const stillBad = checks.filter((c) => {
        const s = String(c.state || '');
        return !GREEN.has(s) && !GREEN.has(s.toUpperCase());
    });
    if (stillBad.length) {
        return {
            green: false,
            reason: `not green (${stillBad.map((c) => `${c.name}:${c.state}`).join(', ')})`,
            pending: [],
            bad: stillBad.map((c) => `${c.name}:${c.state}`),
        };
    }
    return { green: true, pending: [], bad: [] };
}

/** One GraphQL `statusCheckRollup` context as a check. `job` and `run` are set only for Actions check runs. */
export function rollupCheck(node = {}) {
    if (node.__typename !== 'CheckRun') return { name: node.context, state: node.state };
    const wf = node.checkSuite?.workflowRun;
    return {
        name: node.name,
        state: node.status === 'COMPLETED' ? node.conclusion : node.status,
        ...(wf?.workflow?.id && wf.event && wf.databaseId && node.databaseId
            ? { job: JSON.stringify([wf.workflow.id, wf.event, node.name]), run: wf.databaseId, id: node.databaseId }
            : {}),
    };
}

/**
 * The GraphQL rollup lists every run on a commit, so a check that failed and then passed in a new run
 * (say `size` after `size:ok`) would stay red for good. Drop a failure only when the same job of the same
 * workflow and event passed in a later, separate run. Anything less certain stays: same-named jobs of
 * other workflows or of the same run, a later skip, and checks that are not Actions runs.
 */
export function dropSupersededRuns(checks = []) {
    return checks.filter((c) => {
        if (!c.job || GREEN.has(c.state) || PENDING.has(c.state)) return true;
        return !checks.some((later) => later.job === c.job && later.state === 'SUCCESS' && later.run !== c.run && later.id > c.id);
    });
}

/**
 * May the runner merge right now? The checks must describe the commit that is
 * actually at the head: a push after the poll invalidates the green result (#55).
 */
export function mergeReady({ headSha, pushedHead, reviewedSha, checks = [] } = {}) {
    if (!headSha) return { ok: false, reason: 'no head sha' };
    if (headSha !== pushedHead) return { ok: false, reason: 'head moved since the checks ran' };
    // The reviewer reads the PR head, which can differ from the worktree's: only the commit it read may merge.
    if (reviewedSha !== undefined && reviewedSha !== pushedHead) return { ok: false, reason: 'the review was of another commit' };
    const ev = evaluateChecks(checks);
    if (!ev.green) return { ok: false, reason: ev.reason };
    return { ok: true };
}

/**
 * Fingerprint a check list so we can require N consecutive identical green polls
 * before merging (late-starting workflows won't be skipped).
 */
export function checksFingerprint(checks = []) {
    return [...checks]
        .map((c) => `${c.name || '?'}:${String(c.state || '').toUpperCase()}`)
        .sort()
        .join('|');
}

/**
 * How many clean (gate pass + review approve + outcome merged) imp PRs this
 * repo has in the local ledger.
 */
export function cleanMergesForRepo(rows = [], repo) {
    return rows.filter(
        (r) =>
            r.repo === repo &&
            r.outcome === 'merged' &&
            r.gate?.pass &&
            (!r.review || (!r.review.error && r.review.verdict === 'approve')),
    ).length;
}

/**
 * Mark which merged imp PRs were later reverted.
 * A revert is a later merged PR whose title/body references `Reverts #N` /
 * `Revert "…"` matching the original, or an explicit `reverts` number list.
 *
 * @param {Array<{number:number, title?:string, body?:string, mergedAt?:string}>} mergedImps
 * @param {Array<{number:number, title?:string, body?:string, mergedAt?:string}>} [laterMerged]
 * @returns {Set<number>}
 */
export function revertedImpNumbers(mergedImps = [], laterMerged = mergedImps) {
    const reverted = new Set();
    const byNumber = new Map(mergedImps.map((p) => [p.number, p]));
    for (const p of laterMerged) {
        const text = `${p.title || ''}\n${p.body || ''}`;
        for (const m of text.matchAll(/\b[Rr]everts?\s+#(\d+)\b/g)) {
            const n = Number(m[1]);
            if (byNumber.has(n)) reverted.add(n);
        }
        // Classic GitHub revert title: Revert "original title"
        const revTitle = (p.title || '').match(/^Revert\s+["“](.+)["”]\s*$/i);
        if (revTitle) {
            for (const [n, orig] of byNumber) {
                if ((orig.title || '').trim() === revTitle[1].trim()) reverted.add(n);
            }
        }
    }
    return reverted;
}

/**
 * Count GitHub-seed trust: merged `imp` PRs whose checks were all green and
 * that were not later reverted. Pure: callers supply the PR list.
 *
 * @param {Array<{number:number, title?:string, body?:string, mergedAt?:string|null, checks?:Array<{name?:string,state?:string}>, labels?:string[]}>} prs
 * @returns {number}
 */
export function countGithubSeedTrust(prs = []) {
    const mergedImps = prs.filter((p) => p.mergedAt && (p.labels || []).some((l) => l === 'imp' || l?.name === 'imp'));
    const reverted = revertedImpNumbers(mergedImps, prs.filter((p) => p.mergedAt));
    let n = 0;
    for (const p of mergedImps) {
        if (reverted.has(p.number)) continue;
        const ev = evaluateChecks(p.checks || []);
        // Historical: empty checks on an old merge is not trust (fail closed).
        if (!ev.green) continue;
        n++;
    }
    return n;
}

/**
 * Combine local ledger clean merges with GitHub-seeded history.
 * Uses max() so a fresh machine inherits GitHub history without double-counting
 * the same merges once they also appear in the ledger.
 */
export function earnedTrustCount({ ledgerCount = 0, githubCount = 0 } = {}) {
    const a = Number(ledgerCount);
    const b = Number(githubCount);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) return NaN;
    return Math.max(a, b);
}

export const BIG_DIFF_LINES = 100;
const TEST_PATH = /(^|\/)(tests?|__tests__|e2e)\/.*\.(?:[cm]?[jt]sx?|py|go)$|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/i;

/** True when a gate result shows a big diff with no test file in it. */
export function bigUntestedDiff(gate) {
    if (!gate || !(Number(gate.lines) > BIG_DIFF_LINES)) return false;
    return !(gate.files || []).some((p) => TEST_PATH.test(String(p)));
}

export const RISK_ACK_LABEL = 'risk-ack';
export const NEEDS_HUMAN_LABEL = 'imp:needs-human';
export const riskLabel = (level) => `risk:${level}`;
const labelNames = (labels = []) => labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean);

/**
 * A PR's risk class from everything that may raise it: the paths GitHub reports,
 * the class recorded on the run (which holds the brief's `risk:`) and any
 * `risk:*` label. Unreadable paths are high, so a failed lookup never lowers it.
 */
export function prRisk({ paths = [], error = null, recorded = null, labels = [] } = {}) {
    const labelled = labelNames(labels).filter((n) => n.startsWith('risk:')).map((n) => n.slice('risk:'.length));
    return maxRisk(error ? 'high' : riskClass(paths), recorded, ...labelled);
}

// The files endpoint stops here, so a longer list cannot be proven complete.
const PR_FILES_CAP = 3000;

// The compare endpoint returns at most this many files, so a list this long cannot be proven complete.
const COMPARE_FILES_CAP = 300;

/**
 * I/O: every path a PR touches, both names of a rename. `run(args)` invokes gh.
 * With `head` (and `base`), the paths come from `compare/<base>...<head>`, i.e. from that exact
 * commit, so a risk class can never describe a different head than the one a gate assessed
 * (the PR files endpoint always reads the live head, which may move during the gate).
 */
export function fetchPrPaths(slug, number, { run, base = null, head = null }) {
    const pinned = !!(head && base);
    const r = pinned
        ? run(['api', `repos/${slug}/compare/${base}...${head}`, '--jq', '.files[] | [.filename, .previous_filename // "", .status] | @tsv'])
        : run(['api', `repos/${slug}/pulls/${number}/files`, '--paginate', '--jq', '.[] | [.filename, .previous_filename // "", .status] | @tsv']);
    if (r.code) return { paths: [], currentPaths: [], error: r.err || 'could not list PR files' };
    const rows = String(r.out || '').split('\n').filter(Boolean).map((row) => row.split('\t'));
    if (!rows.length) return { paths: [], currentPaths: [], error: 'PR lists no files' };
    const cap = pinned ? COMPARE_FILES_CAP : PR_FILES_CAP;
    if (rows.length >= cap) return { paths: [], currentPaths: [], error: `PR lists ${cap} or more files` };
    const paths = rows.flatMap(([filename, previous]) => [filename, previous]).map((p) => p.trim()).filter(Boolean);
    const currentPaths = rows.filter(([, , status]) => status !== 'removed').map(([filename]) => filename.trim()).filter(Boolean);
    return { paths, currentPaths, error: null };
}

/**
 * Is `risk-ack` on the PR because an owner put it there? `events` is the label's
 * timeline, oldest first: [{ event: 'labeled'|'unlabeled', actor }].
 */
export function ownerAcknowledged({ labels = [], events = [], owners = [] } = {}) {
    if (!labelNames(labels).includes(RISK_ACK_LABEL)) return false;
    const last = events.at(-1);
    const allowed = owners.map((o) => String(o).toLowerCase());
    return last?.event === 'labeled' && allowed.includes(String(last.actor || '').toLowerCase());
}

/** I/O: the `risk-ack` label timeline of a PR. A failed lookup returns [], so nothing counts as acknowledged. */
export function fetchAckEvents(slug, number, { run }) {
    const r = run(['api', `repos/${slug}/issues/${number}/timeline`, '--paginate', '--jq',
        `.[] | select((.event == "labeled" or .event == "unlabeled") and .label.name == "${RISK_ACK_LABEL}") | [.event, .actor.login] | @tsv`]);
    if (r.code) return [];
    return String(r.out || '').split('\n').filter(Boolean).map((row) => {
        const [event, actor] = row.split('\t');
        return { event, actor: (actor || '').trim() };
    });
}

/**
 * I/O: take `risk-ack` off before a new commit is published. Throws when the removal fails, so the push
 * never happens: an acknowledgement given to the old commit must not cover the new one.
 */
export function dropStaleAck(slug, number, labels = [], { run }) {
    if (!labelNames(labels).includes(RISK_ACK_LABEL)) return false;
    const r = run(['pr', 'edit', String(number), '-R', slug, '--remove-label', RISK_ACK_LABEL]);
    if (r.code) throw new Error(`could not remove ${RISK_ACK_LABEL}, so nothing is pushed: ${r.err}`);
    return true;
}

/** Bugbot said `approve`, on this exact head, having seen the whole diff. `comment` is not approval. */
export const bugbotApproved = (bugbot, headSha) => Boolean(headSha && bugbot && bugbot.sha === headSha && bugbot.verdict === 'approve' && bugbot.scope !== 'partial');

/**
 * What a risk class demands before any merge, by hand or by machine.
 *   low     green checks and no open thread
 *   medium  also a bugbot `approve` on the head
 *   high    also a CodeRabbit approval of the head and an owner's `risk-ack`
 * `needsHuman` marks a high-risk PR that lacks either review.
 *
 * `crStalled` (CodeRabbit rate-limited, silent or absent on the head): bugbot stands in for both
 * reviews. Any full-scope verdict on the head that doesn't request changes counts, `comment` included,
 * because every thread must already be resolved. High risk still needs `risk-ack`.
 */
export function riskMergeGate({ risk, checksGreen = false, openThreads = 0, headSha, bugbot = null, crApprovedHead = false, ownerAcked = false, crStalled = false } = {}) {
    const level = RISK_LEVELS.includes(risk) ? risk : 'high';
    const standIn = Boolean(crStalled && headSha && bugbot && bugbot.sha === headSha && bugbot.verdict !== 'request_changes' && bugbot.scope !== 'partial');
    const approved = bugbotApproved(bugbot, headSha) || standIn;
    const needsHuman = level === 'high' && !((crApprovedHead || standIn) && approved);
    const no = (why) => ({ ok: false, needsHuman, reason: `risk:${level}: ${why}` });
    if (!checksGreen) return no('checks are not green');
    if (openThreads > 0) return no(`${openThreads} review thread(s) still open`);
    if (level !== 'low' && !approved) return no('needs a bugbot approve verdict on the head commit');
    if (level === 'high' && !crApprovedHead && !standIn) return no('needs a CodeRabbit approval of the head commit');
    if (level === 'high' && !ownerAcked) return no(`needs an owner to add the ${RISK_ACK_LABEL} label`);
    return { ok: true, needsHuman, reason: `risk:${level} requirements met` };
}

/**
 * Should this run's PR be auto-merged?
 * Requires: risk:low, review approve, all checks green, and earned trust for the repo.
 * Kill switch: IMPS_AUTO_MERGE=0.
 * Fail closed when githubSeedError is set (trust seed query failed).
 * A diff over BIG_DIFF_LINES that touches no test file is never auto-merged (a larger cap needs a tighter reviewer).
 *
 * @param {{ repo: string, reviewVerdict?: string, rows?: object[], trust?: number, githubCount?: number, githubSeedError?: string|null, autoMergeEnv?: string, gate?: { lines?: number, files?: string[] }, risk?: string }} opts
 */
export function mayAutoMerge({
    repo,
    reviewVerdict,
    rows = [],
    trust = DEFAULTS.autoMergeTrust,
    githubCount = 0,
    githubSeedError = null,
    autoMergeEnv = process.env.IMPS_AUTO_MERGE,
    gate = null,
    risk = null,
} = {}) {
    if (autoMergeEnv === '0' || autoMergeEnv === 'false') {
        return { ok: false, reason: 'auto-merge disabled (IMPS_AUTO_MERGE=0)' };
    }
    // Only tests-and-docs changes merge themselves. A missing class fails closed.
    if (risk !== 'low') {
        return { ok: false, reason: `risk:${risk || 'unknown'} is never auto-merged; leaving PR open` };
    }
    if (reviewVerdict !== 'approve') {
        return { ok: false, reason: `review was ${reviewVerdict || 'missing'}, not approve` };
    }
    if (bigUntestedDiff(gate)) {
        return { ok: false, reason: `diff of ${gate.lines} lines (> ${BIG_DIFF_LINES}) touches no test file; leaving PR open for a human` };
    }
    if (githubSeedError) {
        return { ok: false, reason: `trust seed failed (${githubSeedError}); leaving PR open for a human` };
    }
    const threshold = Number(trust);
    if (!Number.isFinite(threshold) || threshold < 0) {
        return { ok: false, reason: `invalid autoMergeTrust (${trust}); leaving PR open for a human` };
    }
    const n = earnedTrustCount({
        ledgerCount: cleanMergesForRepo(rows, repo),
        githubCount,
    });
    if (!Number.isFinite(n) || !(n >= threshold)) {
        return {
            ok: false,
            reason: `earned trust ${n}/${threshold} clean merges for ${repo} (ledger+github seed); leaving PR open for a human`,
        };
    }
    return { ok: true, reason: `earned trust ${n}/${threshold}` };
}

/** Whether the 5-minute label-watch tick is enabled (default on). */
export function labelWatchEnabled(config = {}, env = process.env) {
    if (env.IMPS_LABEL_WATCH === '0' || env.IMPS_LABEL_WATCH === 'false') return false;
    if (config.labelWatch === false) return false;
    return config.labelWatch !== undefined ? !!config.labelWatch : DEFAULTS.labelWatchDefault;
}

/**
 * I/O: seed trust for one repo from GitHub merged `imp` PR history.
 * `run(args)` should invoke `gh` and return `{ code, out, err }` (same shape as runner `sh`).
 * Fail closed: any gh/parse error → `{ count: 0, error: string }`.
 *
 * Paginates newest-first through closed/merged PRs until `need` clean merges are
 * proven (or pages are exhausted). Newest-first means any later revert of a
 * counted PR appears in an earlier page and is already in the set.
 *
 * @param {string} repoSlug owner/name
 * @param {{ run: (args: string[]) => { code: number|null, out: string, err: string }, need?: number, pageSize?: number, maxPages?: number }} opts
 * @returns {{ count: number, error: string|null }}
 */
export function fetchGithubSeedTrust(
    repoSlug,
    {
        run,
        need = DEFAULTS.autoMergeTrust,
        pageSize = 100,
        maxPages = 10,
    } = {},
) {
    if (!repoSlug || typeof run !== 'function') {
        return { count: 0, error: 'repoSlug and run() required' };
    }
    const target = Number(need);
    const want = Number.isFinite(target) && target > 0 ? target : DEFAULTS.autoMergeTrust;
    try {
        const enriched = [];
        for (let page = 1; page <= maxPages; page++) {
            // Closed pulls, newest updated first; jq keeps only merged ones.
            const list = run([
                'api',
                `-X`, 'GET',
                `repos/${repoSlug}/pulls?state=closed&sort=updated&direction=desc&per_page=${pageSize}&page=${page}`,
                '--jq',
                '[.[] | select(.merged_at != null) | {number, title, body, mergedAt: .merged_at, labels: [.labels[].name]}]',
            ]);
            if (list.code) return { count: 0, error: list.err || `gh api pulls page ${page} failed` };
            let prs;
            try {
                prs = JSON.parse(list.out || '[]');
            } catch {
                return { count: 0, error: `invalid gh api pulls json (page ${page})` };
            }
            if (!Array.isArray(prs)) return { count: 0, error: `gh api pulls page ${page} was not an array` };
            if (!prs.length) break;

            for (const p of prs) {
                const labels = (p.labels || []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean);
                const row = {
                    number: p.number,
                    title: p.title,
                    body: p.body,
                    mergedAt: p.mergedAt,
                    labels,
                    checks: [],
                };
                if (p.mergedAt && labels.includes('imp')) {
                    const c = run([
                        'pr', 'checks', String(p.number), '-R', repoSlug, '--json', 'name,state',
                    ]);
                    if (c.code) {
                        // gh pr checks can fail on merged PRs (head commit gone, old format, etc.).
                        // Don't fail the whole seed - just treat this PR as non-green and continue.
                        // Log for debugging but keep going.
                    } else {
                        try {
                            row.checks = JSON.parse(c.out || '[]');
                        } catch {
                            // Invalid JSON - treat as non-green, continue
                        }
                        if (!Array.isArray(row.checks)) {
                            // Not an array - treat as non-green, continue
                        }
                    }
                }
                enriched.push(row);
            }

            const soFar = countGithubSeedTrust(enriched);
            if (soFar >= want) return { count: soFar, error: null };
            // A short page means no further results from the API.
            if (prs.length < pageSize) break;
        }
        return { count: countGithubSeedTrust(enriched), error: null };
    } catch (e) {
        return { count: 0, error: e?.message || String(e) };
    }
}

export { PENDING, GREEN };
