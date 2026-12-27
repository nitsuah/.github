// A lint failure that the linter itself can fix (formatting, import order) is fixed here by code. The imp is not allowed to run a
// formatter, so it retried by hand until its turn or time limit (farm-3j#576: 61 turns on `prettier --check`; fire#908, stash#608).
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** What eslint, prettier and ruff print when running them in write mode would help. */
export const FIXABLE = /fixable with|Code style issues found|Would reformat/i;

// -z prints paths as they are: keep their spaces.
const names = (r) => (r.code === 0 ? r.out.split('\0').filter(Boolean) : null);
const read = (path) => { try { return readFileSync(path); } catch { return null; } };

/**
 * Run `cmd` (the brief's format command) in the worktree, keeping changes only to files the imp itself changed.
 * `files` are the ones the formatter rewrote or removed; `problem` says when the others could not be put back.
 * Nothing is run when git cannot list the imp's files.
 */
export function autofix({ wt, baseSha, cmd, shell, git, run = spawnSync }) {
    const none = { files: [], problem: '' };
    if (!cmd || !baseSha) return none;
    // --no-renames: formatting must not change which paths belong to the task.
    const diff = () => names(git(wt, 'diff', '--name-only', '--no-renames', '-z', baseSha));
    const others = () => names(git(wt, 'ls-files', '--others', '--exclude-standard', '-z'));
    const tracked = diff();
    const untracked = others();
    if (!tracked || !untracked) return none;
    const mine = [...new Set([...tracked, ...untracked])];
    const before = new Map(mine.map((f) => [f, read(join(wt, f))]));
    run(cmd, { cwd: wt, shell, stdio: 'ignore', windowsHide: true, env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
    // A repo-wide format command also rewrites or creates files outside the task: put those back.
    const outside = (diff() || []).filter((f) => !before.has(f));
    let problem = '';
    if (outside.length) {
        const r = git(wt, 'restore', `--source=${baseSha}`, '--worktree', '--', ...outside);
        if (r.code !== 0) problem = `could not put back ${outside.join(', ')}; do not commit them`;
    }
    for (const f of others() || []) if (!before.has(f)) rmSync(join(wt, f), { force: true });
    const files = mine.filter((f) => {
        const a = before.get(f);
        const b = read(join(wt, f));
        return a && (!b || !a.equals(b));
    });
    return { files, problem };
}
