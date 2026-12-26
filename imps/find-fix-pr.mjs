#!/usr/bin/env node
// One open fix PR per failing workflow (.github#805). Before opening a PR that fixes a failing workflow run, look for an
// open one and push to its branch instead.
//   node imps/find-fix-pr.mjs <owner/repo> <workflow file, e.g. visual-docs.yml>
// Prints "#<number> <head branch> <url>", newest first. Exit 0: push to one of these. 3: none, open a PR.
// 1: could not tell, do not open one. 2: usage.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const FIELDS = 'number,url,headRefName,isCrossRepository,files';

/** Open same-repository PRs that change the workflow file, newest first. Pure. */
export function findOpenFixPrs(prs = [], workflow = '') {
    const path = `.github/workflows/${String(workflow).split(/[\\/]/).pop()}`;
    return prs.filter((p) => !p.isCrossRepository && (p.files || []).some((f) => f.path === path))
        .sort((a, b) => b.number - a.number);
}

const gh = (args) => { const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }); return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' }; };

export function main(argv = process.argv.slice(2), { run = gh, print = console.log } = {}) {
    const [repo, workflow] = argv;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '') || !/\.ya?ml$/.test(workflow || '')) { print('usage: find-fix-pr.mjs <owner/repo> <workflow.yml>'); return 2; }
    const r = run(['pr', 'list', '-R', repo, '--state', 'open', '--limit', '100', '--json', FIELDS]);
    let prs;
    try {
        if (r.code) throw new Error(r.err);
        prs = JSON.parse(r.out);
    } catch (e) {
        print(`could not list open PRs: ${String(e.message).slice(0, 200)}`);
        return 1;
    }
    const found = findOpenFixPrs(prs, workflow);
    for (const p of found) print(`#${p.number} ${p.headRefName} ${p.url}`);
    return found.length ? 0 : 3;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
