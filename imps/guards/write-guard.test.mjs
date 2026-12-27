import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lostLines, writeGuardSettings, writeVerdict } from './write-guard.mjs';

const code = (from, to, indent = '') => Array.from({ length: to - from }, (_, i) => `${indent}const value${from + i} = compute(${from + i});`).join('\n');
const big = code(0, 300);
const call = (content, file_path = 'a.js', tool_name = 'Write') => ({ tool_name, cwd: '/w', tool_input: { file_path, content } });
const at = (f) => resolve('/w', f);
const fs = (files, changed = []) => ({
    read: (f) => { if (!(f in files)) throw new Error('ENOENT'); return files[f]; }, tracked: () => true, changed: () => changed,
});

test('a rewrite that loses code is refused, and says what would go', () => {
    const why = writeVerdict(call(code(0, 200)), fs({ [at('a.js')]: big }));
    assert.match(why, /replace all 300 lines of a\.js and drop 100 lines of code/);
    assert.match(why, /const value200 = compute\(200\);/);
    assert.match(why, /Use Edit/);
});

test('a refactor goes through: code kept, reformatted, reordered, or moved to a file the imp changed', () => {
    const files = { [at('a.js')]: big };
    assert.equal(writeVerdict(call(code(0, 300, '    ')), fs(files)), '', 'reformatted');
    assert.equal(writeVerdict(call(`${code(150, 300)}\n${code(0, 150)}\n${code(300, 360)}`), fs(files)), '', 'reordered and extended');
    assert.equal(writeVerdict(call(code(0, 275)), fs(files)), '', 'a small change in a rewrite');
    const moved = { ...files, [at('b.js')]: `export ${code(150, 300).replaceAll('\n', '\nexport ')}` };
    assert.equal(writeVerdict(call(code(0, 150)), fs(moved, [at('a.js'), at('b.js')])), '', 'moved first');
    assert.match(writeVerdict(call(code(0, 150)), fs(moved, [at('a.js')])), /drop 150 lines/, 'the old version of the same file does not count');
    assert.equal(lostLines(big, code(0, 299)).length, 1);
});

test('new, small and untracked files, other tools and odd input are allowed', () => {
    const files = { [at('a.js')]: big, [at('small.js')]: code(0, 50) };
    assert.equal(writeVerdict(call('x', 'new.js'), fs(files)), '');
    assert.equal(writeVerdict(call('x', 'small.js'), fs(files)), '');
    assert.equal(writeVerdict(call('x'), { ...fs(files), tracked: () => false }), '');
    assert.equal(writeVerdict(call('x', 'a.js', 'Edit'), fs(files)), '');
    for (const odd of [{}, undefined, { tool_name: 'Write' }]) assert.equal(writeVerdict(odd, fs(files)), '');
});

test('run as a hook: refuses a loss, allows the same write once the code is in another file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'write guard-'));
    const git = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
    const hook = (input) => spawnSync(process.execPath, [fileURLToPath(new URL('./write-guard.mjs', import.meta.url))], { input, encoding: 'utf8' });
    try {
        git('init', '-q');
        writeFileSync(join(dir, 'a.js'), big);
        const input = JSON.stringify({ tool_name: 'Write', cwd: dir, tool_input: { file_path: join(dir, 'a.js'), content: code(0, 150) } });
        assert.equal(hook(input).stdout, '', 'untracked');
        git('add', '-A');
        git('commit', '-qm', 'base');
        assert.equal(hook(input).stdout, '', 'the base of the branch is unknown');
        git('update-ref', 'refs/remotes/origin/HEAD', 'HEAD');
        const out = JSON.parse(hook(input).stdout).hookSpecificOutput;
        assert.equal(out.permissionDecision, 'deny');
        assert.match(out.permissionDecisionReason, /drop 150 lines/);
        writeFileSync(join(dir, 'b.js'), code(150, 300));
        assert.equal(hook(input).stdout, '', 'moved to an untracked file');
        git('add', '-A');
        git('commit', '-qm', 'move');
        assert.equal(hook(input).stdout, '', 'moved and committed');
        const junk = hook('not json');
        assert.deepEqual([junk.status, junk.stdout], [0, '']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the runner passes the hook to the worker, and the kill switch removes it', () => {
    const s = JSON.parse(writeGuardSettings({}, 'C:\\kit\\imps\\write-guard.mjs'));
    assert.equal(s.hooks.PreToolUse[0].matcher, 'Write');
    assert.equal(s.hooks.PreToolUse[0].hooks[0].command, 'node "C:/kit/imps/write-guard.mjs"');
    assert.match(s.hooks.PostToolUse[0].hooks[0].command, /guards\/syntax-guard\.mjs"$/);
    assert.equal(JSON.parse(writeGuardSettings({ IMPS_SYNTAX_GUARD: '0', IMPS_REWRITE_NOTE: '0' })).hooks.PostToolUse, undefined);
    assert.equal(writeGuardSettings({ IMPS_WRITE_GUARD: '0' }), null);
    assert.match(readFileSync(new URL('../runner-claude.mjs', import.meta.url), 'utf8'), /args\.push\('--settings', guardSettings\)/);
});
