// imp.mjs worktree work the runner does itself: running a brief command, `mode: script` runs, and clearing
// whatever sits outside the brief's `allow:` list.
// Moved out of imp.mjs unchanged.

import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { strayUntracked, outOfScopeTracked, inScopeChanged, tailOutput } from './lib.mjs';
import { DEFAULTS } from './defaults.mjs';
import { git, gateShell } from './runner.mjs';

export const NL = String.fromCharCode(10);

/** Run a brief command in the worktree the same way the gate does. */
export function briefShell(wt, cmd, timeoutMs) {
    return spawnSync(cmd, { cwd: wt, shell: gateShell(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, MSYS_NO_PATHCONV: '1' }, ...(timeoutMs ? { timeout: timeoutMs, killSignal: 'SIGKILL' } : {}) });
}

/**
 * A `mode: script` run: the brief's test command makes the change, and the
 * runner commits the changed files inside `allow:` (everything else is
 * restored or deleted). No model, no quota. The gate then runs as usual, so a
 * script that changes nothing fails "no commits" and a failing command fails
 * on its exit code. Returns the run's metrics.
 */
export function scriptRun(id, wt, bm) {
    const t0 = Date.now();
    console.log(`script mode: ${bm.test}`);
    const limitMin = DEFAULTS.preflightMinutes;
    const p = briefShell(wt, bm.test, limitMin * 60_000);
    const out = [p.stdout, p.stderr].filter(Boolean).join(NL);
    process.stdout.write(tailOutput(out, 2000) + NL);
    const ran = p.status === 0 && !p.error;
    const allow = String(bm.allow || '').split(',').map((s) => s.trim()).filter(Boolean);
    removeStrayUntracked(wt, bm.allow);
    revertOutOfScope(wt, bm.allow);
    const files = inScopeChanged(porcelainStatus(wt, '--untracked-files=all'), allow);
    let committed = false;
    let gitFailure = null;
    let gitError = null;
    if (ran && files.length) {
        const failedAdd = files.find((f) => git(wt, 'add', '--', f).code);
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

/** Delete untracked files outside the brief's allow list; returns what was removed. */
export function removeStrayUntracked(wt, allowCsv) {
    const allow = String(allowCsv || '').split(',').map((s) => s.trim()).filter(Boolean);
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
export function revertOutOfScope(wt, allowCsv) {
    const allow = String(allowCsv || '').split(',').map((s) => s.trim()).filter(Boolean);
    const paths = outOfScopeTracked(porcelainStatus(wt), allow);
    const done = [];
    for (const p of paths) {
        git(wt, 'reset', '-q', '--', p);
        if (!git(wt, 'checkout', 'HEAD', '--', p).code) done.push(p);
    }
    return done;
}
