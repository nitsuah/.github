import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseCheckBusy, makeBaseCheck, runCapped, CHECK_MS } from './groom-base.mjs';
import { heldBase, readChecks } from '../base-red.mjs';

const brief = (cmd) => `---\nrepo: fire\nissue: 7\ntest: docker run --rm -v "{wt}:/app" -v imp-nm-fire:/app/node_modules -w /app node:22 sh -c "${cmd}"\nallow: src/\nmaxLines: 50\n---\n## Goal\nx\n`;
function world({ status = 0, output = '', ...over } = {}) {
    const home = mkdtempSync(join(tmpdir(), 'gb-'));
    mkdirSync(join(home, 'fire', '.git'), { recursive: true });
    const ran = [];
    let sha = 'abc';
    const git = (dir, ...a) => ({ code: 0, out: a[0] === 'rev-parse' ? sha : '' });
    const loadBrief = (file, wt) => ({ meta: Object.fromEntries(readFileSync(file, 'utf8').split('---')[1].trim().split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2).replaceAll('{wt}', wt.replaceAll('\\', '/'))])) });
    const deps = { home, codeRoot: home, git, loadBrief, kitSha: () => 'k', machine: 'm', rows: () => [], env: {}, cleanup: () => {}, hw: () => ({ totalMb: 16000, freeMb: 8000, threads: 8 }), run: (cmd, o) => { ran.push({ cmd, ...o }); return { status, output }; }, ...over };
    return { home, ran, check: makeBaseCheck(deps), deps, move: (s) => { sha = s; } };
}

test('a passing command queues the brief, is run once per commit, and the preflight reuses it', () => {
    const w = world();
    assert.equal(w.check(brief('npm test')), null);
    assert.equal(w.check(brief('npm test')), null);
    assert.equal(w.ran.length, 1);
    assert.equal(w.ran[0].ms, CHECK_MS);
    assert.match(w.ran[0].cmd, /docker run --label imps\.basecheck=1 .*imp-nm-fire-basecheck:/);
    w.move('def');
    w.check(brief('npm test'));
    assert.equal(w.ran.length, 2);
    // The imp's own worktree has another path: the key must still match.
    const worktree = join(w.home, 'fire-imp_1');
    const meta = w.deps.loadBrief(save(w.home, brief('npm test')), worktree).meta;
    const held = heldBase(readChecks(w.home), { id: 'imp_1', repo: 'fire', issue: 7, baseSha: 'def', kitSha: 'k', worktree }, meta, {});
    assert.equal(held.metrics, null);
    assert.equal(held.baseTest.exit, 0);
    assert.equal(baseCheckBusy(w.home), false);
});
const save = (dir, text) => { const f = join(dir, 'b.md'); writeFileSync(f, text); return f; };

test('a command that cannot pass is held with the reason and never the output', () => {
    const w = world({ status: 1, output: 'npm error Missing script: "secret-arg"' });
    const why = w.check(brief('npm run nope'));
    assert.match(why, /base check \(exit 1\): .*npm script that does not exist/);
    assert.ok(!why.includes('secret-arg'));
    assert.equal(readChecks(w.home)[0].metrics.end, 'brief-broken');
});

test('a red default branch, a timeout or a dead Docker does not hold the brief', () => {
    const red = world({ status: 1, output: 'npm error code ERESOLVE' });
    assert.equal(red.check(brief('npm ci && npm test')), null);
    assert.equal(readChecks(red.home)[0].metrics.end, 'main-red');
    for (const over of [{ run: () => ({ status: null, error: { code: 'ETIMEDOUT' }, output: '' }) }, { status: 125, output: 'Cannot connect to the Docker daemon' }]) {
        const w = world(over);
        assert.equal(w.check(brief('npm test')), null);
        assert.deepEqual(readChecks(w.home), []);
    }
});

test('no free lane, low memory, a held lock or the kill switch: nothing runs', () => {
    const live = () => ({ machine: 'm', pid: process.pid });
    for (const over of [{ rows: () => Array.from({ length: 20 }, live) }, { hw: () => ({ totalMb: 16000, freeMb: 900, threads: 8 }) }, { env: { IMPS_GROOM_BASE: '0' } }, { env: { IMPS_BASE_PREFLIGHT: '0' } }, { config: { groomBaseCheck: false } }]) {
        const w = world(over);
        assert.equal(w.check(brief('npm test')), null);
        assert.equal(w.ran.length, 0);
    }
    const w = world();
    writeFileSync(join(w.home, 'base-check.lock'), String(process.pid));
    assert.equal(baseCheckBusy(w.home), true);
    w.check(brief('npm test'));
    assert.equal(w.ran.length, 0);
    assert.ok(existsSync(join(w.home, 'base-check.lock')));
});

test('runCapped returns at the cap even when a grandchild keeps the output open', () => {
    const t0 = Date.now();
    const shell = (cwd, cmd, ms) => spawnSync('sh', ['-c', cmd], { cwd, timeout: ms, killSignal: 'SIGKILL' }); // piped, like briefShell
    const p = runCapped('echo hi; sleep 8 & sleep 8', { cwd: tmpdir(), shell, ms: 700 });
    assert.ok(Date.now() - t0 < 6_000);
    assert.equal(p.error.code, 'ETIMEDOUT');
    assert.match(p.output, /hi/);
});
