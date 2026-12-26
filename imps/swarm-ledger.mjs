#!/usr/bin/env node
// swarm-ledger (.github#881): the ledger line for a swarm run, built from GitHub state and the runner logs instead of freehand.
//   node imps/swarm-ledger.mjs <owner/repo> --since <iso> [--lead sonnet] [--notes "text"] [--write] [--ledger path]
// Counts swarm/* and imp/* PRs opened, merged and closed unmerged since `--since`, reverts (title starts with Revert), whether
// main's checks were red after each merge, and the runner passes, failures and relaunches from ~/.imps/pmo/swarm/<repo>-<id>*.log
// (a runner log ends `exit=<code>`). Prints the line; --write appends it to ~/.imps/swarm/ledger.jsonl. The lead only adds notes.
import { spawnSync } from 'node:child_process';
import { appendFileSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const gh = (args) => { const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }); return { code: r.status ?? 1, out: (r.stdout || '').trim() }; };
const json = (run, args, fallback = null) => { const r = run(args); try { return r.code ? fallback : JSON.parse(r.out); } catch { return fallback; } };
const SWARM_BRANCH = /^(swarm|imp)\//;
const RED = new Set(['failure', 'timed_out', 'action_required', 'startup_failure']);

/** Runner logs for one repo: [{ id, tag, pass }]. `files` is [{ name, text }]; a log passes when its last line is `exit=0`. */
export function runnerRuns(repoName, files) {
    const out = [];
    for (const f of files) {
        const m = /^(.+)-(\d+)(?:-([A-Za-z][\w-]*))?\.log$/.exec(f.name);
        if (!m || m[1] !== repoName) continue;
        const last = f.text.trimEnd().split(/\r?\n/).at(-1) || '';
        out.push({ id: Number(m[2]), tag: m[3] || '', pass: last === 'exit=0' });
    }
    return out;
}

/** The ledger line from PRs (gh pr list rows), runner runs and the red-after-merge list. Pure. */
export function buildLine({ repo, since, prs, runs, mainRed = [], lead = 'sonnet', notes = '', date = new Date().toISOString().slice(0, 10) }) {
    const after = (t) => t && Date.parse(t) >= Date.parse(since);
    const mine = prs.filter((p) => SWARM_BRANCH.test(p.headRefName || '') && (after(p.createdAt) || after(p.mergedAt) || after(p.closedAt)));
    const merged = mine.filter((p) => p.mergedAt && after(p.mergedAt));
    const closed = mine.filter((p) => p.state === 'CLOSED' && !p.mergedAt);
    const reverts = prs.filter((p) => /^Revert\b/i.test(p.title || '') && (after(p.createdAt) || after(p.mergedAt)));
    const ids = new Set(runs.map((r) => r.id));
    const byId = new Map();
    for (const r of runs) byId.set(r.id, [...(byId.get(r.id) || []), r]);
    const branchId = (p) => Number(/^\w+\/(\d+)/.exec(p.headRefName || '')?.[1]) || null;
    const items = new Set(mine.map((p) => branchId(p) ?? `pr${p.number}`));
    return {
        date, repo: repo.split('/')[1], lead, items: items.size, merged: merged.length,
        runner_pass: runs.filter((r) => r.pass).length, runner_fail: runs.filter((r) => !r.pass).length,
        runner_relaunch: [...byId.values()].reduce((n, rs) => n + rs.length - 1, 0),
        lead_direct: mine.filter((p) => { const id = branchId(p); return id === null || !ids.has(id); }).length,
        blocked: mine.filter((p) => p.state === 'OPEN').map((p) => p.number),
        opened: mine.filter((p) => after(p.createdAt)).length, closed_unmerged: closed.length, reverts: reverts.map((p) => p.number), main_red_after: mainRed,
        // The status line counts imp/* PRs from runs.jsonl, so it subtracts these.
        merged_imp: merged.filter((p) => p.headRefName.startsWith('imp/')).length, closed_imp: closed.filter((p) => p.headRefName.startsWith('imp/')).length,
        notes,
    };
}

