#!/usr/bin/env node
// Fix-PR lookup for a failing workflow (.github#805). Stateless: every answer comes from GitHub.
//   node imps/find-fix-pr.mjs <owner/repo> <workflow file, e.g. visual-docs.yml>
//   Lists open fix PRs (defined below) that change the workflow file, newest first ("#<number> <head branch> <url>"), then:
//     0  push to one of those PRs; open none
//     3  none open and fewer than 3 fix attempts in the last 24 h: open one
//     4  none open and 3 or more fix attempts in the last 24 h: open none and stop. The attempts are printed.
//        Label the tracking issue imp:needs-brief with the failure log excerpt, or report to the owner's session if there is none.
//     1  could not tell (gh error, unreadable data): open none
//     2  usage
//   node imps/find-fix-pr.mjs <owner/repo> <workflow file> --superseded <merged PR number> [--close]
//     Lists open fix PRs on that workflow that are older than the merged PR: "close #<n> <url>" or "keep #<n>: <reason>".
//     --close also closes the "close" ones, with a comment naming the merged PR. It closes nothing and exits 1 unless the
//     merged PR is merged, the default branch's latest completed run of the workflow succeeded after that merge, and every
//     candidate's author and files can be read. Never deletes branches.
// A fix PR: same-repository, changes the workflow file, title starts with "fix" or head branch contains "fix" (any case).
// A docs file: under docs/ or ending in .md. Older means a lower PR number (numbers follow creation order).
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const FIELDS = 'number,url,headRefName,title,state,createdAt,isCrossRepository,files,author';
export const CAP = 3;
const DAY_MS = 24 * 3600_000;
const USAGE = 'usage: find-fix-pr.mjs <owner/repo> <workflow.yml> [--superseded <merged PR number> [--close]]';
const isDoc = (p) => p.startsWith('docs/') || /\.md$/i.test(p);
const msg = (e) => String(e.message).slice(0, 200);

export function workflowPath(workflow = '') {
    return `.github/workflows/${String(workflow).split(/[\\/]/).pop()}`;
}
const touches = (p, path) => (p.files || []).some((f) => f.path === path);
const isFixy = (p) => /^fix/i.test(p.title || '') || /fix/i.test(p.headRefName || '');

/** Open same-repository PRs that change the workflow file, newest first. Pure. */
export function findOpenFixPrs(prs = [], workflow = '') {
    const path = workflowPath(workflow);
    return prs.filter((p) => !p.isCrossRepository && touches(p, path)).sort((a, b) => b.number - a.number);
}

/** Fix attempts on the workflow in the last 24 h, any state, newest first. Throws if a createdAt cannot be read. Pure. */
export function findAttempts(prs = [], workflow = '', now = Date.now()) {
    const path = workflowPath(workflow);
    return prs.filter((p) => !p.isCrossRepository && touches(p, path) && isFixy(p))
        .filter((p) => {
            const t = Date.parse(p.createdAt);
            if (Number.isNaN(t)) throw new Error(`no createdAt on #${p.number}`);
            return now - t <= DAY_MS;
        })
        .sort((a, b) => b.number - a.number);
}

const gh = (args) => { const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }); return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' }; };

function ghJson(run, args) {
    const r = run(args);
    if (r.code) throw new Error(r.err || `gh ${args.slice(0, 2).join(' ')} exited ${r.code}`);
    return JSON.parse(r.out);
}

function listPrs(run, repo, state) {
    const prs = ghJson(run, ['pr', 'list', '-R', repo, '--state', state, '--limit', '100', '--json', FIELDS]);
    if (!Array.isArray(prs)) throw new Error('pr list output is not an array');
    return prs;
}

