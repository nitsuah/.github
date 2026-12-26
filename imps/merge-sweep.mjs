#!/usr/bin/env node
// Deterministic merge train (.github#875): leads and a sweeper spent most of their turns on the same merge steps.
// For each repo in tier order (tiers.mjs), each open non-draft PR (imp or not):
//   - merge (squash, delete branch, head-matched, via mergePr(): the merge role only) when every check is green, the PR
//     is mergeable and no non-bot review thread is unresolved;
//   - a stale CodeRabbit CHANGES_REQUESTED whose threads are all resolved gets one `@coderabbitai approve` (25/hour/repo);
//   - a failing `risk:high needs risk-ack` check is handed to the risk-ack generator hook (none yet: logged as needed);
//   - swarm/* branches pushed in the last 2 h are left to their lead; leased repos are skipped;
//   - before a merge, prove-green.mjs runs the main-only and path-filtered workflows on the PR branch (IMPS_PROVE_GREEN=0 turns it off).
// Never --admin, never --auto. One merge per repo per run (the base moved; the next run re-reads the rest).
// Usage: node imps/merge-sweep.mjs [--dry-run] [--owner nitsuah] [--max 10]. Log: ~/.imps/merge-sweep.jsonl.
// Hourly from the dispatcher (dispatch-sweeps.mjs). Kill switch: IMPS_MERGE_SWEEP=0.
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadTiers, getTier } from './tiers.mjs';
import { mergePr, mergedByAgentCommitBody } from './merge.mjs';
import { roleGate, homeConfig } from './roles.mjs';
import { resolveQueueOwners } from './checkout.mjs';
import { withLeases, isSwarmBranch } from './lease.mjs';
import { machineName } from './runner.mjs';
import { proveGreen } from './prove-green.mjs';

export const SWARM_QUIET_MS = 2 * 3600_000;
export const APPROVE_CAP = 25; // CodeRabbit's `approve` command, per repo per hour
const RED = new Set(['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);
const OK = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const RISK_ACK = /risk-ack/i;
const isBot = (login = '') => /\[bot\]$|^coderabbitai$|^github-actions$/i.test(login);

/** 'green' | 'red' | 'pending' | 'none' from a statusCheckRollup, plus the names of the red checks. Pure. */
export function ciState(rollup = []) {
    if (!rollup.length) return { state: 'none', red: [] };
    const red = rollup.filter((c) => RED.has(c.conclusion) || RED.has(c.state)).map((c) => c.name || c.context);
    if (red.length) return { state: 'red', red };
    const done = (c) => (c.status ? c.status === 'COMPLETED' && OK.has(c.conclusion) : OK.has(c.state));
    return { state: rollup.every(done) ? 'green' : 'pending', red: [] };
}

/** True when the only reviews blocking the PR are CodeRabbit's CHANGES_REQUESTED. */
export const staleCodeRabbitBlock = (reviews = []) => {
    const blocking = reviews.filter((r) => r.state === 'CHANGES_REQUESTED');
    return blocking.length > 0 && blocking.every((r) => /^coderabbitai/i.test(r.author?.login || ''));
};

/**
 * One PR's verdict: { action: 'merge' | 'approve' | 'risk-ack' | 'skip', reason }. Pure. `threads()` is read lazily:
 * [{ isResolved, author }]. `approvalsLastHour` is this repo's `@coderabbitai approve` count in the last hour.
 */
export function planPr(pr, { now = Date.now(), threads = () => [], approvalsLastHour = 0, mergedHere = false } = {}) {
    const skip = (reason) => ({ action: 'skip', reason });
    if (pr.isDraft) return skip('draft');
    if (mergedHere) return skip('this repo already merged one PR this run; the rest are re-read next run');
    const last = (pr.commits || []).at(-1)?.committedDate;
    if (isSwarmBranch(pr.headRefName) && (!last || now - Date.parse(last) < SWARM_QUIET_MS)) return skip('swarm branch pushed within 2 h: its lead merges it');
    const ci = ciState(pr.statusCheckRollup);
    if (ci.state === 'red') return ci.red.every((n) => RISK_ACK.test(n)) ? { action: 'risk-ack', reason: ci.red.join(', ') } : skip(`checks failing: ${ci.red.join(', ')}`);
    if (ci.state !== 'green') return skip(ci.state === 'none' ? 'no checks reported' : 'checks pending');
    if (pr.mergeable !== 'MERGEABLE') return skip(`not mergeable (${String(pr.mergeable).toLowerCase()})`);
    const open = threads().filter((t) => !t.isResolved);
    if (open.some((t) => !isBot(t.author))) return skip('unresolved review threads');
    if (pr.reviewDecision === 'CHANGES_REQUESTED') {
        if (!staleCodeRabbitBlock(pr.latestReviews)) return skip('changes requested by a human');
        if (open.length) return skip('CodeRabbit threads still open');
        return approvalsLastHour >= APPROVE_CAP ? skip('CodeRabbit approve cap reached for this repo') : { action: 'approve', reason: 'stale CodeRabbit block, all threads resolved' };
    }
    return { action: 'merge', reason: 'checks green, mergeable, no open human threads' };
}

const gh = (args) => { const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }); return { code: r.status ?? 1, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }; };
const json = (args, run) => { const r = run(args); try { return r.code ? null : JSON.parse(r.out); } catch { return null; } };
// The list call stays light: `commits` and `latestReviews` (author connections) push `gh pr list --limit 100` over GitHub's
// 500,000-node GraphQL limit, so they are read per PR with `gh pr view`, only for a PR that could act or sits on a swarm branch.
export const LIST_FIELDS = 'number,title,isDraft,headRefName,headRefOid,mergeable,reviewDecision,statusCheckRollup';
export const DETAIL_FIELDS = 'commits,latestReviews';
const THREADS = 'query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){nodes{isResolved comments(first:1){nodes{author{login}}}}}}}}';

