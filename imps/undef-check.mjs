// Undefined-call guard (after #545: dispatch.mjs called loadHomeConfig after it moved to dispatch-ctx.mjs, and
// every live run crashed while the suite stayed green). The kit has no package.json, so no eslint: this is a small
// dependency-free check, run by CI through undef-check.test.mjs. It reports every name a module CALLS (`name(`,
// `new Name(`) that the module never declares or imports and that is not a JS/Node global. Scope-insensitive on
// purpose: a name declared anywhere in the file counts, so it never false-alarms on scoping, and it still catches
// the cross-module move that broke dispatch. Bare non-call references are out of scope.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { kitFiles } from './kit-files.mjs';

// The running Node's own globals, plus the two call forms that are syntax.
const GLOBALS = new Set([...Object.getOwnPropertyNames(globalThis), 'import', 'super']);
const KEYWORDS = new Set('if for while switch catch function return typeof await yield void delete in of do else new case throw async instanceof'.split(' '));

/** The source with comments, string and regex bodies blanked; template `${...}` code is kept. */
export function codeOnly(src) {
    let out = '';
    let i = 0;
    const depth = []; // brace depth at each open template `${`
    let braces = 0;
    let prev = ''; // last significant char, to tell a regex `/` from division
    const n = src.length;
    while (i < n) {
        const c = src[i];
        const d = src[i + 1];
        if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue; }
        if (c === '/' && d === '*') { i = src.indexOf('*/', i + 2); i = i < 0 ? n : i + 2; out += ' '; continue; }
        if (c === '"' || c === "'") { i++; while (i < n && src[i] !== c) i += src[i] === '\\' ? 2 : 1; i++; out += '""'; prev = '"'; continue; }
        if (c === '`' || (c === '}' && depth.length && depth.at(-1) === braces)) {
            if (c === '}') depth.pop();
            i++;
            while (i < n && src[i] !== '`' && !(src[i] === '$' && src[i + 1] === '{')) i += src[i] === '\\' ? 2 : 1;
            if (src[i] === '$') { depth.push(braces); i += 2; out += '"+('; prev = '('; continue; }
            i++; out += '""'; prev = '"'; continue;
        }
        if (c === '/' && (!prev || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || /\b(?:return|typeof|case|in|of)\s*$/.test(out.slice(-8)))) {
            i++;
            let cls = false;
            while (i < n && (src[i] !== '/' || cls) && src[i] !== '\n') { if (src[i] === '[') cls = true; else if (src[i] === ']') cls = false; i += src[i] === '\\' ? 2 : 1; }
            i++; while (/[a-z]/i.test(src[i] || '')) i++;
            out += '""'; prev = '"'; continue;
        }
        if (c === '{') braces++;
        if (c === '}') braces--;
        out += c;
        if (!/\s/.test(c)) prev = c;
        i++;
    }
    return out;
}

const IDS = (text) => text.match(/[A-Za-z_$][\w$]*/g) || [];

/** A parameter list without its default expressions: `a, { b = f(), c: d } = {}` -> `a, { b, c: d }`. */
export function withoutDefaults(text) {
    let out = '';
    let depth = 0;
    let skipAt = -1; // depth at which a default expression started
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (skipAt < 0 && c === '=' && text[i + 1] !== '>' && text[i + 1] !== '=' && text[i - 1] !== '=') { skipAt = depth; out = out.trimEnd(); continue; }
        if ('([{'.includes(c)) depth++;
        if (')]}'.includes(c)) depth--;
        if (skipAt >= 0) {
            if (depth < skipAt || (depth === skipAt && c === ',')) skipAt = -1; else continue;
        }
        out += c;
    }
    return out;
}

