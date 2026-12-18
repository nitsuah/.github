#!/usr/bin/env node
// split-move: move line ranges of a file verbatim into a new module and wire the export/import, so a split is never retyped.
//   node imps/split-move.mjs <file> <start-end>[,..] <newfile>        (1-based, inclusive; add --dry-run to only check)
// Every moved line must come out identical (whitespace-insensitive; a leading `export ` may be added to a top-level
// declaration). An `export { x }` with no binding in the file that carries it fails the move.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const DECL = /^(export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;
const norm = (s) => s.replace(/\s+/g, '');
const lines = (t) => t.split(/\r?\n/);

export function parseRanges(spec, total) {
    const out = String(spec).split(',').map((p) => { const m = /^(\d+)-(\d+)$/.exec(p.trim()); return m ? [Number(m[1]), Number(m[2])] : null; });
    if (!out.length || out.some((r) => !r || r[0] < 1 || r[1] < r[0] || r[1] > total)) throw new Error(`bad ranges "${spec}" for a ${total}-line file`);
    return out.sort((a, b) => a[0] - b[0]).map(([a, b]) => [a - 1, b]); // [start, end) zero-based
}

/** Top-level declarations in `text`: [{ name, exported }]. Only column-0 declarations count. */
export const declared = (text) => lines(text).map((l) => DECL.exec(l)).filter(Boolean).map((m) => ({ name: m[3], exported: Boolean(m[1]), type: /^(interface|type)$/.test(m[2]) }));

/** Names bound in `text` by a top-level declaration or an import (default and namespace imports included). */
export function bound(text) {
    const names = new Set(declared(text).map((d) => d.name));
    for (const m of text.matchAll(/^import\s+([^;]+?)\s+from\s+['"][^'"]+['"]/gm)) for (const n of m[1].replace(/[{}*]/g, ' ').split(/[\s,]+/)) { if (n && n !== 'as' && n !== 'type') names.add(n); }
    for (const m of text.matchAll(/\bas\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
    return names;
}

/** Names exported by a bare `export { a, b as c }` (no `from`) that have no binding in `text`. */
export function danglingExports(text) {
    const have = bound(text);
    const out = [];
    for (const m of text.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}\s*(?!from)(?:;|$)/gm)) {
        for (const part of m[1].split(',')) { const local = part.trim().split(/\s+as\s+/)[0].replace(/^type\s+/, ''); if (local && !have.has(local)) out.push(local); }
    }
    return out;
}

/** Pure core: returns { source, moved } texts or throws. `spec` is the range string, `specifier` the import path. */
export function splitMove({ source, spec, specifier }) {
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    const src = lines(source);
    const ranges = parseRanges(spec, src.length);
    const take = new Set(ranges.flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + i)));
    const movedOrig = src.filter((_, i) => take.has(i));
    const rest = src.filter((_, i) => !take.has(i));
    const decls = declared(movedOrig.join('\n'));
    const movedLines = movedOrig.map((l) => { const m = DECL.exec(l); return m && !m[1] ? `export ${l}` : l; });
    // The byte-identity check: every moved line, minus a leading `export `, equals the original.
    movedLines.forEach((l, i) => { const o = movedOrig[i]; if (norm(l.replace(/^export\s+/, '')) !== norm(o.replace(/^export\s+/, ''))) throw new Error(`line ${i + 1} of the moved block differs from the original`); });
    const names = decls.map((d) => d.name);
    const values = decls.filter((d) => !d.type).map((d) => d.name), types = decls.filter((d) => d.type).map((d) => d.name);
    const used = (n) => new RegExp(`(?<![\\w$])${n.replace(/\$/g, '\\$')}(?![\\w$])`).test(rest.join('\n'));
    const imports = names.filter(used), reexport = decls.filter((d) => d.exported).map((d) => d.name);
    const movedText = movedLines.join(eol) + eol;
    // Leave the remainder with an import for what it still uses and a re-export of what was public.
    const wiring = [];
    if (imports.length) wiring.push(`import { ${imports.map((n) => (types.includes(n) && /\.tsx?$/.test(specifier) ? n : n)).join(', ')} } from '${specifier}';`);
    if (reexport.length) wiring.push(`export { ${reexport.join(', ')} } from '${specifier}';`);
    const lastImport = rest.reduce((at, l, i) => (/^import\s.+from\s+['"].+['"];?\s*$/.test(l) ? i : at), -1);
    rest.splice(lastImport + 1, 0, ...wiring);
    const out = rest.join(eol);
    // The moved block must stand on its own: anything it uses from the remainder has to be imported by hand, which
    // shows up as a dangling bare export. Both sides must have no `export { x }` without a binding.
    const bad = [...danglingExports(movedText).map((n) => `${n} (moved file)`), ...danglingExports(out).map((n) => `${n} (original)`)];
    if (bad.length) throw new Error(`export without a binding: ${bad.join(', ')}`);
    return { source: out, moved: movedText, names, values };
}

export function main(argv = process.argv.slice(2), { print = (s) => console.log(s) } = {}) {
    const dry = argv.includes('--dry-run');
    const [file, spec, newfile] = argv.filter((a) => !a.startsWith('--'));
    if (!file || !spec || !newfile) { print('usage: split-move.mjs <file> <start-end>[,..] <newfile> [--dry-run]'); return 2; }
    if (existsSync(newfile)) { print(`${newfile} already exists; split-move only creates new modules`); return 2; }
    try {
        const ext = extname(newfile), base = basename(newfile, ext);
        const rel = relative(dirname(file), join(dirname(newfile), /\.tsx?$/.test(ext) ? base : basename(newfile))).replace(/\\/g, '/');
        const r = splitMove({ source: readFileSync(file, 'utf8'), spec, specifier: rel.startsWith('.') ? rel : `./${rel}` });
        if (!dry) { writeFileSync(newfile, r.moved); writeFileSync(file, r.source); }
        print(JSON.stringify({ ok: true, moved: r.names, dry }));
        return 0;
    } catch (e) { print(JSON.stringify({ ok: false, error: e.message })); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
