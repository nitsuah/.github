// A lint failure that the linter itself can fix (formatting, import order) is fixed here by code. The imp is not allowed to run a
// formatter, so it retried by hand until its turn or time limit (farm-3j#576: 61 turns on `prettier --check`; fire#908, stash#608).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** What eslint, prettier and ruff print when running them in write mode would help. */
export const FIXABLE = /fixable with|Code style issues found|Would reformat/i;

const names = (r) => (r.code === 0 ? r.out.split('\0').map((s) => s.trim()).filter(Boolean) : null);
const read = (path) => { try { return readFileSync(path); } catch { return null; } };

/**
 * Run `cmd` (the brief's format command) in the worktree, keeping changes only to files the imp itself changed.
 * Returns the files the formatter rewrote; [] when it changed none of them or git could not list them (then nothing is run).
 */
export function autofix({ wt, baseSha, cmd, shell, git, run = spawnSync }) {
    if (!cmd || !baseSha) return [];
    const changed = () => names(git(wt, 'diff', '--name-only', '-z', '--diff-filter=AMR', baseSha));
    const tracked = changed();
    const untracked = names(git(wt, 'ls-files', '--others', '--exclude-standard', '-z'));
    if (!tracked || !untracked) return [];
    const mine = [...new Set([...tracked, ...untracked])];
    const before = new Map(mine.map((f) => [f, read(join(wt, f))]));
    const touchedBefore = new Set([...mine, ...(names(git(wt, 'diff', '--name-only', '-z', baseSha)) || [])]);
    run(cmd, { cwd: wt, shell, stdio: 'ignore', windowsHide: true, env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
    // A repo-wide format command also rewrites files outside the task: put those back.
    const others = (names(git(wt, 'diff', '--name-only', '-z', baseSha)) || []).filter((f) => !touchedBefore.has(f));
    if (others.length) git(wt, 'restore', `--source=${baseSha}`, '--worktree', '--', ...others);
    return mine.filter((f) => {
        const a = before.get(f);
        const b = read(join(wt, f));
        return a && b && !a.equals(b);
    });
}
