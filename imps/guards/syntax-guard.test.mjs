import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { syntaxGuardHook, syntaxVerdict } from './syntax-guard.mjs';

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

test('broken syntax is named with its line; good code of either module kind, JSX and JSONC are silent', () => {
    repo({ 'package.json': '{}' }, ({ put, say }) => {
        const one = (f, text) => { put({ [f]: text }); return say(f, 'Write'); };
        assert.match(one('a.mjs', 'const x = 1;\nreturn x;\n'), /a\.mjs:2: syntax error: Illegal return statement/);
        assert.match(one('b.js', 'import x from "y";\nconst = 1;\n'), /b\.js:2: syntax error/);
        assert.match(one('c.cjs', 'f(;\n'), /c\.cjs:1: syntax error/);
        assert.match(one('d.json', '{\n  "a": 1,\n}\n'), /d\.json:\d: syntax error/);
        assert.match(one('e.py', 'x = 1\ndef f(:\n'), /e\.py:2: syntax error/);
        for (const [f, text] of [['ok.js', 'import x from "y";\nexport default x;\n'], ['cjs.js', 'if (!process) return;\nmodule.exports = 1;\n'],
            ['jsx.js', 'export default () => <div>Don\'t</div>;\n'], ['tsconfig.json', '{ // c\n}'], ['ok.py', 'x = 1\n'], ['x.ts', 'let a: = ;']]) {
            assert.equal(one(f, text), '', f);
        }
    });
});

test('checking never runs the file', () => {
    repo({ 'package.json': '{"type":"module"}' }, ({ dir, put, say }) => {
        put({ 'a.js': `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(join(dir, 'ran'))}, '');\n`, 'b.py': `open(${JSON.stringify(join(dir, 'ran'))}, "w")\n` });
        assert.equal(say('a.js') + say('b.py'), '');
        assert.equal(existsSync(join(dir, 'ran')), false);
    });
});

test('run as a hook: blocks with a reason, and says nothing on odd input or outside a repo', () => {
    const hook = (input) => spawnSync(process.execPath, [fileURLToPath(new URL('./syntax-guard.mjs', import.meta.url))], { input, encoding: 'utf8' });
    const call = (dir, f) => JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Edit', cwd: dir, tool_input: { file_path: f }, tool_response: {} });
    repo({ 'a.mjs': 'export const a = 1;\n' }, ({ dir, put }) => {
        assert.equal(hook(call(dir, 'a.mjs')).stdout, '');
        put({ 'a.mjs': 'export const a = ;\n' });
        const out = JSON.parse(hook(call(dir, 'a.mjs')).stdout);
        assert.equal(out.decision, 'block');
        assert.match(out.reason, /a\.mjs:1: syntax error[\s\S]*before you run tests/);
        for (const odd of ['not json', '{}', call(dir, 'absent.mjs')]) assert.deepEqual([hook(odd).status, hook(odd).stdout], [0, '']);
    });
    const loose = mkdtempSync(join(tmpdir(), 'no repo-'));
    try {
        writeFileSync(join(loose, 'a.mjs'), 'f(;');
        assert.equal(hook(call(loose, 'a.mjs')).stdout, '');
    } finally { rmSync(loose, { recursive: true, force: true }); }
});

test('the hook entry follows the kill switch', () => {
    const entry = syntaxGuardHook({}, 'C:\\kit\\imps\\guards\\syntax-guard.mjs');
    assert.equal(entry.matcher, 'Edit|Write');
    assert.equal(entry.hooks[0].command, 'node "C:/kit/imps/guards/syntax-guard.mjs"');
    assert.equal(syntaxGuardHook({ IMPS_SYNTAX_GUARD: '0' }), null);
});
