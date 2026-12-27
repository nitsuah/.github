// The import half of syntax-guard.mjs: does each relative import name a file, and each named import an export of it
// or of a `node:` built-in? Text only, no project code is imported or run. `export *`, CommonJS and any form not understood here are left alone.
import { dirname, extname, relative, resolve } from 'node:path';
import { declarators, undefinedCalls } from '../undef-check.mjs';

/** The source with comments and the insides of strings, templates and regexes blanked: same length, same lines. */
function mask(src) {
    const out = src.split('');
    const strings = new Map(); // opening quote's index -> value
    const open = []; // brace depth at each open template `${`
    let braces = 0, prev = '';
    const blank = (from, to) => { for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n') out[k] = ' '; };
    for (let i = 0; i < src.length; i++) {
        const c = src[i], d = src[i + 1];
        let j = i + 1;
        if (c === '/' && (d === '/' || d === '*')) {
            const end = src.indexOf(d === '/' ? '\n' : '*/', i + 2);
            j = end < 0 ? src.length : end + (d === '/' ? 0 : 2);
            blank(i, j); i = j - 1; continue;
        }
        if (c === '"' || c === "'") {
            while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
            strings.set(i, src.slice(i + 1, j)); blank(i + 1, j); i = j; prev = '"'; continue;
        }
        if (c === '`' || (c === '}' && open.length && open.at(-1) === braces)) {
            if (c === '}') open.pop();
            while (j < src.length && src[j] !== '`' && !(src[j] === '$' && src[j + 1] === '{')) j += src[j] === '\\' ? 2 : 1;
            blank(i + 1, j);
            if (src[j] === '$') { open.push(braces); j++; prev = '('; } else prev = '"';
            i = j; continue;
        }
        if (c === '/' && d !== '>' && (!prev || /[(,=:[!&|?{};+\-*%>~^]/.test(prev) || /\b(?:return|typeof|case)\s*$/.test(src.slice(Math.max(0, i - 8), i)))) {
            for (let cls = false; j < src.length && src[j] !== '\n' && (src[j] !== '/' || cls); j += src[j] === '\\' ? 2 : 1) { if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; }
            blank(i + 1, j); i = j; prev = '"'; continue;
        }
        if (c === '{') braces++;
        if (c === '}') braces--;
        if (!/\s/.test(c)) prev = c;
    }
    return { code: out.join(''), strings };
}

/** The names a module exports, or null when that cannot be told for sure. */
export function exportedNames(src) {
    const { code } = mask(src);
    if (/\bmodule\.exports\b|(?<![\w$.])exports\s*[.[=]/.test(code)) return null;
    const names = new Set();
    let seen = false;
    for (const m of code.matchAll(/(?<![\w$.])export(?![\w$])\s*/g)) {
        seen = true;
        const rest = code.slice(m.index + m[0].length);
        let hit;
        if (/^default(?![\w$])/.test(rest)) names.add('default');
        else if ((hit = rest.match(/^(?:async\s+)?(?:function(?![\w$])\s*\*?|class(?![\w$]))\s*([\w$]+)/))) names.add(hit[1]);
        else if ((hit = rest.match(/^\*\s*as\s+([\w$]+)/))) names.add(hit[1]);
        else if ((hit = rest.match(/^\{([\w$\s,]*)\}/))) for (const part of hit[1].split(',')) names.add(part.trim().split(/\s+/).at(-1));
        else if ((hit = rest.match(/^(?:const|let|var)\s+/))) {
            const bound = declarators(rest, hit[0].length);
            if (/[{[]/.test(bound.split(/[=(]/)[0])) return null; // destructuring
            for (const part of bound.split(',')) names.add(part.trim().match(/^[\w$]+/)?.[0]);
        } else return null; // `export *`, or a form this does not know
    }
    return seen ? names : null; // no export at all: CommonJS or a script
}

/** Static imports, re-exports, require() and import() of a relative path or a `node:` built-in: { spec, names, index }. */
function checkedImports(src) {
    const { code, strings } = mask(src);
    const forms = [
        /(?<![\w$.])import(?![\w$])\s*(type\s+)?([\w$\s{},*]*?)\s*(?<![\w$])from\s*(?=["'])/g,
        /(?<![\w$.])export(?![\w$])\s*(type\s+)?(\*(?:\s*as\s+[\w$]+)?|\{[\w$\s,]*\})\s*from\s*(?=["'])/g,
        /(?<![\w$.])import\s*(?=["'])/g,
        /(?<![\w$.])(?:require|import)\s*\(\s*(?=["'])(?=(?:"[^"]*"|'[^']*')\s*[),])/g,
    ];
    return forms.flatMap((re) => [...code.matchAll(re)].map((m) => {
        const spec = strings.get(m.index + m[0].length) ?? '';
        const clause = m[1] ? '' : m[2] || '';
        const braced = clause.match(/\{([^}]*)\}/)?.[1] || '';
        const names = braced.split(',').map((p) => p.trim().split(/\s+/)[0]).filter(Boolean);
        if (/^[\w$]+\s*(?:,|$)/.test(clause)) names.push('default');
        return { spec, names, index: m.index };
    })).filter((i) => /^(?:node:|\.\.?(\/|$))/.test(i.spec));
}

const EXTENSIONS = ['', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.d.ts', '.json', '.node', '.web.js', '.native.js', '.ios.js', '.android.js', '.web.tsx', '.native.tsx', '.ios.tsx', '.android.tsx', '.native.ts'];
const AS_TS = { '.js': ['.ts', '.tsx', '.d.ts'], '.jsx': ['.tsx'], '.mjs': ['.mts', '.d.mts'], '.cjs': ['.cts', '.d.cts'] };

/** The file an import names, '' when nothing is there. A folder counts as found. */
function target(from, spec, io) {
    const path = resolve(dirname(from), spec.replace(/[?#].*$/, ''));
    const ext = extname(path);
    const tries = [...EXTENSIONS.map((e) => path + e), ...(AS_TS[ext] || []).map((e) => path.slice(0, -ext.length) + e)];
    return tries.find((p) => io.kind(p) === 'file') || (io.kind(path) === 'dir' ? path : '');
}

// Where a model most often meant to import from, so the message can say so.
const COMMON = ['node:fs', 'node:fs/promises', 'node:path', 'node:os', 'node:child_process', 'node:util', 'node:url', 'node:test', 'node:assert', 'node:crypto', 'node:events', 'node:module', 'node:process'];
const builtin = (spec) => process.getBuiltinModule?.(spec); // undefined for a name this Node does not have

/** A named import a `node:` built-in does not have: the file throws SyntaxError before a single test runs. */
function builtinProblems(spec, names, line) {
    const mod = builtin(spec);
    if (!mod) return [];
    const has = new Set(['default', ...Object.keys(mod)]);
    return names.filter((n) => !has.has(n)).map((name) => {
        const from = COMMON.filter((c) => Object.keys(builtin(c) || {}).includes(name)).slice(0, 2);
        const hint = from.length ? `; import it from '${from.join("' or '")}'` : '';
        return { line, key: `${spec} ${name}`, message: `'${spec}' does not provide an export named '${name}'${hint}` };
    });
}

export function importProblems(file, src, { root, io, ignored }) {
    const out = [];
    for (const { spec, names, index } of checkedImports(src)) {
        const line = src.slice(0, index).split('\n').length;
        if (spec.startsWith('node:')) {
            // JSX text can read as an import statement, and all of it comes after the first tag: check what is above
            // that. The closing tag is no test, because an apostrophe in the text hides it from mask().
            const tag = mask(src).code.search(/<[A-Za-z>]/);
            if (/\.([mc]?js|jsx)$/.test(file) && (tag < 0 || index < tag)) out.push(...builtinProblems(spec, names, line));
            continue;
        }
        const found = target(file, spec, io);
        if (!found) {
            const path = resolve(dirname(file), spec);
            // Outside the repo or ignored (build output, local config): may well appear later.
            if (!relative(root, path).startsWith('..') && !ignored(dirname(file), spec)) out.push({ line, key: spec, message: `cannot find '${spec}' imported here` });
            continue;
        }
        if (!/\.(m?js|jsx)$/.test(file) || !/\.m?js$/.test(found) || relative(root, found).startsWith('..') || /node_modules/.test(found)) continue;
        if (io.kind(found.replace(/js$/, 'ts').replace(/\.(m?)ts$/, '.d.$1ts')) === 'file') continue;
        const text = io.read(found);
        const exported = text === null ? null : exportedNames(text);
        if (!exported) continue;
        for (const name of names.filter((n) => !exported.has(n))) {
            // A second opinion from the raw text, for anything the blanking got wrong.
            if (text.split('\n').some((l) => /^\s*export\b/.test(l) && l.split(/[^\w$]+/).includes(name))) continue;
            out.push({ line, key: `${spec} ${name}`, message: `'${spec}' does not provide an export named '${name}'` });
        }
    }
    return out;
}

// Names a browser or a test runner provides that this Node does not, so a call to one says nothing.
const HOST = new Set(('alert confirm prompt requestAnimationFrame cancelAnimationFrame requestIdleCallback getComputedStyle matchMedia '
    + 'scrollTo scrollBy open close focus blur print postMessage addEventListener removeEventListener dispatchEvent getSelection '
    + 'createImageBitmap importScripts define Image Audio Option DOMParser FileReader XMLHttpRequest XMLSerializer Worker SharedWorker '
    + 'Notification AudioContext OffscreenCanvas Path2D DataTransfer ClipboardItem CSSStyleSheet SpeechSynthesisUtterance ImageData EventSource '
    + 'describe it test suite expect before after beforeEach afterEach beforeAll afterAll vi jest '
    // Syntax that can stand before a `(`.
    + 'default extends with static').split(' '));
const HOST_LIKE = /^(?:HTML\w*Element|\w+(?:Event|Observer))$/;

// A name followed by `(` that is not a member call.
const CALL = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\?\.\s*)?\(/g;

/**
 * Calls of a name the file never declares or imports: a ReferenceError at run time, which an empty `catch` can hide
 * completely (security-program#258: the test polled with `readFileAsync`, and the imp only ever saw "actual ''").
 * ES modules only, because a plain script shares its globals with other files. JSX is left alone.
 */
export function uncalledProblems(file, src) {
    // mask() keeps code and tags and blanks comments and string text, at the same length.
    const { code } = mask(src);
    const esm = file.endsWith('.mjs') || (file.endsWith('.js') && /^\s*(?:import|export)\b/m.test(code));
    // Left alone: JSX text reads as code, and the scanner cannot see the parameters of a quoted or computed method.
    if (!esm || /<\/(?:[A-Za-z][\w.:-]*)?>/.test(code) || /["'\]]\s*\([^()]*\)\s*\{/.test(code)) return [];
    const declared = new Set([...src.matchAll(/\/\*\s*globals?\s+([^*]+)\*\//g)].flatMap((m) => m[1].split(/[\s,]+/).map((g) => g.split(':')[0])));
    const calls = [...code.matchAll(CALL)];
    return undefinedCalls(src)
        .filter((n) => !HOST.has(n) && !HOST_LIKE.test(n) && !declared.has(n) && !(n === 'require' && !file.endsWith('.mjs')))
        .map((n) => {
            const at = calls.find((m) => m[1] === n)?.index;
            const line = at === undefined ? 1 : code.slice(0, at).split('\n').length;
            return { line, key: `call ${n}`, message: `'${n}()' is called but never imported or declared in this file` };
        });
}
