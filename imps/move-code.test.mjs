import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { moveCode, movable, parseImport, statements, uses } from './move-code.mjs';

const SRC = `import { join, sep as slash } from 'node:path';
import fs from 'node:fs';

// 🚀 the rate
const RATE = 2;

/** Doubles. */
function twice(n) {
  const re = /[/{]/g; // a brace in a regex
  return n * RATE + \`}\${'{'.replace(re, '').length}
// not a comment, and not top level
\`.length * 0;
}

export function price(n) {
  return twice(n) + join('a', 'b').length * 0;
}

export const label = (o) => ({ price: 1, slash, x: o.twice });

export default function main() {
  return price(2) + (fs ? 0 : 1);
}
`;

test('a move takes its private helpers and imports along, and both files still run the same', async () => {
    const r = moveCode({ text: SRC, names: ['price'], specifier: './price.mjs' });
    assert.deepEqual(r.names, ['RATE', 'twice', 'price']);
    const dir = mkdtempSync(join(tmpdir(), 'move-'));
    try {
        writeFileSync(join(dir, 'a.mjs'), r.source);
        writeFileSync(join(dir, 'price.mjs'), r.moved);
        const m = await import(pathToFileURL(join(dir, 'a.mjs')));
        assert.equal(m.default(), 4);
        assert.equal(m.price(3), 6);
        assert.deepEqual(Object.keys(m).sort(), ['default', 'label', 'price'], 'same public names, no new ones');
    } finally { rmSync(dir, { recursive: true, force: true }); }
    assert.match(r.moved, /^import \{ join \} from 'node:path';\n\n\/\/ 🚀 the rate\nexport const RATE/);
    assert.match(r.source, /^import \{ sep as slash \} from 'node:path';\nimport fs from 'node:fs';\nimport \{ price \} from '\.\/price\.mjs';\nexport \{ price \}/, 'unused import parts go, used ones stay');
    for (const l of SRC.split('\n').filter((x) => x.trim() && !x.startsWith('import'))) assert.ok((r.source + r.moved).includes(l), `lost: ${l}`);
});

test('types are wired as types, CRLF is kept, and a client directive is copied', () => {
    const ts = "'use client';\nimport type { T } from './t';\n\nexport interface Row { t: T }\nexport const id = (r: Row): Row => r;\nexport const n = 1;\n".replace(/\n/g, '\r\n');
    const r = moveCode({ text: ts, names: ['id'], specifier: './id' });
    assert.match(r.moved, /^'use client';\r\n\r\nimport type \{ T \} from '\.\/t';\r\n/);
    assert.match(r.source, /export \{ id \} from '\.\/id';\r\nexport type \{ Row \} from '\.\/id';/);
    assert.ok(!/[^\r]\n/.test(r.source + r.moved));
});

test('what cannot be moved exactly is refused', () => {
    const no = (text, names, why, maxLines) => assert.throws(() => moveCode({ text, names, specifier: './x', maxLines }), why);
    no('function a() {}\nwindow.a = a;\n', ['a'], /not an ES module/);
    no(SRC, ['main'], /default export/);
    no(SRC, ['nope'], /not a top-level declaration/);
    no(SRC, ['price'], /with its helpers is \d+ lines \(max 5\)/, 5);
    no('export let n = 0;\nexport const f = () => { n = 1; };\n', ['n'], /reassigned/);
    no('export const { a, b } = c;\nexport const d = 1;\n', ['a'], /not a top-level/);
    no('export function a() { return (1; }\nexport const b = {;\n', ['a'], /unbalanced/);
    assert.deepEqual(movable('export const a = 1;\nexport default 2;\n'), [{ name: 'a', lines: 1 }]);
    assert.throws(() => movable('export default 2;\n'), /nothing in it can be moved/);
});

test('names, imports and statements are read as code, not as text', () => {
    assert.equal(uses('x.foo; ({ foo: 1 })', 'foo'), false);
    assert.equal(uses('[...foo]', 'foo'), true);
    assert.equal(uses('a ? foo : b', 'foo'), true);
    assert.deepEqual(parseImport("import D, { a as b, type C } from 'm';").parts.map((p) => p.local), ['b', 'C', 'D']);
    assert.equal(parseImport("import './side.css';"), null);
    assert.deepEqual(statements(SRC).filter((s) => s.name).map((s) => s.name), ['RATE', 'twice', 'price', 'label', 'main']);
});
