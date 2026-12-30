#!/usr/bin/env node
// demonguard: the deterministic watch over imp PRs that linger.
//   node demonguard.mjs [--dry-run] [--min-minutes 30]
//
// `imp.mjs pr` decides about auto-merge once, at the moment it opens a PR. Anything not ready then (CI still
// running, trust not earned, a reviewer that never answered) just sat open until it ate the open-PR cap and
// stalled dispatch. Each tick this looks at every open imp PR, picks ONE action with a pure function
// (assessPr), and does only what the existing rules already allow:
//   merge                squash-merge when the imp review approved, checks are green and trust is earned
//   rereview             rerun the 9router reviewer when no review was recorded
//   dismiss-stale-review drop a bot's CHANGES_REQUESTED once none of its threads is open any more
//   owner                everything is fine but trust is not earned: surface it, never merge
//   needs-human          stuck for a day (red CI, conflicts, a non-approve review): label the PR and say so
//   wait / wait-fix      too young, or checks pending / red and the fix-sweep is on it
// Kill switch: IMPS_DEMONGUARD=0 (the dispatcher skips it). It never uses --admin.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULTS } from '../defaults.mjs';
import { isGithubUnavailable } from '../gh-limit.mjs';
import { mergedByAgentCommitBody, mergePr } from '../merge.mjs';
import { evaluateChecks, cleanMergesForRepo, fetchGithubSeedTrust, mayAutoMerge, prRisk, fetchPrPaths, riskMergeGate } from '../checks.mjs';
import { bugbotVerdictFor, isCodeRabbit } from '../bugbot-lib.mjs';
import { HOME, rows, update, sh, kitSha, machineName, applyRiskLabel } from '../runner.mjs';
import { stopGate } from '../fleet-stop.mjs';

export const MIN_AGE_MS = 30 * 60_000;
export const HUMAN_AFTER_MS = 24 * 3600_000;
export const MAX_REREVIEW_FAILURES = 3;

/** Failed re-reviews of this head, from the ledger row. */
const failuresAt = (row, head) => (row.rereviewFailed?.head === head ? row.rereviewFailed.n : 0);

/**
 * Decide what to do with one open imp PR. Pure: every input is passed in.
 * @param {object} p
 * @param {number} p.now
 * @param {string} p.createdAt          PR creation time
 * @param {string} [p.state]            OPEN | MERGED | CLOSED
 * @param {string} [p.mergeState]       GitHub mergeStateStatus
 * @param {object[]} [p.checks]         [{ name, state }] as `gh pr checks --json name,state`
 * @param {string} [p.verdict]          the imp review verdict recorded in the ledger
 * @param {{ok:boolean, reason:string}} [p.trust]  mayAutoMerge() result for this repo
 * @param {boolean} [p.botChangesRequested]  a bot's latest review is CHANGES_REQUESTED
 * @param {number} [p.openThreads]      unresolved review threads
 */
export function assessPr({ now = Date.now(), createdAt, state = 'OPEN', mergeState = '', checks = [], verdict, trust = { ok: false, reason: 'trust unknown' }, botChangesRequested = false, openThreads = 0, minAgeMs = MIN_AGE_MS, humanAfterMs = HUMAN_AFTER_MS, reviewedAt, lastCommitAt, risk, riskNeedsHuman = true, isDraft = false, reviewedSha, headSha, botBlocksHead = false, rereviewFailures = 0 } = {}) {
    if (state !== 'OPEN') return { action: 'none', reason: `PR is ${state.toLowerCase()}` };
    // A salvaged draft is the fix sweep's until a round passes the gate and marks it ready: no review, no merge.
    if (isDraft) return now - (Date.parse(createdAt || '') || now) >= humanAfterMs ? { action: 'needs-human', reason: 'still a draft after a day of fix rounds' } : { action: 'wait-fix', reason: 'draft; the fix-sweep is finishing it' };
    // A high-risk PR without both reviews goes to a human at once, whatever its age. An unknown class is high.
    if (!['low', 'medium'].includes(risk) && riskNeedsHuman) return { action: 'needs-human', reason: 'risk:high without both a CodeRabbit and a bugbot approval of the head' };
    const age = now - Date.parse(createdAt || '') || 0;
    const old = age >= humanAfterMs;
    if (age < minAgeMs) return { action: 'wait', reason: 'young; give review and CI time' };
    if (mergeState === 'DIRTY') return old ? { action: 'needs-human', reason: 'merge conflicts for over a day' } : { action: 'wait-fix', reason: 'merge conflicts' };
    // A block on the head itself (findings in the review body have no thread) is not stale.
    if (botChangesRequested && !botBlocksHead && openThreads === 0) return { action: 'dismiss-stale-review', reason: 'a bot review still requests changes but none of its threads is open' };
    if (!verdict) return old ? { action: 'needs-human', reason: 'no imp review could be recorded for over a day' } : { action: 'rereview', reason: 'no imp review is recorded' };
    // A fix round pushed after the recorded review: that verdict is stale. Re-run the reviewer instead of waiting a day for a human.
    if (verdict !== 'approve' && Date.parse(lastCommitAt) > Date.parse(reviewedAt)) return { action: 'rereview', reason: 'the PR changed since the last imp review (a fix round pushed)' };
    // An approval covers only the commit it read. A row with no sha (an older kit's) proves nothing.
    if (verdict === 'approve' && reviewedSha !== headSha) {
        return rereviewFailures >= MAX_REREVIEW_FAILURES
            ? { action: 'needs-human', reason: 'the head could not be reviewed again' }
            : { action: 'rereview', reason: 'the approving review was of another commit' };
    }
    if (verdict !== 'approve') return old ? { action: 'needs-human', reason: `review ${verdict} for over a day` } : { action: 'wait-fix', reason: `review was ${verdict}; the fix-sweep handles it` };
    const ev = evaluateChecks(checks);
    if (!ev.green) return old ? { action: 'needs-human', reason: `checks not green for over a day (${ev.reason})` } : { action: 'wait', reason: `checks: ${ev.reason}` };
    if (openThreads > 0) return { action: 'wait', reason: `${openThreads} review thread(s) still open` };
    if (botChangesRequested) return { action: 'wait', reason: 'a bot still requests changes' };
    if (risk !== 'low') return { action: 'owner', reason: `risk:${risk || 'unknown'} is never auto-merged` };
    if (!trust.ok) return { action: 'owner', reason: trust.reason };
    return { action: 'merge', reason: trust.reason };
}

