// CI runs every `imps/**/*.test.mjs`, so this is the undefined-name and syntax gate for the kit's modules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { kitFiles } from './kit-files.mjs';
import { fileURLToPath } from 'node:url';
import { codeOnly, declaredNames, scanDir, undefinedCalls, withoutDefaults } from './undef-check.mjs';

const DIR = fileURLToPath(new URL('.', import.meta.url));

test('no kit module calls a name it never declares or imports', () => {
    assert.deepEqual(scanDir(DIR), {}, 'import the name (or declare it) in the module that calls it');
});

test('every kit module parses (node --check)', () => {
    const files = kitFiles({ ext: '.mjs' });
    for (const f of readdirSync(DIR).filter((x) => x.endsWith('.mjs'))) assert.ok(files.includes(f), `${f} is not scanned`);
    for (const f of files) {
        const r = spawnSync(process.execPath, ['--check', `${DIR}${f}`], { encoding: 'utf8' });
        assert.equal(r.status, 0, `${f}: ${r.stderr}`);
    }
});

test('the #545 shape is caught: a helper moved to another module but still called here', () => {
    const src = "import { HOME, log } from './dispatch-ctx.mjs';\nconst cfg = loadHomeConfig();\nlog(HOME, cfg);\n";
    assert.deepEqual(undefinedCalls(src), ['loadHomeConfig']);
    assert.deepEqual(undefinedCalls(`import { HOME, log, loadHomeConfig } from './dispatch-ctx.mjs';\n${src.split('\n').slice(1).join('\n')}`), []);
});

test('declared names: params with nested defaults, destructuring, methods, catch, arrows; globals and methods are fine', () => {
    const src = [
        "export function f(a, { log = () => {}, staleCheck = () => null } = {}) { log(a); return staleCheck(a); }",
        "const { values: o, rest } = parseArgs2();",
        "const timer = { stop() { clearInterval(1); } };",
        "try { JSON.parse('x'); } catch (e) { e.toString(); }",
        "const g = (x, cb) => cb(x); const h = y => y.trim(); timer.stop(); new Map(); new Foo();",
        "const t = `a ${missingInTemplate()} b`; // notCalled() in a comment",
        "const s = 'notCalled()'; const re = /x(y)/g;",
    ].join('\n');
    assert.deepEqual(undefinedCalls(src), ['Foo', 'missingInTemplate', 'parseArgs2']);
    assert.ok(declaredNames(codeOnly(src)).has('stop'));
    assert.doesNotMatch(codeOnly(src), /notCalled/);
});

test('a call inside a parameter default is still checked (bugbot on #554)', () => {
    assert.deepEqual(undefinedCalls('export function f(x = missing(), { y = other(1), z: w } = {}) { return x + y + w; }'), ['missing', 'other']);
    assert.equal(withoutDefaults('a, { b = f(1, 2), c: d } = {}, ...rest'), 'a, { b, c: d }, ...rest');
    assert.deepEqual(undefinedCalls('const g = (cb = () => null, n = 2) => cb(n);'), []);
});

test('nested, spread and constructor-argument calls are checked; member calls are not', () => {
    assert.deepEqual(undefinedCalls('if (a1()) {} console.log(b1()); String(c1(1)); new Map(d1()); const x = { ...e1() }; x.f1(); x?.g1(); x\n  .h1();'), ['a1', 'b1', 'c1', 'd1', 'e1']);
});

test('multiple declarators, nested destructuring and destructuring defaults are declarations', () => {
    const src = 'let a, b;\nconst { c: { d }, e = missing(), ...f } = JSON.parse(1);\nconst [g = 1, h] = [], i = 2;\nfor (const [j, k] of []) j(k);\na(); b(); d(); e(); f(); g(); h(); i();';
    assert.deepEqual(undefinedCalls(src), ['missing']);
});

test('runtime globals need no list', () => {
    assert.deepEqual(undefinedCalls('new Uint32Array(1); new Blob([]); new WeakRef({}); clearImmediate(1); new AggregateError([]);'), []);
});

test('call initialisers on the next line, computed keys and optional calls', () => {
    assert.deepEqual(undefinedCalls('const a = String\n(1), b = () => {};\nb();'), []);
    assert.deepEqual(undefinedCalls('const { [missing()]: fn, value: g } = {}; fn(); g();'), ['missing']);
    assert.deepEqual(undefinedCalls('missing?.(); const o = {}; o?.method(); o.cb?.();'), ['missing']);
});
