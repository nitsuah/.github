import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyGitLf, GIT_LF_KEYS } from './git-lf.mjs';
import { cleanEnv } from './runner.mjs';

test('a checkout on a machine with autocrlf=true gets LF, and existing CRLF files stay clean', () => {
    const dir = mkdtempSync(join(tmpdir(), 'git-lf-'));
    const bare = Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_LF_KEYS.includes(k)));
    const git = (env, ...args) => String(spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env }).stdout || '').trim();
    try {
        git(bare, 'init', '-q');
        for (const [k, v] of [['user.name', 't'], ['user.email', 't@t'], ['core.autocrlf', 'true']]) git(bare, 'config', k, v);
        writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n');
        git(bare, 'add', '-A');
        git(bare, 'commit', '-qm', 'x');
        const checkout = (env) => { rmSync(join(dir, 'a.txt')); git(env, 'checkout', '--', 'a.txt'); return readFileSync(join(dir, 'a.txt'), 'utf8'); };
        const lf = applyGitLf({ ...bare, IMPS_GIT_LF: '' });
        assert.equal(checkout(bare), 'one\r\ntwo\r\n');
        writeFileSync(join(dir, 'a.txt'), 'one\r\ntwo\r\n');
        assert.equal(git(lf, 'diff', '--name-only'), '', 'a CRLF file is not a change');
        assert.equal(checkout(lf), 'one\ntwo\n');
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('existing git config in the environment and the kill switch are respected', () => {
    assert.deepEqual(applyGitLf({ GIT_CONFIG_COUNT: '2' }), { GIT_CONFIG_COUNT: '2' });
    assert.deepEqual(applyGitLf({ IMPS_GIT_LF: '0' }), { IMPS_GIT_LF: '0' });
});

test("runner.mjs applies it, and the imp's own git gets it too", () => {
    assert.match(readFileSync(new URL('./runner.mjs', import.meta.url), 'utf8'), /^applyGitLf\(\);$/m);
    const keys = (src) => GIT_LF_KEYS.map((k) => cleanEnv(src, {})[k]);
    assert.deepEqual(keys({ PATH: 'x' }), ['1', 'core.autocrlf', 'input']);
    assert.deepEqual(keys({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' }), ['1', 'core.autocrlf', 'input'], 'never half of another set');
    assert.deepEqual(keys({ IMPS_GIT_LF: '0' }), [undefined, undefined, undefined]);
});