const gh = (args) => sh('gh', args);
const ghJson = (args) => { const r = gh(args); try { return JSON.parse(r.out || 'null'); } catch { return null; } };

function openThreadCount(slug, number) {
    const [owner, name] = slug.split('/');
    const q = `query{repository(owner:"${owner}",name:"${name}"){pullRequest(number:${number}){reviewThreads(first:100){totalCount nodes{isResolved}}}}}`;
    const r = ghJson(['api', 'graphql', '-f', `query=${q}`]);
    const t = r?.data?.repository?.pullRequest?.reviewThreads;
    // null = unknown (GitHub failed, or more threads than one page): the caller skips the PR for this tick, never "0 open".
    if (!t || !Array.isArray(t.nodes) || t.totalCount > t.nodes.length) return null;
    return t.nodes.filter((n) => !n.isResolved).length;
}

/**
 * Does a bot's review still block the PR? GitHub keeps a CHANGES_REQUESTED review in force until the same reviewer
 * approves or it is dismissed; a later plain COMMENTED review does not clear it, so look at each bot's latest
 * review that is not just a comment.
 */
export function botChangesRequestedIn(reviews = []) {
    const effective = new Map();
    for (const r of reviews) {
        const login = r.author?.login || '';
        if (!/bot\]?$|coderabbit/i.test(login)) continue;
        if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) effective.set(login, r.state);
    }
    return [...effective.values()].includes('CHANGES_REQUESTED');
}

