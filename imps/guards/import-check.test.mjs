import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { exportedNames } from './import-check.mjs';
import { syntaxVerdict } from './syntax-guard.mjs';

function repo(files, body) {
    const dir = mkdtempSync(join(tmpdir(), 'syntax guard-'));
    const git = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
    const put = (all) => { for (const [f, text] of Object.entries(all)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); } };
    const say = (f, tool_name = 'Edit') => syntaxVerdict({ tool_name, cwd: dir, tool_input: { file_path: join(dir, f) } });
    try {
        git('init', '-q');
        put(files);
        git('add', '-A');
        git('commit', '-qm', 'base');
        body({ dir, put, say, git });
    } finally { rmSync(dir, { recursive: true, force: true }); }
}

const lib = 'export const a = 1, b = 2;\nexport async function load() {}\nexport { a as c };\n';

test('a missing file or export is reported; what resolves, or cannot be told, is not', () => {
    repo({ 'lib.mjs': lib, 'star.mjs': 'export * from "./lib.mjs";\n', 'old.cjs.js': 'module.exports = {};\n', 't.ts': 'export const t = 1;\n', 'dir/index.js': '', '.gitignore': 'out/\n' }, ({ put, say }) => {
        const one = (text) => { put({ 'src/x.mjs': text }); return say('src/x.mjs'); };
        assert.match(one("import { a,\n  editRetryNudge as n } from '../lib.mjs';\n"), /x\.mjs:1: '\.\.\/lib\.mjs' does not provide an export named 'editRetryNudge'/);
        assert.match(one("\nimport './test-utils.js';\n"), /x\.mjs:2: cannot find '\.\/test-utils\.js'/);
        assert.match(one("const u = require('../nope');\n"), /cannot find '\.\.\/nope'/);
        assert.match(one("import d from '../lib.mjs';\n"), /export named 'default'/);
        assert.equal(one([
            "import { a, b, c, load } from '../lib.mjs';", "import * as all from '../lib.mjs';", "import { zz } from '../star.mjs';",
            "import { q } from '../old.cjs.js';", "import { t } from '../t.js';", "import '../dir';", "import cfg from '../out/local.js';",
            "// import './gone.js';", "const fixture = `\nimport { no } from './gone.js';\n`;", "const s = \"require('./gone')\";",
        ].join('\n')), '');
    });
});

test('a name a node: built-in does not export is reported, with where it lives', () => {
    repo({ 'x.mjs': '' }, ({ put, say }) => {
        const one = (text, file = 'x.mjs') => { put({ [file]: text }); return say(file); };
        assert.match(one("import { test, strict } from 'node:assert';\n"), /x\.mjs:1: 'node:assert' does not provide an export named 'test'; import it from 'node:test'/);
        assert.match(one("import { tmpdir, mkdtempSync } from 'node:fs';\n"), /named 'tmpdir'; import it from 'node:os'/);
        assert.match(one("import { require } from 'node:module';\n"), /named 'require'/);
        assert.equal(one([
            "import fs, { readFileSync as r } from 'node:fs';", "import { join } from 'node:path';", "import { strict as assert, equal } from 'node:assert';",
            "import { test, describe } from 'node:test';", "import { EventEmitter, once } from 'node:events';", "import { x } from 'node:no-such';",
            "import { y } from 'some-package';", "const s = \"import { nope } from 'node:fs'\";",
        ].join('\n')), '');
        assert.equal(one("import { Dirent, Nope } from 'node:fs';\n", 'x.ts'), '');
        assert.match(one("import { test } from 'node:assert';\nexport const v = <p>Hello</p>;\n", 'w.jsx'), /named 'test'/);
        assert.equal(one("export const v = <p>\n  import {test} from 'node:assert'\n</p>;\n", 'v.jsx'), '');
        assert.equal(one("export const v = <p>import {test} from 'node:assert' don't</p>;\n", 'u.jsx'), '');
    });
});

test('only problems the edit introduced are reported', () => {
    repo({ 'lib.mjs': lib, 'bad.mjs': 'f(;\n', 'x.mjs': "import { gone } from './lib.mjs';\n" }, ({ put, say, git }) => {
        put({ 'bad.mjs': 'g(;;\n', 'x.mjs': "import { gone } from './lib.mjs';\nimport './new.js';\n" });
        assert.equal(say('bad.mjs'), '');
        const why = say('x.mjs');
        assert.match(why, /new\.js/);
        assert.doesNotMatch(why, /gone/);
        // An export the branch removed is new, though the importing line is not.
        put({ 'x.mjs': "import { load } from './lib.mjs';\n" });
        git('commit', '-qam', 'use load');
        put({ 'lib.mjs': 'export const a = 1;\n', 'x.mjs': "import { load } from './lib.mjs';\nload();\n" });
        assert.match(say('x.mjs'), /export named 'load'/);
    });
});

test('exports are listed only when certain', () => {
    assert.deepEqual([...exportedNames(lib)].sort(), ['a', 'b', 'c', 'load']);
    assert.deepEqual([...exportedNames('export default class A {}\nexport class B {}\nexport * as ns from "./x";\nexport function* g() {}')], ['default', 'B', 'ns', 'g']);
    for (const unclear of ['export * from "./a";', 'export const { a } = o;', 'module.exports = 1;\nexport const a = 1;', 'const a = 1;']) assert.equal(exportedNames(unclear), null, unclear);
});

test('a call of a name that was never imported is reported, once it is new', () => {
    const old = "import { test } from 'node:test';\nlegacy();\n";
    repo({ 'a.test.mjs': old }, ({ put, say }) => {
        put({ 'a.test.mjs': `${old}test('t', async () => {\n  try { await readFileAsync('x'); } catch {}\n});\n` });
        const why = say('a.test.mjs');
        assert.match(why, /a\.test\.mjs:4: 'readFileAsync\(\)' is called but never imported or declared/);
        assert.doesNotMatch(why, /legacy|'test\(\)'/);
    });
});

test('host globals, plain scripts, JSX and declared names are not reported', () => {
    repo({}, ({ put, say }) => {
        const one = (f, text) => { put({ [f]: text }); return say(f, 'Write'); };
        assert.equal(one('a.js', "export const f = (g) => { g(); alert(1); new MutationObserver(f); new CustomEvent('e'); };\nit('x', () => describe());\n"), '');
        assert.equal(one('script.js', 'sharedHelper();\n'), '');
        assert.equal(one('view.js', 'export const v = () => <p>see (below)</p>;\n'), '');
        assert.equal(one('g.mjs', '/* global chrome, send */\nsend();\n'), '');
        assert.match(one('r.mjs', "const x = require('node:fs');\n"), /'require\(\)' is called/);
        assert.equal(one('d.mjs', 'export default (a) => a;\n'), '');
    });
});

test('comments, custom-element JSX and quoted methods stay silent; the line is the call, not a string', () => {
    repo({}, ({ put, say }) => {
        const one = (f, text) => { put({ [f]: text }); return say(f, 'Write'); };
        assert.equal(one('script.js', '/*\nexport const x = 1;\n*/\nsharedHelper();\n'), '');
        assert.equal(one('view.js', 'export const v = () => <my-element>click (here)</my-element>;\n'), '');
        assert.equal(one('q.mjs', 'export const o = { "run"(cb) { cb(); } };\n'), '');
        assert.equal(one('c.mjs', 'export const o = { [Symbol.iterator](cb) { cb(); } };\n'), '');
        assert.match(one('s.mjs', 'export const s = "missing()";\nmissing?.();\n'), /s\.mjs:2: 'missing\(\)'/);
    });
});
