#!/usr/bin/env node
// PostToolUse hook for the worker's Write tool. From 2026-12-26 to 12-27, in 90 runs, 60 of 193 rewrites of an existing file
// changed nothing, and 76 more changed under a quarter of a file of 60 lines or more; those 76 held 72% of all rewritten text.
// A free model needs 1 to 2 minutes for one such reply and a run has 15. Runs with three or more rewrites passed 5 times in 30,
// the others 25 in 60. The tool only says "updated successfully", so this says what the rewrite did and what is faster.
// It never refuses anything. Kill switch: IMPS_REWRITE_NOTE=0.
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BIG_FILE_LINES = 60;
export const SMALL_CHANGE = 0.25;
// A model often drops the last newline or the CRLFs of a file it means to send back unchanged.
const plain = (text) => text.replaceAll('\r\n', '\n').trimEnd();

/** What to tell the model after a Write, or '' for nothing. */
export function rewriteNote(input = {}) {
    const done = input.tool_response;
    if (input.tool_name !== 'Write' || done?.type !== 'update' || !Array.isArray(done.structuredPatch)) return '';
    const after = String(input.tool_input?.content ?? '');
    const name = basename(String(input.tool_input?.file_path || 'the file'));
    const changed = done.structuredPatch.flatMap((h) => h.lines || []);
    const count = Math.max(changed.filter((l) => l.startsWith('+')).length, changed.filter((l) => l.startsWith('-')).length);
    if (typeof done.originalFile === 'string' && plain(done.originalFile) === plain(after)) {
        return `This Write changed nothing: ${name} already had this content. If a change is still missing, it was not in what you sent: use Edit on just those lines. If nothing is missing, run the test command.`;
    }
    if (!count) return '';
    const lines = after.split('\n').length;
    if (lines < BIG_FILE_LINES || count > lines * SMALL_CHANGE) return '';
    return `Saved. You sent all ${lines} lines of ${name} to change ${count}. Your time is limited and that is slow: for the next change to this file use Edit with only the lines that change.`;
}

/** The PostToolUse entry for `claude -p --settings`, or null when the note is off. */
export function rewriteNoteHook(env = process.env, script = fileURLToPath(import.meta.url)) {
    if (env.IMPS_REWRITE_NOTE === '0') return null;
    return { matcher: 'Write', hooks: [{ type: 'command', command: `node "${script.replaceAll('\\', '/')}"`, timeout: 15 }] };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    let note = '';
    try { note = rewriteNote(JSON.parse(readFileSync(0, 'utf8'))); } catch { /* say nothing */ }
    if (note) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note } }));
}