export function fetchThreads(slug, number, run = gh) {
    const [o, r] = slug.split('/');
    const d = json(['api', 'graphql', '-f', `query=${THREADS}`, '-F', `o=${o}`, '-F', `r=${r}`, '-F', `n=${number}`], run);
    if (!d) throw new Error('could not read review threads'); // unknown is not "none": the PR is skipped
    return d.data.repository.pullRequest.reviewThreads.nodes.map((t) => ({ isResolved: t.isResolved, author: t.comments.nodes[0]?.author?.login }));
}

/** Runs the sweep. Everything external is injectable; returns the log rows. */
export async function sweep({ run = gh, repos, tiers = {}, dry = true, max = 10, now = Date.now(), history = [], log = (r) => r, riskAck = null, machine = machineName(), prove = null } = {}) {
    const rows = [];
    const ordered = [...repos].sort((a, b) => getTier(a.split('/')[1], tiers) - getTier(b.split('/')[1], tiers) || a.localeCompare(b));
    let merged = 0;
    for (const slug of ordered) {
        const prs = json(['pr', 'list', '-R', slug, '--state', 'open', '--limit', '100', '--json', LIST_FIELDS], run);
        if (!prs) { rows.push(log({ event: 'merge-sweep-error', repo: slug, error: 'pr list failed' })); continue; }
        const approvals = history.filter((e) => e.event === 'approve' && e.repo === slug && now - Date.parse(e.at) < 3600_000).length;
        let mergedHere = false, asked = 0;
        for (const pr of prs.sort((a, b) => a.number - b.number)) {
            let plan;
            if (!pr.isDraft && (isSwarmBranch(pr.headRefName) || ciState(pr.statusCheckRollup).state === 'green')) {
                const d = json(['pr', 'view', String(pr.number), '-R', slug, '--json', DETAIL_FIELDS], run);
                if (d) { pr.commits = d.commits; pr.latestReviews = d.latestReviews; }
                else pr.detailFailed = true;
            }
            try { if (pr.detailFailed) throw new Error('could not read PR details'); plan = planPr(pr, { now, mergedHere, approvalsLastHour: approvals + asked, threads: () => fetchThreads(slug, pr.number, run) }); }
            catch (e) { plan = { action: 'skip', reason: e.message }; }
            const row = { repo: slug, pr: pr.number, ...plan, dry };
            if (plan.action === 'merge' && prove) { const pg = prove({ run, repo: slug, pr: pr.number, dry }); if (pg.state !== 'pass') { row.action = 'skip'; row.reason = `prove-green: ${pg.reason}`; } } // main-only workflows run on the PR branch first
            if (row.action === 'merge' && merged >= max) { row.action = 'skip'; row.reason = `merge cap ${max} reached this run`; }
            else if (!dry && row.action === 'merge') {
                const body = mergedByAgentCommitBody(pr.commits, machine);
                const res = body ? mergePr({ run, repo: slug, pr: pr.number, headSha: pr.headRefOid, body, deleteBranch: true }) : { code: 1, err: 'no machine name for the Merged-by-agent trailer' };
                row.result = res.held ? 'held' : res.deferred ? 'deferred' : res.code ? 'failed' : 'merged';
                if (res.code) row.error = String(res.err).slice(0, 200); else { merged++; mergedHere = true; }
            } else if (row.action === 'merge') { merged++; mergedHere = true; }
            if (!dry && plan.action === 'approve') { const res = run(['pr', 'comment', String(pr.number), '-R', slug, '--body', '@coderabbitai approve']); row.event = 'approve'; row.result = res.code ? 'failed' : 'asked'; asked++; }
            if (!dry && plan.action === 'risk-ack') row.result = riskAck ? riskAck({ slug, pr }) : 'needs-generator';
            rows.push(log({ event: row.event || `merge-sweep-${row.action}`, ...row }));
        }
    }
    return rows;
}