function lookup(repo, workflow, { run, print, now }) {
    let open;
    try { open = listPrs(run, repo, 'open'); } catch (e) { print(`could not list open PRs: ${msg(e)}`); return 1; }
    const found = findOpenFixPrs(open, workflow).filter(isFixy);
    if (found.length) { for (const p of found) print(`#${p.number} ${p.headRefName} ${p.url}`); return 0; }
    let attempts;
    try { attempts = findAttempts(listPrs(run, repo, 'all'), workflow, now); } catch (e) { print(`could not count fix attempts: ${msg(e)}`); return 1; }
    if (attempts.length < CAP) return 3;
    print(`${attempts.length} fix attempts in the last 24 h and none open: stop`);
    for (const p of attempts) print(`#${p.number} ${p.state} ${p.headRefName} ${p.url}`);
    return 4;
}

function superseded(repo, workflow, rest, { run, print, now }) {
    const n = rest[0] === '--superseded' && /^[1-9]\d*$/.test(rest[1] || '') ? Number(rest[1]) : 0;
    const close = rest[2] === '--close';
    if (!n || rest.length !== (close ? 3 : 2)) { print(USAGE); return 2; }
    const path = workflowPath(workflow);
    try {
        const merged = ghJson(run, ['pr', 'view', String(n), '-R', repo, '--json', 'number,state,mergedAt,url']);
        if (merged.state !== 'MERGED' || Number.isNaN(Date.parse(merged.mergedAt))) throw new Error(`#${n} is not a merged PR`);
        const branch = ghJson(run, ['repo', 'view', repo, '--json', 'defaultBranchRef']).defaultBranchRef?.name;
        if (!branch) throw new Error('no default branch');
        const runs = ghJson(run, ['run', 'list', '-R', repo, '--workflow', path.split('/').pop(), '--branch', branch, '--status', 'completed', '--limit', '1', '--json', 'conclusion,createdAt,url']);
        if (!Array.isArray(runs) || runs.length !== 1) throw new Error(`no completed run of ${workflow} on ${branch}`);
        if (runs[0].conclusion !== 'success') throw new Error(`latest completed run of ${workflow} on ${branch} is ${runs[0].conclusion}`);
        if (!(Date.parse(runs[0].createdAt) > Date.parse(merged.mergedAt))) throw new Error(`latest green run of ${workflow} is not after the merge`);
        const older = listPrs(run, repo, 'open').filter((p) => !p.isCrossRepository && isFixy(p) && p.number < n);
        for (const p of older) if (!Array.isArray(p.files) || p.files.some((f) => typeof f.path !== 'string')) throw new Error(`cannot read files of #${p.number}`);
        const plan = older.filter((p) => touches(p, path)).sort((a, b) => b.number - a.number).map((p) => {
            if (typeof p.author?.login !== 'string') throw new Error(`cannot read author of #${p.number}`);
            if (p.author.is_bot === true || p.author.login.endsWith('[bot]')) return { p, skip: 'bot author' };
            const outside = p.files.map((f) => f.path).find((x) => x !== path && !isDoc(x));
            return { p, skip: outside ? `changes ${outside}` : null };
        });
        for (const { p, skip } of plan) print(skip ? `keep #${p.number}: ${skip}` : `close #${p.number} ${p.url}`);
        if (!close) return 0;
        for (const { p } of plan.filter((x) => !x.skip)) {
            const body = `Superseded by #${n}, which merged into ${branch}. Closing this fix PR: the merged change covers this workflow. The branch is left in place.`;
            const r = run(['pr', 'close', String(p.number), '-R', repo, '--comment', body]);
            if (r.code) { print(`could not close #${p.number}: ${r.err || r.code}`); return 1; }
            print(`closed #${p.number}`);
        }
        return 0;
    } catch (e) {
        print(`could not supersede on the basis of #${n}; closed nothing: ${msg(e)}`);
        return 1;
    }
}

export function main(argv = process.argv.slice(2), { run = gh, print = console.log, now = Date.now() } = {}) {
    const [repo, workflow, ...rest] = argv;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '') || !/\.ya?ml$/.test(workflow || '')) { print(USAGE); return 2; }
    const opts = { run, print, now };
    return rest.length ? superseded(repo, workflow, rest, opts) : lookup(repo, workflow, opts);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