/** The binding side of a `const|let|var` statement starting at `i`, without initialisers: `a = f(), { b = 1 } = x;` -> `a , { b }`. */
export function declarators(code, i) {
    let depth = 0;
    let j = i;
    for (; j < code.length; j++) {
        const ch = code[j];
        if ('([{'.includes(ch)) depth++;
        else if (')]}'.includes(ch) && --depth < 0) break;
        else if (depth === 0 && (ch === ';' || /^\s(?:of|in)\s/.test(code.slice(j, j + 4)))) break;
        // No semicolon: a line break ends the statement unless it clearly continues.
        else if (depth === 0 && ch === '\n' && !/[,=+\-*/&|?:<>.([{]\s*$/.test(code.slice(i, j)) && !/^\s*[,=+\-*/&|?:<>.()[\]}]/.test(code.slice(j + 1, j + 80))) break;
    }
    return withoutDefaults(code.slice(i, j));
}

/** Names a module declares anywhere: imports, functions, classes, variables (with destructuring), params, methods. */
export function declaredNames(code) {
    const names = new Set();
    const add = (text) => IDS(text).forEach((x) => names.add(x));
    for (const m of code.matchAll(/\bimport\s+([^'"]*?)\s+from\b/g)) add(m[1].replace(/\b\w+\s+as\b/g, ''));
    for (const m of code.matchAll(/\b(?:function\*?|class)\s+([\w$]+)/g)) names.add(m[1]);
    // Variables: every declarator in the statement (`let a, b;`), destructuring patterns with nesting and defaults.
    for (const m of code.matchAll(/\b(?:const|let|var)\s+/g)) add(declarators(code, m.index + m[0].length).replace(/\[[^\[\]]*\]\s*:/g, '').replace(/[\w$]+\s*:/g, ''));
    // Parameter lists, with nested parens in defaults: `function f(a, { log = () => {} } = {})`, `(a, b) =>`, and
    // methods `name(...) {` (object, class). A default's own references count as declared too: harmless.
    for (let i = code.indexOf('('); i >= 0; i = code.indexOf('(', i + 1)) {
        let depth = 0;
        let j = i;
        for (; j < code.length; j++) { if (code[j] === '(') depth++; else if (code[j] === ')' && --depth === 0) break; }
        const after = code.slice(j + 1, j + 40);
        const before = code.slice(Math.max(0, i - 60), i);
        const head = before.match(/([\w$]+)\s*$/)?.[1];
        const isFn = /\bfunction\*?\s*[\w$]*\s*$/.test(before) || /^\s*=>/.test(after) || (head && !KEYWORDS.has(head) && /^\s*\{/.test(after));
        if (!isFn) continue;
        if (head && !KEYWORDS.has(head) && /^\s*\{/.test(after)) names.add(head);
        add(withoutDefaults(code.slice(i + 1, j)).replace(/[\w$]+\s*:/g, ''));
    }
    for (const m of code.matchAll(/([\w$]+)\s*=>/g)) names.add(m[1]);
    for (const m of code.matchAll(/\bcatch\s*\(\s*([\w$]+)/g)) names.add(m[1]);
    return names;
}

/** Called names that are not declared, imported or global. */
export function undefinedCalls(src) {
    const code = codeOnly(src);
    const known = declaredNames(code);
    const out = new Set();
    // Lookbehind, so the `(` of an outer call is not consumed: log(missing()). A single dot is a member call, `...` is a spread.
    for (const m of code.matchAll(/(?<![\w$#])(?<!(?:^|[^.])\.\s*)([A-Za-z_$][\w$]*)\s*(?:\?\.\s*)?\(/g)) {
        const name = m[1];
        if (!KEYWORDS.has(name) && !GLOBALS.has(name) && !known.has(name)) out.add(name);
    }
    return [...out].sort();
}

/** { file: [names] } for every non-test module under `dir` (subfolders included) that calls something undefined. */
export function scanDir(dir) {
    const out = {};
    for (const f of kitFiles({ dir, ext: '.mjs', tests: false })) {
        const bad = undefinedCalls(readFileSync(join(dir, f), 'utf8'));
        if (bad.length) out[f] = bad;
    }
    return out;
}
