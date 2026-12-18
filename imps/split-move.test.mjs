import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitMove, parseRanges, danglingExports, main } from './split-move.mjs';

const JS = ['import { a } from "./a.mjs";', 'export function keep() { return helper() + 1; }', '', 'function helper() {', '    return a;', '}', '', 'export const LIMIT = 5;', ''].join('\n');
const TS = ['import type { T } from "./t";', 'export interface Row { id: number }', 'export function keep(r: Row): number { return r.id; }', 'type Hidden = { x: T };', ''].join('\n');

test('JS: the block moves verbatim, the original imports what it still uses and re-exports what was public', () => {
    const r = splitMove({ source: JS, spec: '4-8', specifier: './helpers.mjs' });
    assert.match(r.moved, /^export function helper\(\) \{\n    return a;\n\}\n\nexport const LIMIT = 5;\n$/);
    assert.match(r.source, /import \{ helper \} from '\.\/helpers\.mjs';\nexport \{ LIMIT \} from '\.\/helpers\.mjs';/);
    assert.ok(!/return a;/.test(r.source));
    assert.deepEqual(r.names, ['helper', 'LIMIT']);
});

test('moved lines round-trip: removing the added `export ` gives back the original lines exactly', () => {
    const r = splitMove({ source: JS, spec: '4-6', specifier: './h.mjs' });
    const orig = JS.split('\n').slice(3, 6);
    assert.deepEqual(r.moved.trimEnd().split('\n').map((l) => l.replace(/^export /, '')), orig);
});

test('TS: interfaces and types move and are wired without an extension', () => {
    const r = splitMove({ source: TS, spec: '2-2,4-4', specifier: './rows' });
    assert.match(r.moved, /^export interface Row \{ id: number \}\nexport type Hidden = \{ x: T \};/);
    assert.match(r.source, /import \{ Row \} from '\.\/rows';\nexport \{ Row \} from '\.\/rows';/);
});

test('a bare `export { x }` with no binding fails the move, in either file', () => {
    const src = ['import { x } from "./x.mjs";', 'function f() {}', 'export { x, f };', ''].join('\n');
    assert.throws(() => splitMove({ source: src, spec: '1-2', specifier: './m.mjs' }), /export without a binding: x \(original\)/);
    assert.deepEqual(danglingExports('const a = 1;\nexport { a, b };'), ['b']);
    assert.deepEqual(danglingExports('export { a } from "./a.mjs";'), []);
});

test('bad ranges are refused', () => {
    assert.throws(() => parseRanges('3-2', 10), /bad ranges/);
    assert.throws(() => parseRanges('1-99', 10), /bad ranges/);
    assert.deepEqual(parseRanges('5-6,1-2', 10), [[0, 2], [4, 6]]);
});

test('CLI writes the new module, rewrites the original, refuses an existing target, and --dry-run touches nothing', () => {
    const d = mkdtempSync(join(tmpdir(), 'sm-'));
    try {
        const f = join(d, 'big.mjs'), n = join(d, 'part.mjs'), out = [];
        writeFileSync(f, JS);
        assert.equal(main([f, '4-6', n, '--dry-run'], { print: (s) => out.push(s) }), 0);
        assert.ok(!existsSync(n)); assert.equal(readFileSync(f, 'utf8'), JS);
        assert.equal(main([f, '4-6', n], { print: (s) => out.push(s) }), 0);
        assert.match(readFileSync(n, 'utf8'), /export function helper/);
        assert.match(readFileSync(f, 'utf8'), /from '\.\/part\.mjs'/);
        assert.equal(main([f, '1-1', n], { print: (s) => out.push(s) }), 2);
    } finally { rmSync(d, { recursive: true, force: true }); }
});
