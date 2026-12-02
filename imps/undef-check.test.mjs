// CI runs `node --test imps/*.test.mjs`, so this is the undefined-name and syntax gate for the kit's modules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { codeOnly, declaredNames, scanDir, undefinedCalls, withoutDefaults } from './undef-check.mjs';

const DIR = fileURLToPath(new URL('.', import.meta.url));

test('no kit module calls a name it never declares or imports', () => {
    assert.deepEqual(scanDir(DIR), {}, 'import the name (or declare it) in the module that calls it');
});

test('every kit module parses (node --check)', () => {
    for (const f of readdirSync(DIR).filter((x) => x.endsWith('.mjs'))) {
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
