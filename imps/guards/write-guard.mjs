#!/usr/bin/env node
// PreToolUse hook for the worker's Write tool. On .github#560 an imp rewrote a 1,332-line file from memory in one Write and
// dropped 413 lines of its code; kryptos#382 wiped a 1,132-line file three times. The gate refused them, but the runs were gone.
// A rewrite is judged by what it loses, not by its size: code that is kept, or that now lives in another file the imp changed,
// is a refactor and goes through. Of 22 rewrites of large files in the transcripts, 10 lost nothing (3 of them merged) and the
// other 12 lost 12% or more. A refusal shows the imp what would disappear and points it to Edit.
// Anything unexpected lets the call through: the gate is still behind it. Kill switch: IMPS_WRITE_GUARD=0.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { codeLines } from '../moved-check.mjs';
import { rewriteNoteHook } from './rewrite-note.mjs';
import { syntaxGuardHook } from './syntax-guard.mjs';

export const LARGE_FILE_LINES = 200;
export const LOST_MAX_SHARE = 0.1;
export const LOST_MIN_LINES = 10;

/** Code lines of `before` that are in neither `after` nor any of the `elsewhere` texts. */
export function lostLines(before, after, elsewhere = []) {
    const kept = new Set([after, ...elsewhere].flatMap((t) => codeLines(t)));
    return codeLines(before).filter((l) => !kept.has(l));
}

/** The reason to refuse a Write, or '' to allow it. */
export function writeVerdict(input = {}, { read = (f) => readFileSync(f, 'utf8'), tracked = isTracked, changed = changedFiles } = {}) {
    if (input.tool_name !== 'Write' || !input.tool_input?.file_path) return '';
    const file = resolve(input.cwd || '.', input.tool_input.file_path);
    let before;
    try { before = read(file); } catch { return ''; } // a new file
    const lines = before.split('\n').length;
    if (lines < LARGE_FILE_LINES || !tracked(file)) return '';
    const after = String(input.tool_input.content ?? '');
    const tooMany = (lost) => lost.length > Math.max(LOST_MIN_LINES, codeLines(before).length * LOST_MAX_SHARE);
    if (!tooMany(lostLines(before, after))) return '';
    const branch = changed(file);
    if (!branch) return ''; // cannot tell what was moved, so don't guess
    const others = branch.filter((f) => f !== file).flatMap((f) => { try { return [read(f)]; } catch { return []; } });
    const lost = lostLines(before, after, others);
    if (!tooMany(lost)) return '';
    return `This Write would replace all ${lines} lines of ${basename(file)} and drop ${lost.length} lines of code that are not in the new version or in any other file you changed, for example:\n`
        + `${lost.slice(0, 4).map((l) => `  ${l.slice(0, 110)}`).join('\n')}\n`
        + 'Use Edit to change only the lines you need. If you are moving code out, Write the new file first, then Edit this one to delete what moved.';
}

const git = (dir, ...args) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true });
    return r.status === 0 ? String(r.stdout).trim() : null;
};
// A pathspec is relative to the -C folder, so this is exactly that file.
const isTracked = (file) => git(dirname(file), 'ls-files', '--error-unmatch', '--', basename(file)) !== null;

/** Files this branch changed, committed or not: where moved code can be. Null when the branch's base is unknown. */
export function changedFiles(file) {
    const root = git(dirname(file), 'rev-parse', '--show-toplevel');
    if (!root) return null;
    const base = git(root, 'merge-base', 'HEAD', 'origin/HEAD') || git(root, 'merge-base', 'HEAD', '@{upstream}');
    if (!base) return null;
    const names = [git(root, 'diff', '--name-only', base), git(root, 'ls-files', '--others', '--exclude-standard')];
    return [...new Set(names.flatMap((s) => (s || '').split(/\r?\n/)).filter(Boolean))].slice(0, 60).map((f) => resolve(root, f));
}

/** Settings for `claude -p --settings`, or null when the guard is off. The flag applies on top of --setting-sources. */
export function writeGuardSettings(env = process.env, script = join(dirname(fileURLToPath(import.meta.url)), 'write-guard.mjs')) {
    if (env.IMPS_WRITE_GUARD === '0') return null;
    const command = `node "${script.replaceAll('\\', '/')}"`;
    const bashScript = join(dirname(fileURLToPath(import.meta.url)), 'bash-guard.mjs').replaceAll('\\', '/');
    const bashCommand = `node "${bashScript}"`;
    const hooks = {
        PreToolUse: [
            { matcher: 'Write', hooks: [{ type: 'command', command, timeout: 15 }] }
        ]
    };
    if (env.IMPS_BASH_GUARD !== '0') {
        hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: bashCommand, timeout: 15 }] });
    }
    const after = [syntaxGuardHook(env), rewriteNoteHook(env)].filter(Boolean);
    if (after.length) hooks.PostToolUse = after;
    return JSON.stringify({ hooks });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    let reason = '';
    try { reason = writeVerdict(JSON.parse(readFileSync(0, 'utf8'))); } catch { /* let it through */ }
    if (reason) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}