export async function main() {
    const { values: o } = parseArgs({ options: { 'dry-run': { type: 'boolean', default: false }, 'min-minutes': { type: 'string', default: '30' } } });
    const dry = o['dry-run'];
    if (!stopGate('demonguard')) return;
    const minAgeMs = Number(o['min-minutes']) * 60_000;
    const cfg = existsSync(join(HOME, 'config.json')) ? JSON.parse(readFileSync(join(HOME, 'config.json'), 'utf8')) : {};
    const threshold = Number(cfg.autoMergeTrust ?? DEFAULTS.autoMergeTrust);
    const ledger = rows();
    const open = ledger.filter((r) => r.pr && (!r.outcome || r.outcome === 'open')).slice(-30);
    const summary = { assessed: 0, actions: {}, owner: [], humans: [] };
    const me = gh(['api', 'user', '--jq', '.login']);
    // Without our own login no bugbot approval counts, and a rate limit would label approved PRs needs-human.
    if (me.code && isGithubUnavailable(me.err)) return console.log(`demonguard: skipped, GitHub unavailable: ${me.err.slice(0, 120)}`);
    const bugbotAuthors = [...(me.code ? [] : [me.out.trim()]), ...(cfg.bugbot?.trustedAuthors || [])].filter(Boolean);
    const out = [];
    for (const r of open) {
        const m = r.pr.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
        if (!m) continue;
        const [, slug, num] = m;
        const pr = ghJson(['pr', 'view', r.pr, '--json', 'state,isDraft,mergeStateStatus,headRefOid,createdAt,reviews,labels,commits']);
        if (!pr) continue; // GitHub unreachable this tick: try again next one
        if ((pr.labels || []).some((l) => l.name === 'imp:needs-human')) continue; // a human owns it now (the fix-sweep skips these too)
        const listed = gh(['pr', 'checks', r.pr, '--json', 'name,state']);
        if (listed.code && isGithubUnavailable(listed.err)) continue; // unread is not "no checks"
        let checks = [];
        try { checks = JSON.parse(listed.out || '[]'); } catch { /* none reported */ }
        const botChangesRequested = botChangesRequestedIn(pr.reviews);
        // Every PR that could be merged must have its open threads counted; unknown means skip this tick.
        const openThreads = openThreadCount(slug, num);
        if (openThreads === null) continue;
        const verdict = r.review?.verdict;
        const ledgerCount = cleanMergesForRepo(ledger, r.repo);
        let githubCount = 0, githubSeedError = null;
        if (!(ledgerCount >= threshold)) {
            const seed = fetchGithubSeedTrust(slug, { run: (args) => sh('gh', args), need: threshold });
            githubCount = seed.count;
            githubSeedError = seed.error;
        }
        // Classed from what GitHub says the PR touches now, not from what the run first pushed.
        const paths = fetchPrPaths(slug, num, { run: gh });
        if (paths.error && isGithubUnavailable(paths.error)) continue; // never write risk:high or needs-human from a rate limit
        const risk = prRisk({ ...paths, recorded: r.risk, labels: pr.labels });
        const reviews = (pr.reviews || []).map((v) => ({ author: v.author?.login || '', commit: v.commit?.oid, body: v.body, submittedAt: v.submittedAt, state: v.state }));
        const { needsHuman: riskNeedsHuman } = riskMergeGate({
            risk, headSha: pr.headRefOid, bugbot: bugbotVerdictFor(reviews, pr.headRefOid, { trustedAuthors: bugbotAuthors }),
            crApprovedHead: reviews.some((v) => isCodeRabbit(v.author) && v.state === 'APPROVED' && v.commit === pr.headRefOid),
        });
        if (!dry && !(pr.labels || []).some((l) => l.name === `risk:${risk}`)) applyRiskLabel(r.pr, slug, risk);
        const trust = mayAutoMerge({ repo: r.repo, reviewVerdict: verdict, rows: ledger, trust: threshold, githubCount, githubSeedError, gate: r.gate, risk });
        const a = assessPr({ createdAt: pr.createdAt, state: pr.state, mergeState: pr.mergeStateStatus, checks, verdict, trust, botChangesRequested, openThreads, minAgeMs, reviewedAt: r.review?.at, lastCommitAt: (pr.commits || []).at(-1)?.committedDate, risk, riskNeedsHuman, isDraft: !!pr.isDraft, reviewedSha: r.review?.sha, headSha: pr.headRefOid, botBlocksHead: botChangesRequestedIn((pr.reviews || []).filter((v) => v.commit?.oid === pr.headRefOid)), rereviewFailures: failuresAt(r, pr.headRefOid) });
        summary.assessed++;
        summary.actions[a.action] = (summary.actions[a.action] || 0) + 1;
        const tag = `${r.repo}#${num}`;
        if (a.action === 'owner') summary.owner.push(r.pr);
        if (a.action === 'needs-human') summary.humans.push(r.pr);
        out.push(`${tag} ${a.action}: ${a.reason}`);
        if (dry || ['none', 'wait', 'wait-fix', 'owner'].includes(a.action)) continue;

        if (a.action === 'dismiss-stale-review') {
            // gh pr view gives GraphQL node ids; the dismissal endpoint wants the numeric REST id.
            const rest = ghJson(['api', `repos/${slug}/pulls/${num}/reviews`, '--paginate']) || [];
            for (const b of rest.filter((x) => /bot\]?$|coderabbit/i.test(x.user?.login || '') && x.state === 'CHANGES_REQUESTED')) {
                gh(['api', '-X', 'PUT', `repos/${slug}/pulls/${num}/reviews/${b.id}/dismissals`, '-f', 'message=Stale: none of this review\'s threads is open any more (demonguard).']);
            }
        } else if (a.action === 'rereview') {
            const rv = sh(process.execPath, [fileURLToPath(new URL('../review.mjs', import.meta.url)), r.id]);
            if (rv.code) update(r.id, { rereviewFailed: { head: pr.headRefOid, n: failuresAt(r, pr.headRefOid) + 1 } });
        } else if (a.action === 'merge') {
            const mergeBody = mergedByAgentCommitBody(pr.commits, machineName());
            if (!mergeBody) out.push(`${tag} merge refused: machine identity unavailable`);
            else {
                const merge = mergePr({ run: gh, repo: slug, pr: r.pr, headSha: pr.headRefOid, body: mergeBody, deleteBranch: true });
                if (!merge.code) update(r.id, { outcome: 'merged', mergedAt: new Date().toISOString(), autoMerged: true, mergedBy: 'demonguard' });
                else out.push(`${tag} merge refused: ${String(merge.err).slice(0, 120)}`);
            }
        } else if (a.action === 'needs-human') {
            gh(['label', 'create', 'imp:needs-human', '-R', slug, '-c', 'd93f0b', '-d', 'An imp could not finish this; a human or the hypervisor should look', '--force']);
            gh(['pr', 'edit', r.pr, '--add-label', 'imp:needs-human']);
        }
    }
    const line = { at: new Date().toISOString(), machine: machineName(), kitSha: kitSha(), event: 'demonguard', dry, ...summary };
    console.log(out.join('\n'));
    console.log(JSON.stringify(line));
    if (!dry && summary.assessed) appendFileSync(join(HOME, 'dispatch.jsonl'), JSON.stringify(line) + '\n');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
