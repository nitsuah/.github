// The two breaks WARLOCK.md exists to catch: a runner that is not a clone,
// and an hourly.cmd that launches something else. Both are silent in
// production, so pin them here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'warlock.mjs');

function run(home) {
    const r = spawnSync(process.execPath, [SCRIPT, '--json'], {
        encoding: 'utf8',
        env: { ...process.env, IMPS_HOME: home, IMPS_KIT_PATH: '' },
    });
    return { code: r.status, json: JSON.parse(r.stdout), text: r.stdout + r.stderr };
}

const byName = (json, name) => json.results.find((r) => r.name === name);

test('a stub runner that is not a git checkout fails the topology check', () => {
    const home = mkdtempSync(join(tmpdir(), 'imps-warlock-'));
    try {
        const runner = join(home, 'runner');
        mkdirSync(join(runner, 'imps'), { recursive: true });
        writeFileSync(join(runner, 'imps', 'dispatch.mjs'), "console.log('stub');\n");
        writeFileSync(join(home, 'kit-path.txt'), runner);

        const { code, json } = run(home);

        assert.equal(byName(json, 'runner has imps/dispatch.mjs').ok, true, 'the file check alone must not be enough');
        const repo = byName(json, 'runner is a git checkout');
        assert.equal(repo.ok, false);
        assert.match(repo.detail, /no \.git/);
        assert.equal(code, 1);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test('hourly wrapper that launches a different path fails', () => {
    const home = mkdtempSync(join(tmpdir(), 'imps-warlock-'));
    try {
        const runner = join(home, 'runner');
        mkdirSync(join(runner, 'imps'), { recursive: true });
        writeFileSync(join(runner, 'imps', 'dispatch.mjs'), 'export {};\n');
        writeFileSync(join(home, 'kit-path.txt'), runner);

        const isWindows = process.platform === 'win32';
        const wrapperName = isWindows ? 'hourly.cmd' : 'hourly.sh';
        const wrapperBody = isWindows
            ? 'set IMPS_KIT_PATH=' + join(home, 'somewhere-else') + '\nnode imps\\dispatch.mjs\n'
            : 'export IMPS_KIT_PATH=' + join(home, 'somewhere-else') + '\nnode imps/dispatch.mjs\n';
        writeFileSync(join(home, wrapperName), wrapperBody);

        const { json } = run(home);

        const pointed = byName(json, `${wrapperName} points at the runner`);
        assert.equal(pointed.ok, false);
        assert.match(pointed.detail, /somewhere-else/);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test('no kit-path and no env var is reported, not guessed', () => {
    const home = mkdtempSync(join(tmpdir(), 'imps-warlock-'));
    try {
        const { code, json } = run(home);
        const known = byName(json, 'runner path known');
        assert.equal(known.ok, false);
        assert.match(known.detail, /kit-path\.txt/);
        assert.equal(code, 1);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

const warlockSource = readFileSync(SCRIPT, 'utf8');
const helperStart = warlockSource.indexOf('export function countDispatchSchedulers');
const helperEnd = warlockSource.indexOf('\n}', helperStart) + 2;
const helperSource = warlockSource.slice(helperStart, helperEnd);
assert.ok(helperSource.startsWith('export function'), 'scheduler topology helper is exported');
const countDispatchSchedulers = runInNewContext('(' + helperSource.replace(/^export /, '') + ')');

test('Unix dispatch scheduler topology counts exactly one active dispatch scheduler', () => {
    const hourly = '/home/imps/hourly.sh';
    const cases = [
        { cron: ['0 * * * * ' + hourly, '0 5 * * * /home/imps/label-watch.sh'], systemd: false, count: 1 },
        { cron: [], systemd: true, count: 1 },
        { cron: ['0 * * * * ' + hourly], systemd: true, count: 2 },
        { cron: ['0 * * * * ' + hourly, '30 * * * * ' + hourly], systemd: false, count: 2 },
        { cron: [], systemd: false, count: 0 },
    ];
    for (const fixture of cases) {
        const result = countDispatchSchedulers(fixture.cron, hourly, fixture.systemd);
        assert.equal(result.count, fixture.count);
        assert.equal(result.names.length, fixture.count);
    }
    assert.equal(countDispatchSchedulers(cases[3].cron, hourly, false).names.join(','), 'cron: hourly.sh #1,cron: hourly.sh #2');
});

test('a stale <file>.<pid>.tmp in the imps home is reported; a fresh one or a plain .tmp is not', async () => {
    const { utimesSync } = await import('node:fs');
    const home = mkdtempSync(join(tmpdir(), 'imps-warlock-'));
    try {
        writeFileSync(join(home, 'runs.jsonl.26684.tmp'), '{}');
        writeFileSync(join(home, 'model_quota.json.21036.tmp'), '{}');
        writeFileSync(join(home, 'notes.tmp'), 'x');
        const old = (Date.now() - 2 * 3600_000) / 1000;
        utimesSync(join(home, 'runs.jsonl.26684.tmp'), old, old);
        utimesSync(join(home, 'notes.tmp'), old, old);
        const c = byName(run(home).json, 'no crash leftovers in imps home');
        assert.equal(c.ok, false);
        assert.match(c.detail, /^1 stale \*\.tmp .*: runs\.jsonl\.26684\.tmp$/);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test('crash leftovers: more than three are counted with "+N more"; a missing home is left to the ledger check', async () => {
    const { utimesSync } = await import('node:fs');
    const home = mkdtempSync(join(tmpdir(), 'imps-warlock-'));
    try {
        const old = (Date.now() - 2 * 3600_000) / 1000;
        for (const n of [11, 12, 13, 14, 15]) {
            writeFileSync(join(home, `runs.jsonl.${n}.tmp`), '{}');
            utimesSync(join(home, `runs.jsonl.${n}.tmp`), old, old);
        }
        const c = byName(run(home).json, 'no crash leftovers in imps home');
        assert.equal(c.ok, false);
        assert.match(c.detail, /^5 stale .*: runs\.jsonl\.11\.tmp, runs\.jsonl\.12\.tmp, runs\.jsonl\.13\.tmp \(\+2 more\)$/);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
    const gone = byName(run(join(tmpdir(), `imps-warlock-missing-${process.pid}`)).json, 'no crash leftovers in imps home');
    assert.equal(gone, undefined);
});

test('three denial-loop runs in 24h fail the run-health check with the fix in the detail', () => {
    const home = mkdtempSync(join(tmpdir(), 'imps-warlock-'));
    try {
        const t = Date.now() - 3600_000;
        const rows = [1, 2, 3].map((n) => ({ id: `r${n}`, repo: 'k', startedAt: new Date(t).toISOString(), endedAt: new Date(t + 60_000).toISOString(), metrics: { end: 'killed-timeout', denials: 9 } }));
        writeFileSync(join(home, 'runs.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n');

        const { code, json } = run(home);

        const h = byName(json, 'imp runs healthy (24h)');
        assert.equal(h.ok, false);
        assert.match(h.detail, /^denial-loop ×3 \(k\): /);
        assert.equal(code, 1);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});
