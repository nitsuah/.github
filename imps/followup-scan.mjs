#!/usr/bin/env node
// Merged PRs that still carry an open actionable finding (.github#872). Read-only: it lists, followup.mjs fixes.
//   node imps/followup-scan.mjs <owner/repo> [--days 7]
// Exit 0: listed (possibly none). 1: something could not be read. 2: usage.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { THREAD_MARK, ACCEPTED_MARK } from './bugbot-marks.mjs';
import { isCodeRabbit } from './coderabbit.mjs';
import { homeConfig } from './roles.mjs';
import { bodyFindings } from './followup-body.mjs';

const BUGBOT_SEVERE = /\*\*(?:blocker|major|minor)\*\*/;
const CR_SEVERE = /Potential issue|🔴 Critical|🟠 Major/;
const QUERY = 'query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved path line originalLine comments(first:50){nodes{body diffHunk author{login}}}}} reviews(last:50){nodes{body author{login} commit{oid}}}}}}';

/** Who may write bugbot's marks: the gh account bugbot posts as, plus `bugbot.trustedAuthors`. Lower-cased. */
export function trustedLogins(run, extra = homeConfig().bugbot?.trustedAuthors || []) {
    const me = run(['api', 'user', '--jq', '.login']);
    return new Set([...(me.code ? [] : [me.out]), ...extra].map((a) => String(a).trim().toLowerCase()).filter(Boolean));
}

/**
 * Unresolved threads that open with a bugbot or CodeRabbit finding above nit level and were not accepted as answered. Pure.
 * Both bots post one finding per thread, as its opening comment. These repos are public, so bugbot's marks count only
 * from a `trusted` login.
 */
export function actionableThreads(threads = [], trusted = new Set()) {
    const ours = (c) => trusted.has(String(c.author?.login || '').toLowerCase());
    return threads.filter((t) => {
        const comments = t.comments?.nodes || [];
        const first = comments[0];
        if (t.isResolved || !first || comments.some((c) => ours(c) && String(c.body).includes(ACCEPTED_MARK))) return false;
        if (ours(first) && String(first.body).includes(THREAD_MARK)) return BUGBOT_SEVERE.test(first.body);
        return isCodeRabbit(first.author?.login) && CR_SEVERE.test(first.body);
    });
}

const gh = (args) => { const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }); return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' }; };
const json = (run, args) => { const r = run(args); if (r.code) throw new Error(r.err || 'gh failed'); return JSON.parse(r.out); };

/** [{ number, url, paths, threads, body, ... }] for PRs merged since `since` with open findings, and the numbers that could not be read. */
export function scanMerged({ repo, since, run = gh, trusted = trustedLogins(run) }) {
    const [o, r] = repo.split('/');
    // Searched by merge date: a plain list is ordered by creation, so an old PR merged today could fall off the end.
    const prs = json(run, ['pr', 'list', '-R', repo, '--state', 'merged', '--search', `merged:>=${new Date(since).toISOString().slice(0, 10)}`,
        '--limit', '100', '--json', 'number,url,mergedAt,headRefName,headRefOid,isCrossRepository,labels']);
    const found = [], unread = [];
    for (const pr of prs.filter((p) => Date.parse(p.mergedAt) >= since)) {
        try {
            const data = json(run, ['api', 'graphql', '-f', `query=${QUERY}`, '-F', `o=${o}`, '-F', `r=${r}`, '-F', `n=${pr.number}`]);
            const { reviewThreads: all, reviews } = data.data.repository.pullRequest;
            const threads = actionableThreads(all.nodes, trusted);
            if (all.pageInfo?.hasNextPage) unread.push(pr.number); // an unseen thread could be open
            // With threads unread, a body finding cannot be told from one a thread already covers.
            const body = all.pageInfo?.hasNextPage ? [] : bodyFindings(reviews?.nodes, all.nodes, trusted);
            if (threads.length || body.length) found.push({ ...pr, paths: [...threads.map((t) => t.path), ...body.map((f) => f.file)], threads, body });
        } catch {
            unread.push(pr.number);
        }
    }
    return { found, unread };
}

export function main(argv = process.argv.slice(2), { run = gh, print = console.log, now = Date.now() } = {}) {
    const [repo, flag, value = '7'] = argv;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '') || (flag && flag !== '--days') || !/^\d+$/.test(value)) { print('usage: followup-scan.mjs <owner/repo> [--days 7]'); return 2; }
    let result;
    try {
        result = scanMerged({ repo, since: now - Number(value) * 86400_000, run });
    } catch (e) {
        print(`could not list merged PRs: ${String(e.message).slice(0, 200)}`);
        return 1;
    }
    for (const p of result.found) print(`#${p.number} ${p.paths.length} open finding(s): ${[...new Set(p.paths)].join(', ')} ${p.url}`);
    for (const n of result.unread) print(`#${n} could not read all review threads`);
    return result.unread.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
