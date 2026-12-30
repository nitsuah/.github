// What a killed run leaves behind (#1108).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupKilledRun, removeRunContainers, stopTree } from './run-cleanup.mjs';
import { exitCode } from './imp-worktree.mjs';
import { isPidAlive } from './claims.mjs';

test('a gate step killed by a signal is a failure, not exit null', () => {
    assert.equal(exitCode({ status: null, signal: 'SIGKILL' }), 1);
    assert.equal(exitCode({ status: 0 }), 0);
});

test('only containers mounting this run\'s worktree are removed', () => {
    const calls = [];
    const run = (bin, args) => {
        calls.push([bin, ...args]);
        if (args[0] === 'ps') return { stdout: 'aaa\nbbb\n' };
        if (args[0] === 'inspect') return { stdout: 'aaa|/code/one-imp_1_2_one/app|\nbbb|/code/one|\nccc|/backup/one-imp_1_2_one|\n' };
        return { stdout: '' };
    };
    assert.deepEqual(removeRunContainers(['/code/one-imp_1_2_one'], run), ['aaa']);
    assert.deepEqual(calls.at(-1), ['docker', 'rm', '-f', 'aaa']);
    calls.length = 0;
    assert.deepEqual(removeRunContainers(['/code/one', null], run), []);
    assert.equal(calls.length, 0, 'a main checkout is never touched');
});

test('a killed run loses its git index lock', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'cleanup-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const wt = join(dir, 'one-imp_1_2_one');
    mkdirSync(wt);
    spawnSync('git', ['init', '-q', wt]);
    writeFileSync(join(wt, '.git', 'index.lock'), '');
    cleanupKilledRun(wt, (bin, args) => (bin === 'docker' ? { stdout: '' } : spawnSync(bin, args, { encoding: 'utf8' })));
    assert.equal(existsSync(join(wt, '.git', 'index.lock')), false);
});

test('stopping a run stops what it started', { skip: process.platform === 'win32' ? 'taskkill does this on Windows' : false }, async () => {
    const script = "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1000);";
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    const grandchild = Number(await new Promise((r) => child.stdout.once('data', (d) => r(String(d).trim()))));
    const closed = new Promise((r) => child.once('close', r));
    stopTree(child)();
    await closed;
    for (let i = 0; i < 50 && isPidAlive(grandchild); i++) await new Promise((r) => { setTimeout(r, 100); });
    assert.equal(isPidAlive(grandchild), false);
});

test('Docker Desktop spellings of a Windows worktree match it', () => {
    for (const source of ['C:\\Code\\one-imp_1_2_one', '/run/desktop/mnt/host/c/code/one-imp_1_2_one', '/host_mnt/c/code/one-imp_1_2_one']) {
        const run = (bin, args) => ({ stdout: args[0] === 'ps' ? 'aaa\n' : args[0] === 'inspect' ? `aaa|${source}|\n` : '' });
        assert.deepEqual(removeRunContainers(['c:\\code\\one-imp_1_2_one'], run), ['aaa'], source);
    }
});

test('a process that keeps the pipes open cannot keep a stopped run waiting', { skip: process.platform === 'win32' ? 'taskkill does this on Windows' : false }, async (t) => {
    // The grandchild is started detached and its parent exits, so it is in no descendant list but holds stdout.
    const holder = "setInterval(() => {}, 1000)";
    const middle = `const c = require('child_process').spawn(process.execPath, ['-e', '${holder}'], { stdio: ['ignore', 'inherit', 'ignore'], detached: true }); console.log(c.pid); c.unref();`;
    const script = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(middle)}], { stdio: 'inherit' }); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    const stray = Number(await new Promise((r) => child.stdout.once('data', (d) => r(String(d).trim()))));
    t.after(() => { try { process.kill(stray, 'SIGKILL'); } catch { /* gone */ } });
    await new Promise((r) => { setTimeout(r, 300); });
    const closed = new Promise((r) => child.once('close', r));
    stopTree(child, { graceMs: 200 });
    const alive = setTimeout(() => {}, 10_000);
    await closed;
    clearTimeout(alive);
    assert.equal(isPidAlive(stray), true, 'it outlived the run, and the run still ended');
});

test('only Windows paths are compared without regard to case', () => {
    const run = (bin, args) => ({ stdout: args[0] === 'ps' ? 'aaa\nbbb\n' : args[0] === 'inspect' ? 'aaa|/A/one-imp_1|\nbbb|/a/one-imp_1|\n' : '' });
    assert.deepEqual(removeRunContainers(['/a/one-imp_1'], run), ['bbb']);
});

test('on Windows the wait for the pipes is bounded too', async () => {
    const destroyed = [];
    const child = { pid: 7, kill: () => {}, stdout: { destroy: () => destroyed.push('out') }, stderr: { destroy: () => destroyed.push('err') } };
    stopTree(child, { platform: 'win32', run: () => ({}), graceMs: 5 });
    await new Promise((r) => { setTimeout(r, 30); });
    assert.deepEqual(destroyed, ['out', 'err']);
});
