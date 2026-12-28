#!/usr/bin/env node
// Try a brief before it is queued: apply its exact steps to a scratch worktree of the newest default branch, then run its own
// test and lint there. Applying a brief by hand on 2026-12-27 found two defects brieflint had passed.
//   node imps/prove-brief.mjs <brief.md ...> [--code-dir ~/code]
// PROVEN  every step is exact and test + lint pass: the dispatcher lands it with no model (apply-lane.mjs)
// PARTIAL the exact steps fit; a model still has to write the rest, so nothing was run
// NOCODE  no exact steps: a model does all of it
// BROKEN  a step does not fit, or the test or lint fails (exit 1): do not queue it
import { existsSync, mkdtempSync, readFileSync, rmdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { applySteps, exactSteps } from './apply-lane.mjs';
import { extractBriefInput } from './brieflint.mjs';
import { impOutput } from './failure-excerpt.mjs';
import { briefShell } from './imp-worktree.mjs';
import { parseBrief } from './lib.mjs';
import { git } from './runner.mjs';

/** { verdict, why } for a brief on a clean worktree `wt`. The worktree is changed. */
export function proveIn(wt, text, { shell = briefShell, minutes = 10 } = {}) {
    const input = extractBriefInput(text);
    if (input.error) return { verdict: 'BROKEN', why: input.error };
    const { meta, body } = parseBrief(input.brief);
    const steps = exactSteps(body);
    if (!steps.edits.length && !steps.creates.length) return { verdict: 'NOCODE', why: 'no exact steps; a model does all of it' };
    let note = '';
    const done = applySteps({ wt, meta, body, log: (s) => { note = s; } });
    if (!done) return { verdict: 'BROKEN', why: note };
    if (!done.complete) return { verdict: 'PARTIAL', why: `${note}; test not run` };
    const fill = (s) => s.replaceAll('{wt}', wt.replaceAll('\\', '/')).replaceAll('{issue}', meta.issue || ''); // as runner.mjs loadBrief does
    if (!meta.test) return { verdict: 'BROKEN', why: 'no test: command' };
    for (const k of ['test', 'lint']) {
        if (!meta[k]) continue;
        const p = shell(wt, fill(meta[k]), minutes * 60_000);
        if (p.status !== 0) return { verdict: 'BROKEN', why: `${k} exit ${p.status ?? p.error?.code ?? 'killed'}\n${impOutput([p.stdout, p.stderr].filter(Boolean).join('\n'), 1)}` };
    }
    return { verdict: 'PROVEN', why: `${done.files.length} file(s); test${meta.lint ? ' and lint' : ''} pass` };
}

/** Proves one brief file against `repoDir` in a throwaway worktree, which is removed again. */
export function proveFile(file, { codeDir, shell, minutes } = {}) {
    const text = readFileSync(file, 'utf8');
    const repo = parseBrief(extractBriefInput(text).brief || text).meta.repo || '';
    const repoDir = join(codeDir, repo);
    if (!/^[\w.-]+$/.test(repo) || !existsSync(join(repoDir, '.git'))) return { verdict: 'BROKEN', why: `no checkout of "${repo}" in ${codeDir}` };
    if (git(repoDir, 'fetch', '-q', 'origin').code) return { verdict: 'BROKEN', why: 'git fetch failed' };
    const root = mkdtempSync(join(tmpdir(), 'prove-')), wt = join(root, 'wt');
    const add = git(repoDir, '-c', 'core.autocrlf=false', 'worktree', 'add', '-q', '--detach', wt, ['origin/HEAD', 'origin/main', 'origin/master'].find((b) => !git(repoDir, 'rev-parse', '-q', '--verify', b).code) || 'origin/HEAD'); // a clone may not record origin/HEAD
    try { return add.code ? { verdict: 'BROKEN', why: `could not make a worktree: ${add.err}` } : proveIn(wt, text, { shell, minutes }); }
    finally {
        git(repoDir, 'worktree', 'remove', '--force', wt);
        try { rmdirSync(root); } catch { /* not empty: a scanner still holds a file */ }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const args = process.argv.slice(2);
    const i = args.indexOf('--code-dir');
    const codeDir = i >= 0 ? args.splice(i, 2)[1] : join(homedir(), 'code');
    if (!args.length) { console.error('usage: node imps/prove-brief.mjs <brief.md ...> [--code-dir ~/code]'); process.exit(2); }
    let bad = 0;
    for (const file of args) {
        const r = proveFile(file, { codeDir });
        console.log(`${r.verdict.padEnd(7)} ${file}: ${r.why}`);
        if (r.verdict === 'BROKEN') bad++;
    }
    process.exit(bad ? 1 : 0);
}
