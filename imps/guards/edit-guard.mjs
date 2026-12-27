#!/usr/bin/env node
// PreToolUse hook for the worker's Edit tool. Since 2026-12-24, in 64 runs, 286 Edits failed with "String to replace not found" and
// 105 with "old_string and new_string are exactly the same"; 139 times the very next move was another failed Edit, and most such
// runs burned their 15 minutes. The tool's own error says nothing about the file, so this one shows the imp what is there now.
// It only refuses what the Edit tool would refuse too. Matching here is looser than the tool's, so when in doubt the call goes
// through, as does anything unexpected. Kill switch: IMPS_EDIT_GUARD=0 (checked where the hook is registered).
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MAX_FILE_BYTES = 4_000_000;
export const SHOWN_LINES = 40;
export const SHOWN_CHARS = 3000;
const SHOWN_MATCHES = 5;
const DONE_MIN_CHARS = 20; // a shorter new_string ("}", "return x;") can be in a file without the change being made

/** The reason to refuse an Edit, or '' to allow it. */
export function editVerdict(input = {}, { read = readText } = {}) {
    const args = input?.tool_input;
    if (input?.tool_name !== 'Edit' || !args?.file_path) return '';
    const { old_string: oldText, new_string: newText } = args;
    if (typeof oldText !== 'string' || typeof newText !== 'string' || !oldText) return '';
    const file = resolve(input.cwd || '.', args.file_path);
    if (/\.ipynb$/i.test(file)) return '';
    let text;
    try { text = read(file); } catch { return ''; } // new or unreadable
    if (unread(input.transcript_path, input.cwd, file, read)) return ''; // the tool says to Read it first
    const lf = toLf(text);
    const old = toLf(oldText);
    const name = args.file_path;

    if (oldText === newText) {
        const there = loose(lf).includes(loose(old));
        return `old_string and new_string are identical, so this Edit would change nothing. That text is ${there ? 'already' : 'not'} in ${name}. `
            + (there ? 'If it is what you wanted, the change is made: run the test command. Otherwise send a new_string that differs.'
                : 'Make a different change (Read the file first), or run the test command.');
    }

    const count = lf.split(old).length - 1;
    if (count === 1 || (count > 1 && String(args.replace_all) === 'true')) return '';
    if (count > 1) return ambiguous(lf, old, count, name);

    // Not there as written. The tool also matches across quote styles and rewrites some escaped tags, so allow those.
    if (loose(lf).includes(loose(old)) || /<\/?(fnr|[naores])>|< (META|EOT|SOS)|\n\n[HA]:/.test(oldText)) return '';
    const fresh = toLf(newText);
    const done = fresh.trim().length >= DONE_MIN_CHARS && loose(lf).includes(loose(fresh));
    return `old_string is not in ${name}, so this Edit would fail. `
        + (done ? 'Your new_string is already in the file: the change is already made. Do not send this Edit again; run the test command.\n' : '')
        + nearest(lf, old);
}

const toLf = (s) => String(s).replaceAll('\r\n', '\n');

/** Ignores what the tool may ignore: curly quotes, \uXXXX spelled out, and trailing blanks. */
const loose = (s) => s
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .split('\n').map((l) => l.trimEnd()).join('\n');

/** True only when the transcript is there and shows no Read or Write of this file. */
function unread(transcript, cwd, file, read) {
    let log;
    try { log = read(transcript); } catch { return false; }
    const key = (p) => (process.platform === 'win32' ? resolve(cwd || '.', p).toLowerCase() : resolve(cwd || '.', p));
    let calls = false;
    for (const line of log.split('\n')) {
        if (!line.includes('"tool_use"')) continue;
        let content;
        try { content = JSON.parse(line).message?.content; } catch { continue; }
        for (const c of Array.isArray(content) ? content : []) {
            if (c.type !== 'tool_use') continue;
            calls = true;
            if ((c.name === 'Read' || c.name === 'Write') && c.input?.file_path && key(c.input.file_path) === key(file)) return false;
        }
    }
    return calls;
}

function ambiguous(text, old, count, name) {
    const lines = text.split('\n');
    const span = old.replace(/\n$/, '').split('\n').length;
    const shown = [];
    for (let at = text.indexOf(old); at >= 0 && shown.length < SHOWN_MATCHES; at = text.indexOf(old, at + old.length)) {
        const first = text.slice(0, at).split('\n').length; // 1-based
        const [where, line] = first > 1 ? ['before', lines[first - 2]] : ['after', lines[first - 1 + span] ?? ''];
        shown.push(`Match at line ${first}; the line ${where} it is:\n${line.slice(0, 200)}`);
    }
    return `old_string matches ${count} places in ${name} and replace_all is not set, so this Edit would fail.\n${shown.join('\n')}\n`
        + 'Add the neighbouring line(s) of the one you mean to old_string (and keep them in new_string), or set replace_all to change every match.';
}

const words = (s) => s.match(/[A-Za-z0-9_$]{2,}/g) || [];

/** The stretch of the file that shares the most lines and words with old_string, as text that can be copied. */
function nearest(text, old) {
    const lines = text.split('\n');
    const wanted = old.split('\n').map((l) => l.trim()).filter(Boolean);
    const same = new Set(wanted);
    const vocabulary = new Set(wanted.flatMap(words));
    const scores = lines.map((l) => {
        const t = l.trim();
        if (!t) return 0;
        if (same.has(t)) return 1 + Math.min(t.length, 80) / 20;
        const w = words(t.slice(0, 500));
        const hits = w.filter((x) => vocabulary.has(x)).length;
        return hits ? (hits * hits) / w.length / 2 : 0;
    });
    const size = Math.min(old.replace(/\n$/, '').split('\n').length, SHOWN_LINES - 4);
    let sum = 0, best = 0, start = -1;
    for (let i = 0; i < lines.length; i++) {
        sum += scores[i] - (i >= size ? scores[i - size] : 0);
        if (sum > best + 1e-9) { best = sum; start = Math.max(0, i - size + 1); }
    }
    if (start < 0) return 'Nothing in the file resembles it. Grep for a word you expect there, or Read the file, before you Edit again.';
    // Widening the window: two lines each side.
    const from = Math.max(0, start - 2);
    const shown = [];
    let chars = 0;
    for (let i = from; i < Math.min(lines.length, start + size + 2); i++) {
        chars += lines[i].length + 1;
        if (chars > SHOWN_CHARS && shown.length) break;
        shown.push(lines[i].slice(0, SHOWN_CHARS));
    }
    return `The closest text in the file NOW is lines ${from + 1}-${from + shown.length}, shown exactly between the markers. `
        + 'Copy old_string from it, without the marker lines:\n'
        + `<<<<<<<< current file\n${shown.join('\n')}\n>>>>>>>> end`;
}

/** A file as the Edit tool sees it. Throws for one too large to be worth reading. */
function readText(file) {
    if (statSync(file).size > MAX_FILE_BYTES) throw new Error('too large');
    const bytes = readFileSync(file);
    const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
    return bytes.toString(utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    let reason = '';
    try { reason = editVerdict(JSON.parse(readFileSync(0, 'utf8'))); } catch { /* let it through */ }
    if (reason) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}
