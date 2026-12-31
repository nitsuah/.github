// Puts the failing lines of code under a failed run, and says when the same failure is back. The location was always in the
// output, buried in the runner's YAML: imps rewrote a whole test file ten times over one undeclared name
// (security-program#258, 25 of 253 transcripts since 12-24 hit the same error 4 or more times running).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const SOURCE = '(?:[mc]?[jt]sx?|py|ps1|sh)';
// `a/b.js:3:7`, `file:///app/a/b.mjs:3:7`, `a/b.py:3:` and tsc's `a/b.ts(3,7)`.
const SITE = new RegExp(`((?:file://)?(?:[A-Za-z]:)?[\\w./\\\\@~\\[\\]-]*\\.${SOURCE})(?::(\\d+)|\\((\\d+),\\d+\\))`, 'g');
const MAX_SITES = 2;
const AROUND = 2;

function inTree(wt, raw) {
    const root = resolve(wt).replaceAll('\\', '/');
    let p = raw.replace(/^file:\/\//, '').replaceAll('\\', '/');
    if (p.toLowerCase().startsWith(`${root.toLowerCase()}/`)) p = p.slice(root.length + 1);
    p = p.replace(/^\/app\//, '').replace(/^\.\//, '');
    if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split('/').some((s) => s === 'node_modules' || s === '..')) return '';
    const full = join(wt, p);
    return existsSync(full) && statSync(full).isFile() ? p : '';
}

// Drops the worktree's own prefix, so a space in it (`C:\Users\Jane Doe\...`) cannot cut the path in two.
function relativeTo(wt, line) {
    const root = resolve(wt).replaceAll('\\', '/');
    let out = line.replaceAll('\\', '/');
    for (const prefix of [`file:///${root}/`, `file://${root}/`, `${root}/`]) {
        for (let i; (i = out.toLowerCase().indexOf(prefix.toLowerCase())) >= 0;) out = out.slice(0, i) + out.slice(i + prefix.length);
    }
    return out;
}

/** Where in the worktree a failing output points, first ones first. TAP's `location:` is the test's first line, not the failure. */
export function failureSites(wt, output) {
    const sites = [];
    for (const line of String(output).replace(ANSI, '').split('\n')) {
        if (/^\s*location:/.test(line)) continue;
        for (const m of relativeTo(wt, line).matchAll(SITE)) {
            const file = inTree(wt, m[1]);
            const at = Number(m[2] || m[3]);
            if (!file || !at || sites.some((s) => s.file === file && Math.abs(s.line - at) <= AROUND)) continue;
            sites.push({ file, line: at });
            if (sites.length === MAX_SITES) return sites;
        }
    }
    return sites;
}

const UNDEFINED = /(?:ReferenceError: |error: '|NameError: name ')([A-Za-z_$][\w$]*)'? is not defined/;

// Plain word matching: a pattern built from the name is what Semgrep refuses.
const hasWord = (text, name) => text.split(/[^\w$]+/).includes(name);
const DECLARES = /(?:^|\s)(?:const|let|var|function|class|def|import)\s/;

/** Whether a line declares the name: left of the `=` after a keyword, or a bare assignment (Python). */
function declares(line, name) {
    const [left, ...rest] = line.split('=');
    if (DECLARES.test(left)) return hasWord(left, name);
    return left.trim() === name && rest.length > 0 && rest[0] !== '';
}

function nameNote(name, file, lines) {
    const i = lines.findIndex((l) => declares(l, name));
    return i < 0
        ? `\`${name}\` is used in ${file} but nothing there declares or imports it. Declare it before the line marked >, or use the name you meant.`
        : `\`${name}\` is declared at ${file}:${i + 1}, in a block the line marked > cannot see. Move the declaration out, or pass the value in.`;
}

/** The text to print after a failed step: the code at the failure, and what an undefined name means. '' when nothing is found. */
export function failureSite(wt, output) {
    const sites = failureSites(wt, output);
    const name = String(output).replace(ANSI, '').match(UNDEFINED)?.[1];
    const parts = [];
    let note = '';
    for (const { file, line } of sites) {
        const lines = readFileSync(join(wt, file), 'utf8').split(/\r?\n/);
        if (line > lines.length) continue;
        const from = Math.max(1, line - AROUND);
        const code = lines.slice(from - 1, line + AROUND).map((l, i) => `${from + i === line ? '>' : ' '} ${from + i}: ${l.slice(0, 200)}`);
        parts.push(`${file} line ${line}:\n${code.join('\n')}`);
        if (name && !note && hasWord(lines[line - 1], name)) note = nameNote(name, file, lines);
    }
    return parts.length ? [`── fix this first. The failure is here:`, ...parts, note].filter(Boolean).join('\n') : '';
}

/** What makes two failures the same one: the error messages, without paths, line numbers or timings. */
export function failureSignature(output) {
    const found = String(output).replace(ANSI, '').match(/error TS\d+[^\n]*|^\s*error: '[^\n]*|^\s*\w*(?:Error|Exception): [^\n]*|^\s*not ok \d+ - [^\n]*/gm) || [];
    return [...new Set(found.map((l) => l.trim().replace(/\d+/g, 'N')))].sort().join('|').slice(0, 600);
}

/** Said from the second run in a row that fails the same way after an edit. */
export function sameFailureNote(times) {
    return times < 2 ? '' : `── this is the same failure as the last run (${times} in a row): your change did not reach its cause. `
        + 'Do not rewrite the whole file. Read the line marked > above and change that line, or what it names.';
}