/** PR numbers whose merge commit has a red check run on main that is not superseded by a newer all-green main commit. */
export async function redAfterMerge(repo, merged, run = gh) {
    if (!merged.length) return [];
    const mainCommits = json(run, ['api', `repos/${repo}/commits?sha=main&per_page=100`], []);
    if (!mainCommits.length) return merged.map((p) => p.number);
    const mainSHAs = mainCommits.map((c) => c.sha);
    const checkCache = new Map();

    async function getChecks(sha) {
        if (!checkCache.has(sha)) {
            checkCache.set(sha, (json(run, ['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`], { check_runs: [] }).check_runs || []).map((c) => c.conclusion));
        }
        return checkCache.get(sha);
    }

    function hasRed(conclusions) {
        return conclusions.some((c) => RED.has(c));
    }

    function allGreen(conclusions) {
        return conclusions.length > 0 && conclusions.every((c) => c === 'success');
    }

    const red = [];
    for (const p of merged) {
        const mergeSHA = p.mergeCommit?.oid;
        if (!mergeSHA) continue;
        const mergeIdx = mainSHAs.indexOf(mergeSHA);
        if (mergeIdx === -1) {
            const conclusions = await getChecks(mergeSHA);
            if (hasRed(conclusions)) red.push(p.number);
            continue;
        }
        const mergeConclusions = await getChecks(mergeSHA);
        if (!hasRed(mergeConclusions)) continue;
        let superseded = false;
        for (let i = mergeIdx - 1; i >= 0; i--) {
            const newerSHA = mainSHAs[i];
            const newerConclusions = await getChecks(newerSHA);
            if (allGreen(newerConclusions)) {
                superseded = true;
                break;
            }
            if (hasRed(newerConclusions)) break;
        }
        if (!superseded) red.push(p.number);
    }
    return red;
}

export async function main(argv = process.argv.slice(2), { run = gh, print = (s) => console.log(s), home = process.env.IMPS_HOME || join(homedir(), '.imps'), now = new Date() } = {}) {
    const { values: o, positionals: [repo] } = parseArgs({ args: argv, allowPositionals: true, options: { since: { type: 'string' }, lead: { type: 'string' }, notes: { type: 'string' }, write: { type: 'boolean' }, ledger: { type: 'string' } } });
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo || '') || !o.since || Number.isNaN(Date.parse(o.since))) { print('usage: swarm-ledger.mjs <owner/repo> --since <iso> [--lead sonnet] [--notes "..."] [--write] [--ledger path]'); return 2; }
    const prs = json(run, ['pr', 'list', '-R', repo, '--state', 'all', '--limit', '200', '--json', 'number,title,headRefName,state,createdAt,mergedAt,closedAt,mergeCommit']);
    if (!prs) { print(JSON.stringify({ ok: false, error: 'pr list failed' })); return 2; }
    const dir = join(home, 'pmo', 'swarm');
    let files = [];
    try { files = readdirSync(dir).filter((n) => n.endsWith('.log') && statSync(join(dir, n)).mtimeMs >= Date.parse(o.since)).map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') })); } catch { /* no runner logs */ }
    const mergedPrs = prs.filter((p) => SWARM_BRANCH.test(p.headRefName || '') && p.mergedAt && Date.parse(p.mergedAt) >= Date.parse(o.since));
    const mainRed = await redAfterMerge(repo, mergedPrs, run);
    const line = buildLine({ repo, since: o.since, prs, runs: runnerRuns(repo.split('/')[1], files), mainRed, lead: o.lead || 'sonnet', notes: o.notes || '', date: now.toISOString().slice(0, 10) });
    print(JSON.stringify(line));
    if (o.write) appendFileSync(o.ledger || join(home, 'swarm', 'ledger.jsonl'), JSON.stringify(line) + '\n');
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().then((code) => { process.exitCode = code ?? 0; }).catch((e) => { console.error(e); process.exitCode = 1; });
}
