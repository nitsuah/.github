import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeGuardSettings, writeVerdict, WRITE_MAX_LINES } from './write-guard.mjs';

const call = (file_path, tool_name = 'Write') => ({ tool_name, cwd: '/w', tool_input: { file_path, content: 'x' } });
const big = { read: () => 'l\n'.repeat(WRITE_MAX_LINES), tracked: () => true };

test('replacing a large tracked file is refused, with what to do instead', () => {
    assert.match(writeVerdict(call('src/a.js'), big), /^a\.js already exists and has 201 lines.*Use Edit/);
});

test('new, small and untracked files, other tools and odd input are allowed', () => {
    assert.equal(writeVerdict(call('a.js'), { ...big, read: () => { throw new Error('ENOENT'); } }), '');
    assert.equal(writeVerdict(call('a.js'), { ...big, read: () => 'l\n'.repeat(50) }), '');
    assert.equal(writeVerdict(call('a.js'), { ...big, tracked: () => false }), '');
    assert.equal(writeVerdict(call('a.js', 'Edit'), big), '');
    for (const odd of [{}, undefined, { tool_name: 'Write' }]) assert.equal(writeVerdict(odd, big), '');
});

test('run as a hook it denies through stdout, and stays silent otherwise', () => {
    const dir = mkdtempSync(join(tmpdir(), 'write-guard-'));
    const hook = (input) => spawnSync(process.execPath, [fileURLToPath(new URL('./write-guard.mjs', import.meta.url))], { input, encoding: 'utf8' });
    try {
        spawnSync('git', ['-C', dir, 'init', '-q']);
        writeFileSync(join(dir, 'big.js'), 'line\n'.repeat(300));
        const input = JSON.stringify({ tool_name: 'Write', cwd: dir, tool_input: { file_path: join(dir, 'big.js'), content: 'x' } });
        assert.equal(hook(input).stdout, '', 'untracked');
        spawnSync('git', ['-C', dir, 'add', 'big.js']);
        const out = JSON.parse(hook(input).stdout).hookSpecificOutput;
        assert.equal(out.permissionDecision, 'deny');
        assert.match(out.permissionDecisionReason, /301 lines/);
        const junk = hook('not json');
        assert.deepEqual([junk.status, junk.stdout], [0, '']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the runner passes the hook to the worker, and the kill switch removes it', () => {
    const s = JSON.parse(writeGuardSettings({}, 'C:\\kit\\imps\\write-guard.mjs'));
    assert.equal(s.hooks.PreToolUse[0].matcher, 'Write');
    assert.equal(s.hooks.PreToolUse[0].hooks[0].command, 'node "C:/kit/imps/write-guard.mjs"');
    assert.equal(writeGuardSettings({ IMPS_WRITE_GUARD: '0' }), null);
    assert.match(readFileSync(new URL('./runner.mjs', import.meta.url), 'utf8'), /args\.push\('--settings', guardSettings\)/);
});
