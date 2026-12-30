#!/usr/bin/env node
// prove-green (.github#878): unit tests green is not "safe to merge". Workflows that only run on the merge to main (or
// behind a path filter) never ran on the PR, so a break shows up after the merge and gets reverted (vhs #329/#330: the
// "Visual docs" push-only workflow and the path-filtered "Fill Review UI" would have failed). This finds the workflows that
// would run on the merge but have no run on the PR head, dispatches them on the PR branch (workflow_dispatch), and reports.
//
//   node imps/prove-green.mjs <owner/repo> <pr> [--wait] [--timeout 20m] [--dry-run]
//   node imps/prove-green.mjs add-trigger <workflow.yml>      (adds workflow_dispatch to a workflow that lacks it)
//
// Idempotent: a repeat call finds the dispatched run for the same head sha and reports its result, so merge-sweep calls it
// once an hour without waiting. Kill switch for the sweep: IMPS_PROVE_GREEN=0. A lookup that fails waits for the next run.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const gh = (args) => { const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 }); return { code: r.status ?? 1, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }; };
const json = (run, args) => { const r = run(args); try { return r.code ? null : JSON.parse(r.out); } catch { return null; } };
const GOOD = new Set(['success', 'neutral', 'skipped']);

/** Which events fire the workflow: { push, pr, dispatch }. `push` means a push to main/master would run it. Text scan, no YAML parser. */
export function triggers(text) {
    const lines = String(text).split(/\r?\n/);
    const start = lines.findIndex((l) => /^["']?(on|true)["']?\s*:/.test(l));
    if (start < 0) return { push: false, pr: false, dispatch: false };
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) if (/^\S/.test(lines[i]) && !/^\s*#/.test(lines[i])) { end = i; break; }
    const block = lines.slice(start, end);
    const head = block[0].replace(/^[^:]*:\s*/, '');
    const flow = head && !head.startsWith('#') ? head : '';
    const keys = block.slice(1).map((l) => /^(\s{1,4})([\w-]+)\s*:/.exec(l)).filter(Boolean).map((m) => m[2]);
    const flowNames = flow.split(/[\s,[\]]+/).filter(Boolean);
    const has = (name) => flowNames.includes(name) || keys.includes(name);
    let push = has('push');
    if (push && !flow) { // a block-style push may be limited to branches or tags
        const i = block.findIndex((l) => /^\s{1,4}push\s*:/.test(l));
        const indent = /^\s*/.exec(block[i])[0].length;
        const body = [];
        for (let j = i + 1; j < block.length; j++) { if (block[j].trim() && /^\s*/.exec(block[j])[0].length <= indent) break; body.push(block[j]); }
        const text2 = body.join('\n');
        if (/branches\s*:/.test(text2)) push = /\b(main|master)\b|\*/.test(text2.slice(text2.search(/branches\s*:/)));
        else if (/tags\s*:/.test(text2)) push = false;
    }
    return { push, pr: has('pull_request') || has('pull_request_target'), dispatch: has('workflow_dispatch') };
}

/** Workflows that publish or deploy are never dispatched from a PR branch: running them would ship unmerged code. */
export const isDeploy = (name, path, text) => /deploy|pages|publish|release|cd\b/i.test(`${name} ${path}`) || /^\s*environment\s*:|pages\s*:\s*write|id-token\s*:\s*write/m.test(text);

/**
 * Why a workflow is not safe to dispatch from a PR branch, or '' when it is side-effect free (.github#896). An allowlist on the
 * file text, written to fail closed because there is no YAML parser here (a flow mapping, quoted scalar, spaced expression or a
 * comment can only cause an extra `unprovable`, never a dispatch): no secret other than GITHUB_TOKEN, no `: write` permission,
 * no `environment:`, no publish/deploy/push step, plus the name/path denylist (`isDeploy`) as an extra guard.
 */
export function sideEffects(name, path, text) {
    const t = String(text);
    if (isDeploy(name, path, t) || /sync|gist/i.test(`${name} ${path}`) || /["']?\benvironment["']?\s*:/.test(t)) return 'deploy-style name or environment';
    if (/\bsecrets\b/i.test(t.replace(/\bsecrets\s*\.\s*GITHUB_TOKEN\b/gi, ''))) return 'uses secrets';
    if (/["']?[\w-]+["']?\s*:\s*["']?write(?:-all)?\b/i.test(t) || /\bpermissions\s*:\s*["']?write-all\b/i.test(t)) return 'requests write permission';
    // Full-line comments and the run-local artifact actions cannot publish anything, so they do not count here.
    const steps = t.replace(/^\s*#.*$/gm, '').replace(/actions\/(?:upload|download)-artifact/g, '');
    if (/\bgit\b[^\n]*\bpush\b|\b(?:npm|pnpm|yarn|bun|cargo|twine|gem|helm|docker|rsync|scp|wrangler|vercel|netlify|firebase|aws|gcloud)\b[^\n]*\b(?:publish|push|upload|deploy|release|sync|cp|put)\b|\bgh\b[^\n]*\b(?:release|gist|push|create|edit|comment|merge|close|api)\b|\buses\s*:[^\n]*(?:deploy|publish|release|pages|gist|wrangler|firebase|netlify|vercel|upload|push|rsync|ssh)/i.test(steps)) return 'publishes or pushes';
    return '';
}

/** Adds `workflow_dispatch` to the workflow's `on:`; the text is returned unchanged when it already has one. */
export function withDispatchTrigger(text) {
    if (triggers(text).dispatch) return text;
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = text.split(/\r?\n/);
    const i = lines.findIndex((l) => /^["']?(on|true)["']?\s*:/.test(l));
    if (i < 0) return text;
    const rest = lines[i].replace(/^[^:]*:\s*/, '');
    if (!rest || rest.startsWith('#')) lines.splice(i + 1, 0, '  workflow_dispatch:');
    else if (rest.startsWith('[')) lines[i] = lines[i].replace(/\]\s*(#.*)?$/, ', workflow_dispatch]');
    else lines.splice(i, 1, lines[i].replace(/:\s*.*$/, ':'), `  ${rest.replace(/\s*#.*$/, '')}:`, '  workflow_dispatch:');
    return lines.join(eol);
}

/**
 * Verdict for one PR: { state: 'pass' | 'fail' | 'pending' | 'blocked', reason, results: [{ workflow, status }] }. Reads workflows
 * and runs through `run(args) -> { code, out }`. `dry` reads only (nothing is dispatched).
 */
export function proveGreen({ run = gh, repo, pr, dry = false } = {}) {
    const unread = (reason) => ({ state: 'pending', reason: `${reason} (pending)`, results: [] }); // unread is not "nothing to prove"
    const view = json(run, ['pr', 'view', String(pr), '-R', repo, '--json', 'headRefName,headRefOid']);
    const wf = json(run, ['api', `repos/${repo}/actions/workflows?per_page=100`]);
    if (!view || !wf) return unread('workflow lookup failed');
    const results = [];
    for (const w of (wf.workflows || []).filter((x) => x.state === 'active')) {
        const read = run(['api', `repos/${repo}/contents/${w.path}?ref=${view.headRefOid}`]);
        // A 404 is a workflow with no file on this head (GitHub's own `dynamic/` ones): nothing to read.
        if (read.code && !/404/.test(`${read.err} ${read.out}`)) return unread('workflow file lookup failed');
        let file = null;
        try { file = read.code ? null : JSON.parse(read.out); } catch { return unread('workflow file unreadable'); }
        if (!file?.content) continue;
        const text = Buffer.from(file.content, 'base64').toString('utf8');
        const t = triggers(text);
        if (!t.push) continue;
        const risky = sideEffects(w.name, w.path, text);
        if (risky) { results.push({ workflow: w.name, status: 'unprovable', reason: risky }); continue; } // left for a human or the lead; never dispatched
        const found = json(run, ['api', `repos/${repo}/actions/workflows/${w.id}/runs?head_sha=${view.headRefOid}&per_page=20`]); // REST: works on every gh version
        if (!found) return unread('run lookup failed');
        const runs = found.workflow_runs || [];
        const dispatched = runs.filter((r) => r.event === 'workflow_dispatch');
        if (runs.some((r) => r.event !== 'workflow_dispatch')) continue; // it already ran on the PR
        const last = dispatched[0];
        if (last) results.push({ workflow: w.name, status: last.status !== 'completed' ? 'pending' : GOOD.has(last.conclusion) ? 'pass' : 'fail' });
        else if (!t.dispatch) results.push({ workflow: w.name, status: 'needs-trigger' });
        else if (dry) results.push({ workflow: w.name, status: 'would-dispatch' });
        else results.push({ workflow: w.name, status: run(['workflow', 'run', String(w.id), '-R', repo, '--ref', view.headRefName]).code ? 'dispatch-failed' : 'pending' });
    }
    const names = (s) => results.filter((r) => r.status === s).map((r) => r.workflow).join(', ');
    if (names('fail')) return { state: 'fail', reason: `failed on the PR branch: ${names('fail')}`, results };
    if (names('needs-trigger')) return { state: 'blocked', reason: `main-only workflow without workflow_dispatch: ${names('needs-trigger')} (node imps/prove-green.mjs add-trigger <file>)`, results };
    const proved = results.filter((r) => r.status !== 'unprovable');
    const wait = results.filter((r) => ['pending', 'would-dispatch', 'dispatch-failed'].includes(r.status));
    if (wait.length) return { state: 'pending', reason: `proving: ${wait.map((r) => `${r.workflow} (${r.status})`).join(', ')}`, results };
    const skipped = results.length - proved.length ? `; ${results.length - proved.length} unprovable (side effects) left for a human` : '';
    return { state: 'pass', reason: (proved.length ? `${proved.length} main-only workflow(s) passed on the PR branch` : 'no main-only workflows to prove') + skipped, results };
}

export async function main(argv = process.argv.slice(2), { run = gh, print = (s) => console.log(s), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    const { values: o, positionals: [a, b] } = parseArgs({ args: argv, allowPositionals: true, options: { wait: { type: 'boolean' }, timeout: { type: 'string' }, 'dry-run': { type: 'boolean' } } });
    if (a === 'add-trigger' && b) { writeFileSync(b, withDispatchTrigger(readFileSync(b, 'utf8'))); print(`workflow_dispatch ensured in ${b}`); return 0; }
    if (!/^[^/\s]+\/[^/\s]+$/.test(a || '') || !/^\d+$/.test(b || '')) { print('usage: prove-green.mjs <owner/repo> <pr> [--wait] [--timeout 20m] [--dry-run] | add-trigger <workflow.yml>'); return 2; }
    const limit = Date.now() + (Number.parseInt(o.timeout, 10) || 20) * 60_000;
    let r = proveGreen({ run, repo: a, pr: b, dry: Boolean(o['dry-run']) });
    while (o.wait && r.state === 'pending' && Date.now() < limit) { await sleep(30_000); r = proveGreen({ run, repo: a, pr: b }); }
    print(JSON.stringify(r, null, 2));
    return r.state === 'pass' ? 0 : r.state === 'fail' ? 1 : 3;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
