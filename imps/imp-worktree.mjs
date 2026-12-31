// imp.mjs worktree work the runner does itself: running a brief command, `mode: script` runs, and clearing
// whatever sits outside the run's accepted `allow:` list (scope.mjs).
// Moved out of imp.mjs unchanged.

import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { strayUntracked, outOfScopeTracked, inScopeChanged, tailOutput } from './lib.mjs';
import { DEFAULTS } from './defaults.mjs';
import { hiddenTestError } from './failure-excerpt.mjs';
import { git, gateShell, update, HOME } from './runner.mjs';
import { writeTelemetry, gateFailureSignatures } from './telemetry.mjs';
import { scopePaths, scopeProblem } from './scope.mjs';
import { removeRunContainers } from './run-cleanup.mjs';

/** A step's exit for the gate. A command killed by a signal has no status, and `null || …` once read as a pass. */
export const exitCode = (p) => p.status ?? 1;

/** The branch a brief is run and proven against: its own `base:`, else the clone's recorded default, else main. */
export const briefBase = (repoDir, meta) => meta.base || git(repoDir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').out.replace(/^origin\//, '') || 'main';

export { acceptScope } from './scope.mjs';

export const NL = String.fromCharCode(10);

function runShell(wt, cmd, timeoutMs) {
    return spawnSync(cmd, { cwd: wt, shell: gateShell(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, MSYS_NO_PATHCONV: '1' }, ...(timeoutMs ? { timeout: timeoutMs, killSignal: 'SIGKILL' } : {}) }); // nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true -- runs the brief's own test or lint command; that is the gate's job
}

/** Run a brief command in the worktree the same way the gate does; a hidden test error (failure-excerpt.mjs) is exit 1. */
export function briefShell(wt, cmd, timeoutMs) {
    const p = runShell(wt, cmd, timeoutMs);
    if (p.error?.code === 'ETIMEDOUT') removeRunContainers([wt]); // the shell died; its container did not
    return p.status === 0 && hiddenTestError(p.stdout) ? { ...p, status: 1 } : p;
}

/**
 * The scope the gate may act on, or null after recording why it may not. Nothing in the worktree is touched on
 * null. On success `meta.allow` becomes the recorded list, so every gate check reads the same one.
 */
export function gateScope(id, r, meta) {
    const why = scopeProblem(r.scope, meta.allow, r.brief);
    if (!why) {
        meta.allow = r.scope.paths.join(', ');
        return r.scope;
    }
    const reasons = [`scope not verified: ${why}; the gate stopped and left the worktree as it was`];
    const head = git(r.worktree, 'rev-parse', 'HEAD').out;
    // `scopeMissing` (a run from before the records) does not count against the issue (attempts.mjs, queue.mjs).
    update(id, { gate: { pass: false, scopeHeld: true, ...(r.scope ? {} : { scopeMissing: true }), reasons, files: [], lines: 0, head, at: new Date().toISOString() } });
    writeTelemetry({ home: HOME, runId: id, repo: r.repo, event: 'gate-end', outcome: 'gate-fail', failureSignatures: gateFailureSignatures(reasons) });
    console.log(`gate failed: ${reasons[0]}`);
    return null;
}

/**
 * A `mode: script` run: the brief's test command makes the change, and the
 * runner commits the changed files inside `allow:` (everything else is
 * restored or deleted). No model, no quota. The gate then runs as usual, so a
 * script that changes nothing fails "no commits" and a failing command fails
 * on its exit code. Returns the run's metrics.
 */
export function scriptRun(id, wt, bm, scope) {
    const t0 = Date.now();
    console.log(`script mode: ${bm.test}`);
    const limitMin = DEFAULTS.preflightMinutes;
    const p = briefShell(wt, bm.test, limitMin * 60_000);
    const out = [p.stdout, p.stderr].filter(Boolean).join(NL);
    process.stdout.write(tailOutput(out, 2000) + NL);
    const ran = p.status === 0 && !p.error;
    const allow = scopePaths(scope);
    removeStrayUntracked(wt, scope);
    revertOutOfScope(wt, scope);
    const files = inScopeChanged(porcelainStatus(wt, '--untracked-files=all'), allow);
    let committed = false;
    let gitFailure = null;
    let gitError = null;
    if (ran && files.length) {
        const failedAdd = files.find((f) => git(wt, 'add', '--', literal(f)).code);
        if (failedAdd) gitFailure = `git add failed for ${failedAdd}`;
        else {
            const subject = String(bm.commit || '').trim() || `chore: scripted update for #${bm.issue}`;
            const c = git(wt, 'commit', '-q', '-m', [subject, '', `Refs #${bm.issue}`, '', 'Co-Authored-By: 9router imp <noreply@anthropic.com>'].join(NL));
            committed = !c.code;
            // The reason is posted on the issue, so it stays a fixed phrase; git's own message (hooks can print
            // anything) is kept only in the ledger as gitError.
            if (!committed) { gitFailure = 'git commit failed'; gitError = String(c.err || '').split(NL)[0].slice(0, 160); }
        }
    }
    // Leave nothing behind for the gate's dirty check: the commit holds the only change.
    git(wt, 'reset', '-q', '--hard');
    git(wt, 'clean', '-qfd');
    const why = p.error?.code === 'ETIMEDOUT' ? `script command did not finish within ${limitMin} min`
        : p.error ? `script command could not start: ${p.error.code || 'spawn error'}`
        : p.status !== 0 ? `script command exited ${p.status}`
        : gitFailure ? `${gitFailure}; nothing committed`
        : committed ? `committed ${files.length} file(s)` : 'script changed no allowed file';
    console.log(`script mode: ${why}`);
    return {
        end: ran ? 'script' : 'script-failed', isError: !ran || !committed, turns: 0, toolTurns: 0, toolErrors: 0, tools: {},
        served: [], durationMs: Date.now() - t0, finalText: why, scriptFiles: files.length, ...(gitError ? { gitError } : {}), outputTail: tailOutput(out, 1200), unmetered: true,
    };
}

// A bracketed path (`app/[slug]/x`) is also a git glob that matches `app/s/x`: name exactly the one file.
const literal = (p) => `:(literal)${p}`;

/** Delete untracked files outside the accepted scope; returns what was removed. */
export function removeStrayUntracked(wt, scope) {
    const allow = scopePaths(scope);
    const strays = strayUntracked(porcelainStatus(wt, '--untracked-files=all'), allow);
    const removed = [];
    for (const p of strays) {
        const full = resolve(wt, p);
        // Never follow a path out of the worktree.
        if (!full.startsWith(resolve(wt))) continue;
        try { rmSync(full, { force: true }); removed.push(p); } catch { /* left for the dirty check */ }
    }
    return removed;
}

/**
 * `git status --porcelain` with its leading status columns intact. The shared
 * `git()` helper trims stdout, which turns a first entry of ` M a.js` into
 * `M a.js` and makes the path parser drop a character.
 */
export function porcelainStatus(wt, ...args) {
    const r = spawnSync('git', ['-C', wt, 'status', '--porcelain', ...args], { encoding: 'utf8', windowsHide: true });
    return r.status === 0 ? String(r.stdout || '').replace(/\r?\n$/, '') : '';
}

/** Restore tracked out-of-scope files to HEAD (unstaging first); returns what was restored. */
export function revertOutOfScope(wt, scope) {
    const allow = scopePaths(scope);
    const paths = outOfScopeTracked(porcelainStatus(wt), allow);
    const done = [];
    for (const p of paths) {
        git(wt, 'reset', '-q', '--', literal(p));
        if (!git(wt, 'checkout', 'HEAD', '--', literal(p)).code) done.push(p);
    }
    return done;
}
