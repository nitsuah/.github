// Tells a worker what the file says NOW when its Edit failed. From 2026-12-24 to 12-27, in 64 runs, 286 Edits failed with
// "String to replace not found" and 105 with "old_string and new_string are exactly the same"; 139 times the next move was
// another failed Edit, and most such runs burned their 15 minutes. The tool's own error says nothing about the file.
// No Claude Code hook fires for these (the tool rejects its input first; checked on CLI 2.1.358), so think-cap.mjs, which
// every model request passes through, adds the text to the failed result (and see WRONG below). Kill switch: IMPS_EDIT_HELP=0.
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { repairEdit } from './edit-repair.mjs';

export const MAX_FILE_BYTES = 4_000_000;
export const SHOWN_LINES = 40;
export const SHOWN_CHARS = 3000;
const SHOWN_MATCHES = 5;
const DONE_MIN_CHARS = 20; // a shorter new_string ("}", "return x;") can be in a file without the change being made

const FAILED = /String to replace not found|No changes to make|matches of the string to replace/;
// These two mean the model's strings are wrong, so the whole call and its result leave its history and a plain note takes
// their place: a small model copies whatever call it sees there. Putting a placeholder in both strings (#1091) taught it to
// send that placeholder: 9 of the 13 no-op Edits of one run (2026-12-27). "matches N places" stays: that old_string is real text.
const WRONG = /String to replace not found|No changes to make/;

/**
 * Adds help to the failed Edits of a Messages request, in place. `seen` (tool id -> help) keeps an answer the same in every
 * later request, so the file is read once, right after the failure. Returns how many were added for the first time.
 */
export function helpFailedEdits(body, { seen, cwd = process.cwd(), read = readText, repair = repairEdit } = {}) {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const blocks = (m) => (Array.isArray(m?.content) ? m.content : []);
    const edits = new Map(messages.flatMap(blocks).filter((c) => c.type === 'tool_use' && c.name === 'Edit').map((c) => [c.id, c]));
    // New means the model has not answered it yet. The CLI can add a line of its own after the result (a budget note), so it need not be last.
    const fresh = new Set(messages.slice(messages.findLastIndex((m) => m?.role === 'assistant') + 1));
    const gone = new Map(); // tool id -> the note that replaces the call and its result
    let added = 0;
    for (const m of messages) for (const c of blocks(m)) {
        if (c.type !== 'tool_result' || !c.is_error || !edits.has(c.tool_use_id)) continue;
        const error = typeof c.content === 'string' ? c.content : blocks(c).map((b) => b.text || '').join('\n');
        if (!FAILED.test(error)) continue;
        if (!seen.has(c.tool_use_id)) {
            const { input } = edits.get(c.tool_use_id); // below, an old failure is left alone: the file has moved on
            const help = !fresh.has(m) ? '' : (WRONG.test(error) && repair(input, { cwd })) || editHelp(input, { cwd, read });
            seen.set(c.tool_use_id, help);
            if (help) added++;
        }
        const help = seen.get(c.tool_use_id);
        if (!help) continue;
        if (typeof help === 'object') { // the edit was made for it: show the call as one that worked
            Object.assign(edits.get(c.tool_use_id).input, { old_string: help.old, new_string: help.fresh });
            delete c.is_error;
            c.content = help.note;
            continue;
        }
        if (!WRONG.test(error)) { c.content = `${error}\n${help}`; continue; }
        gone.set(c.tool_use_id, `Your Edit of ${edits.get(c.tool_use_id).input.file_path} failed and changed nothing.\n${help}`);
    }
    if (gone.size) body.messages = without(messages, gone);
    return added;
}

/** The messages without those calls: each result becomes its note, an emptied turn is dropped, and same-role turns are joined. */
function without(messages, gone) {
    const out = [];
    for (const m of messages) {
        let content = m.content;
        if (Array.isArray(content)) {
            content = content.flatMap((c) => {
                if (c.type === 'tool_use' && gone.has(c.id)) return [];
                if (c.type === 'tool_result' && gone.has(c.tool_use_id)) return [{ type: 'text', text: gone.get(c.tool_use_id) }];
                return [c];
            });
            // A turn that was only that call (and the thinking before it) has nothing left to say.
            if (m.role === 'assistant' && content.every((c) => /thinking/.test(c.type))) continue;
        }
        const last = out.at(-1);
        const joined = last?.role === m.role;
        if (joined) content = [last.content, content].flatMap((x) => (typeof x === 'string' ? [{ type: 'text', text: x }] : x));
        // The API wants a turn's tool results before its text.
        if (m.role === 'user' && Array.isArray(content)) content = content.toSorted((a, b) => (a.type !== 'tool_result') - (b.type !== 'tool_result'));
        if (joined) last.content = content;
        else out.push({ ...m, content });
    }
    return out;
}

/** What to say about an Edit that failed, or '' when there is nothing sure to say. */
export function editHelp(args = {}, { cwd = '.', read = readText } = {}) {
    if (!args?.file_path) return '';
    const { old_string: oldText, new_string: newText } = args;
    if (typeof oldText !== 'string' || typeof newText !== 'string' || !oldText) return '';
    const file = resolve(cwd, args.file_path);
    const inside = relative(resolve(cwd), file);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) return ''; // only files of this worktree
    let text;
    try { text = read(file); } catch { return ''; }
    const lf = toLf(text);
    const old = toLf(oldText);
    const name = args.file_path;

    if (oldText === newText) {
        const there = loose(lf).includes(loose(old));
        return `old_string and new_string are identical, so this Edit changes nothing. That text is ${there ? 'already' : 'not'} in ${name}. `
            + (there ? 'If it is what you wanted, the change is made: run the test command. Otherwise send a new_string that differs.'
                : 'Make a different change (Read the file first), or run the test command.');
    }

    const count = lf.split(old).length - 1;
    if (count === 1) return '';
    if (count > 1) return ambiguous(lf, old, count, name);
    const fresh = toLf(newText);
    const done = fresh.trim().length >= DONE_MIN_CHARS && loose(lf).includes(loose(fresh));
    return (done ? 'Your new_string is already in the file: the change is already made. Do not send this Edit again; run the test command.\n' : '')
        + nearest(lf, old);
}

const toLf = (s) => String(s).replaceAll('\r\n', '\n');

/** Ignores what the tool may ignore: curly quotes, \uXXXX spelled out, and trailing blanks. */
const loose = (s) => s
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .split('\n').map((l) => l.trimEnd()).join('\n');

function ambiguous(text, old, count, name) {
    const lines = text.split('\n');
    const span = old.replace(/\n$/, '').split('\n').length;
    const shown = [];
    for (let at = text.indexOf(old); at >= 0 && shown.length < SHOWN_MATCHES; at = text.indexOf(old, at + old.length)) {
        const first = text.slice(0, at).split('\n').length; // 1-based
        const [where, line] = first > 1 ? ['before', lines[first - 2]] : ['after', lines[first - 1 + span] ?? ''];
        shown.push(`Match at line ${first}; the line ${where} it is:\n${line.slice(0, 200)}`);
    }
    return `old_string matches ${count} places in ${name} and replace_all is not set.\n${shown.join('\n')}\n`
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