export async function main(argv = process.argv.slice(2)) {
    const { values: o } = parseArgs({ args: argv, options: { 'dry-run': { type: 'boolean' }, owner: { type: 'string' }, max: { type: 'string' } } });
    if (process.env.IMPS_MERGE_SWEEP === '0' || !roleGate('merge', { name: 'merge-sweep' })) return [];
    const base = homeConfig();
    const owners = resolveQueueOwners(base, o.owner ?? null, 'nitsuah');
    const config = withLeases(base, gh, { owners });
    const skipRepos = new Set((config.excludeRepos || []).map((x) => String(x).toLowerCase()));
    const repos = owners.flatMap((ow) => (json(['repo', 'list', ow, '--json', 'nameWithOwner,isArchived', '--limit', '200'], gh) || []).filter((r) => !r.isArchived).map((r) => r.nameWithOwner))
        .filter((s) => !skipRepos.has(s.toLowerCase()) && !skipRepos.has(s.split('/')[1].toLowerCase()));
    const file = join(process.env.IMPS_HOME || join(homedir(), '.imps'), 'merge-sweep.jsonl');
    let history = [];
    try { history = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-2000).map((l) => JSON.parse(l)); } catch { /* first run */ }
    mkdirSync(dirname(file), { recursive: true });
    const log = (row) => { const e = { at: new Date().toISOString(), ...row }; appendFileSync(file, JSON.stringify(e) + '\n'); return e; };
    const dry = Boolean(o['dry-run']);
    const rows = await sweep({ repos, tiers: (await loadTiers()).tiers, dry, max: Number(o.max) || 10, history, log, prove: process.env.IMPS_PROVE_GREEN === '0' ? null : proveGreen });
    for (const r of rows) console.log(`${dry ? '[dry] ' : ''}${r.repo}#${r.pr ?? ''} ${r.action ?? r.event}: ${r.reason ?? r.error ?? ''}${r.result ? ` (${r.result})` : ''}`);
    return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
