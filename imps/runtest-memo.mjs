// runtest memo: an imp that re-runs the tests without changing a file gets the last result back at once,
// plus a nudge to edit first. Dec 1-2 runs called runtest 74 times in 29 failed runs; 21 of those calls came
// from runs that never edited a file, each one a full docker/npm test pass of wall time and a turn spent.
// The fingerprint is HEAD + the tracked diff + every untracked file's bytes + the brief's commands, so any
// edit, new file, commit or brief change runs the tests for real. Infra failures are never replayed.
// Kill switch: IMPS_RUNTEST_MEMO=0.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, isAbsolute } from 'node:path';

export const MEMO_MARK = 'runtest: no file changed since the last run';
export const memoEnabled = (env = process.env) => env.IMPS_RUNTEST_MEMO !== '0' && env.IMPS_RUNTEST_MEMO !== 'false';

/** Exit codes that are about the machine, not the code: never replay them. */
export function replayable(code, { spawnError = false } = {}) {
    if (spawnError || code == null) return false;
    return ![124, 125, 126, 127, 130, 137, 143, 217].includes(Number(code));
}

const gitOut = (wt, args) => {
    const r = spawnSync('git', args, { cwd: wt, encoding: 'buffer', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : null;
};

/** A hash of everything the tests could see change. null when git can't say (then never memoize). */
export function fingerprint(wt, commands = [], git = gitOut) {
    const head = git(wt, ['rev-parse', 'HEAD']);
    const diff = git(wt, ['diff', 'HEAD', '--no-ext-diff', '--binary']);
    const others = git(wt, ['ls-files', '--others', '--exclude-standard', '-z']);
    if (head == null || diff == null || others == null) return null;
    const h = createHash('sha256').update(head).update('\0').update(diff).update('\0').update(JSON.stringify(commands));
    for (const f of String(others).split('\0').filter(Boolean).sort()) {
        h.update(`\0${f}\0`);
        try { h.update(readFileSync(join(wt, f))); } catch { h.update('<unreadable>'); }
    }
    return h.digest('hex');
}

export function memoPath(wt, git = gitOut) {
    const p = String(git(wt, ['rev-parse', '--git-path', 'imps-runtest-memo.json']) || '').trim();
    if (!p) return null;
    return isAbsolute(p) ? p : join(wt, p);
}

export function readMemo(path) {
    try { const m = JSON.parse(readFileSync(path, 'utf8')); return m && typeof m === 'object' ? m : null; } catch { return null; }
}

/** Decide: replay the stored result, or run for real. */
export function decide(memo, fp) {
    if (!fp || !memo || memo.fp !== fp || !replayable(memo.code)) return { replay: false };
    return { replay: true, code: memo.code, output: String(memo.output || ''), runs: (memo.runs || 1), repeats: (memo.repeats || 0) + 1 };
}

export function replayText(d) {
    return `${MEMO_MARK} (exit ${d.code}, repeat ${d.repeats}). Same files give the same result, so the tests were not run again.\n`
        + 'Edit a file in scope (or commit) before running runtest again. The last output was:\n\n' + d.output;
}

export function writeMemo(path, memo) {
    try { writeFileSync(path, JSON.stringify(memo), { mode: 0o600 }); return true; } catch { return false; }
}
