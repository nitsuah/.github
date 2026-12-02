#!/usr/bin/env node
// PreToolUse hook for the worker's Write tool. On .github#560 an imp rewrote a 1,332-line file from memory in one Write and lost
// about 200 lines; the gate refused the diff, but the run was gone. Replacing a large file that git already tracks is refused
// with a message the imp sees at once, so it uses Edit. New files, small files and untracked files are not affected.
// Anything unexpected lets the call through: the gate is still behind it. Kill switch: IMPS_WRITE_GUARD=0.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const WRITE_MAX_LINES = 200;

/** The reason to refuse a Write, or '' to allow it. */
export function writeVerdict(input = {}, { read = (f) => readFileSync(f, 'utf8'), tracked = isTracked } = {}) {
    if (input.tool_name !== 'Write' || !input.tool_input?.file_path) return '';
    const file = resolve(input.cwd || '.', input.tool_input.file_path);
    let lines;
    try { lines = read(file).split('\n').length; } catch { return ''; } // a new file
    if (lines < WRITE_MAX_LINES || !tracked(file)) return '';
    return `${basename(file)} already exists and has ${lines} lines, so Write would replace all of it. Use Edit for just the lines you need to change. `
        + 'To move code out, Write the new file, then Edit this one to delete what moved.';
}

function isTracked(file) {
    return spawnSync('git', ['-C', dirname(file), 'ls-files', '--error-unmatch', '--', basename(file)], { windowsHide: true }).status === 0;
}

/** Settings for `claude -p --settings`, or null when the guard is off. The flag applies on top of --setting-sources. */
export function writeGuardSettings(env = process.env, script = join(dirname(fileURLToPath(import.meta.url)), 'write-guard.mjs')) {
    if (env.IMPS_WRITE_GUARD === '0') return null;
    const command = `node "${script.replaceAll('\\', '/')}"`;
    return JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command, timeout: 15 }] }] } });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    let reason = '';
    try { reason = writeVerdict(JSON.parse(readFileSync(0, 'utf8'))); } catch { /* let it through */ }
    if (reason) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}
