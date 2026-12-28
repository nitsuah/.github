// Makes the Edit the model meant when its old_string is off only by indentation, blank trailing space or pasted line numbers.
// Of 474 failed Edits from 2026-12-24 to 12-27, 96 differed only in whitespace and 17 carried line numbers; the model was
// told what the file says and often missed again. It applies only to one unambiguous place, and only inside the worktree.
// think-cap.mjs calls it through edit-help.mjs. Kill switch: IMPS_EDIT_REPAIR=0.
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { syntaxVerdict } from './guards/syntax-guard.mjs';
import { MAX_FILE_BYTES } from './edit-help.mjs';

const NUMBERED = /^\s*\d+(?:\t|→)/;
const indentOf = (line) => line.match(/^[ \t]*/)[0];

/** The text without the "12<tab>" the Read tool shows, when every line has it. */
function unnumbered(text) {
    const lines = text.replace(/\n$/, '').split('\n');
    return lines.every((l) => !l.trim() || NUMBERED.test(l)) ? lines.map((l) => l.replace(NUMBERED, '')).join('\n') : text;
}

/**
 * new_string moved to the file's indentation, or null when that would be a guess. When the file is simply old_string shifted
 * by one prefix, every new line shifts with it. When the styles differ (spaces for tabs, 2 for 4), a new line is placed only
 * if it repeats an old line or uses an indentation that old_string already showed.
 */
function reindent(oldLines, fileLines, newLines) {
    const byIndent = new Map(), byText = new Map(), shifts = new Set();
    for (let i = 0; i < oldLines.length; i++) {
        if (!oldLines[i].trim()) continue;
        const from = indentOf(oldLines[i]), to = indentOf(fileLines[i]);
        if (byIndent.has(from) && byIndent.get(from) !== to) return null;
        byIndent.set(from, to);
        byText.set(oldLines[i].trim(), to);
        shifts.add(to.endsWith(from) ? to.slice(0, to.length - from.length) : null);
    }
    const [shift] = shifts.size === 1 ? shifts : [null];
    const out = [];
    for (const line of newLines) {
        if (!line.trim()) { out.push(line); continue; }
        const own = indentOf(line);
        // Spaces added under a tab-indented shift (or the reverse) would mix the two: not a shift we can trust.
        const fits = shift !== null && (!shift || !own || own[0] === shift[0]);
        const indent = fits ? shift + own : byText.get(line.trim()) ?? byIndent.get(own);
        if (indent === undefined) return null;
        out.push(indent + line.slice(own.length));
    }
    return out;
}

/** { old, text } for the file after the edit, or null when there is not exactly one place it can mean. */
export function repairedText(file, oldString, newString) {
    let old = oldString, fresh = newString;
    if (unnumbered(old) !== old) { old = unnumbered(old); fresh = unnumbered(fresh); }
    if (!old.trim() || old === fresh) return null;
    const exact = file.split(old).length - 1;
    if (exact) return exact === 1 ? { old, fresh, text: file.replace(old, () => fresh) } : null;
    const lines = file.split('\n');
    const wanted = old.replace(/\n$/, '').split('\n');
    const at = [];
    for (let i = 0; i + wanted.length <= lines.length && at.length < 2; i++) {
        if (wanted.every((l, k) => lines[i + k].trim() === l.trim())) at.push(i);
    }
    if (at.length !== 1) return null;
    const found = lines.slice(at[0], at[0] + wanted.length);
    const moved = fresh === '' ? [] : reindent(wanted, found, fresh.replace(/\n$/, '').split('\n'));
    if (!moved || moved.join('\n') === found.join('\n')) return null;
    return { old: found.join('\n'), fresh: moved.join('\n'), text: [...lines.slice(0, at[0]), ...moved, ...lines.slice(at[0] + wanted.length)].join('\n') };
}

/** Applies the edit to the file. Returns { old, fresh, note } to show as the call that worked, or null. */
export function repairEdit(args = {}, { cwd = '.', env = process.env, check = syntaxVerdict } = {}) {
    const { file_path: name, old_string: oldString, new_string: newString, replace_all: all } = args;
    if (env.IMPS_EDIT_REPAIR === '0' || all || !name || typeof oldString !== 'string' || typeof newString !== 'string') return null;
    const file = resolve(cwd, name);
    const inside = relative(resolve(cwd), file);
    if (!inside || inside.startsWith('..') || isAbsolute(inside) || inside.split(sep).some((p) => p === '.git' || p === '.claude' || p === 'node_modules')) return null;
    let raw;
    try { raw = readFileSync(file, 'utf8'); } catch { return null; }
    if (raw.length > MAX_FILE_BYTES || raw.includes('\uFFFD')) return null;
    const crlf = raw.includes('\r\n');
    const lf = (s) => s.replaceAll('\r\n', '\n');
    const done = repairedText(lf(raw), lf(oldString), lf(newString));
    if (!done) return null;
    writeFileSync(file, crlf ? done.text.replaceAll('\n', '\r\n') : done.text);
    let problem = '';
    try { problem = check({ tool_name: 'Edit', tool_input: { file_path: file }, cwd }); } catch { /* the gate still runs */ }
    const first = done.text.slice(0, done.text.indexOf(done.fresh)).split('\n').length;
    const note = `The file ${name} has been updated (old_string was matched ignoring indentation), from line ${first}. `
        + `Read it again before the next Edit of this file.${problem ? `\n${problem}` : ''}`;
    return { old: done.old, fresh: done.fresh, note };
}
