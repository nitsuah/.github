// An extraction brief asks for code to be moved. Two of nine imp PRs on 2026-12-02 only copied it: ats-fill#336 added
// tracker-pay.js, left the originals in tracker-handlers.js and passed the gate, because the new tests only load the new file.
// Deterministic: no brief text is read, only the files. Kill switch: IMPS_MOVED_CHECK=0.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_PATH } from './lib.mjs';

const CODE = /\.(?:[cm]?[jt]sx?|py)$/;
const MIN_LINES = 8;
const MIN_SHARE = 0.6;

/** The lines that identify code: trimmed, long enough to mean something, not comments or imports, `export` ignored. */
export function codeLines(text = '') {
    return [...new Set(String(text).split('\n').map((l) => l.trim().replace(/^export (?:default )?/, ''))
        .filter((l) => l.length >= 15 && !/^(?:\/\/|\/?\*|#|import\b|from\b|const .*= require\()/.test(l)))];
}

/** New code files that mostly repeat code still present in another file: [{ file, source, lines }]. `files` maps path to text. */
export function copiedFiles(added = [], others = {}) {
    const out = [];
    for (const [file, text] of Object.entries(added)) {
        const mine = codeLines(text);
        for (const [source, body] of Object.entries(others)) {
            const theirs = new Set(codeLines(body));
            const lines = mine.filter((l) => theirs.has(l)).length;
            if (lines >= MIN_LINES && lines >= mine.length * MIN_SHARE) out.push({ file, source, lines });
        }
    }
    return out;
}

export const movedMessage = (found) => found.map((f) => `code copied, not moved: ${f.file} repeats ${f.lines} lines that are still in ${f.source}. `
    + `Delete them from ${f.source} and make it use ${f.file}, as the brief says.`).join('\n');

/**
 * The message for a worktree, or '' when nothing is wrong. Compares the code files added since `baseSha` (committed or not)
 * with the other files named in `allow:` that already existed. `git` is runner.mjs's git(wt, ...args).
 */
export function movedCheck({ wt, baseSha, allow = [], git, env = process.env }) {
    if (env.IMPS_MOVED_CHECK === '0' || !baseSha) return '';
    const isCode = (f) => CODE.test(f) && !TEST_PATH.test(f);
    const read = (f) => { try { return readFileSync(join(wt, f), 'utf8').replace(/\r/g, ''); } catch { return ''; } };
    const list = (...args) => git(wt, ...args).out.split(/\r?\n/).filter(Boolean);
    const added = [...new Set([...list('diff', '--name-only', '--no-renames', '--diff-filter=A', baseSha), ...list('ls-files', '--others', '--exclude-standard')])].filter(isCode);
    if (!added.length) return '';
    const others = allow.map((f) => f.trim()).filter((f) => isCode(f) && !added.includes(f));
    const texts = (files) => Object.fromEntries(files.map((f) => [f, read(f)]));
    return movedMessage(copiedFiles(texts(added), texts(others)));
}
