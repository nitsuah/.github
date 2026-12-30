// node --test imps/install/fleet-join.test.mjs   Bringing up and taking down a machine; nothing outside temp dirs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const noPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status !== 0 && 'pwsh not found';
const posix = process.platform === 'win32' && 'the fake tools are shebang scripts';
const temp = (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-join-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
};
const q = (s) => `'${s.replace(/'/g, "''")}'`;
const pwsh = (command, env = {}) => spawnSync('pwsh', ['-NoProfile', '-Command', command], { encoding: 'utf8', env: { ...process.env, ...env } });

test('the generated wrappers keep a non-ASCII, spaced, & and % path, and stop when the runner folder is gone', { skip: noPwsh }, (t) => {
    const dir = temp(t);
    const home = join(dir, 'José & Co 100%', '.imps');
    mkdirSync(home, { recursive: true });
    const r = pwsh(`function Write-Ok($m) {}; $HomePath = ${q(home)}; $CodePath = ${q(join(dir, 'my code'))}; $RunnerPath = ${q(join(dir, 'José runner'))}; $Branch = 'main'; $wantLabelWatch = $true; . ${q(join(HERE, 'setup-wrappers.ps1'))}`);
    assert.equal(r.status, 0, r.stderr);
    for (const name of ['hourly.cmd', 'label-watch.cmd']) {
        const text = readFileSync(join(home, name), 'utf8');
        assert.ok(text.startsWith('@echo off'), `${name}: no byte-order mark`);
        assert.ok(text.indexOf('chcp 65001') < text.indexOf('José'), `${name}: the code page is set before the first path`);
        assert.ok(text.includes(`set "IMPS_HOME=${home.replaceAll('%', '%%')}"`), text);
        assert.match(text, /cd \/d ".*José runner" \|\| exit \/b 1/);
    }
});

test('join on a PC that is not signed in to GitHub says so instead of crashing', { skip: noPwsh }, (t) => {
    const root = temp(t);
    const scenario = JSON.stringify({ have: ['git', 'node', 'gh', 'docker', 'claude'], signedOut: true, params: { Check: true } });
    const r = spawnSync('pwsh', ['-NoProfile', '-File', join(HERE, 'join.harness.ps1'), '-Root', root, '-Scenario', scenario], { encoding: 'utf8' });
    assert.match(r.stdout, /gh auth login/);
    assert.match(r.stdout, /to fix, then rerun/);
    assert.doesNotMatch(r.stdout + r.stderr, /Cannot index into a null array/);
});

test('uninstall.ps1 removes all three tasks and wrappers, the groomer too', { skip: noPwsh }, (t) => {
    const dir = temp(t);
    for (const f of ['hourly.cmd', 'label-watch.cmd', 'groom.cmd']) writeFileSync(join(dir, f), 'x');
    const r = pwsh(`function global:schtasks { Write-Host "schtasks $args" }; & ${q(join(HERE, 'uninstall.ps1'))} -HomePath ${q(dir)} -RunnerPath ${q(join(dir, 'none'))}`, { USERPROFILE: dir });
    assert.equal(r.status, 0, r.stderr);
    for (const task of ['imps-dispatch', 'imps-label-watch', 'imps-groom']) assert.match(r.stdout, new RegExp(`schtasks /Delete /TN ${task} /F`));
    for (const f of ['hourly.cmd', 'label-watch.cmd', 'groom.cmd']) assert.equal(existsSync(join(dir, f)), false, f);
});

test('uninstall.sh removes the systemd timers and the groomer cron line', { skip: posix }, (t) => {
    const dir = temp(t);
    const units = join(dir, 'config', 'systemd', 'user');
    mkdirSync(units, { recursive: true });
    mkdirSync(join(dir, 'bin'));
    for (const f of ['imps-hourly.timer', 'imps-hourly.service', 'imps-label-watch.timer', 'other.timer']) writeFileSync(join(units, f), 'x');
    writeFileSync(join(dir, 'cron'), `7 * * * * ${dir}/imps/hourly.sh\n7 6 * * * ${dir}/imps/groom.sh\n0 0 * * * keep-me\n`);
    for (const [tool, body] of [['systemctl', `echo "$*" >> "${dir}/systemctl.log"`], ['crontab', `if [ "$1" = -l ]; then cat "${dir}/cron"; else cat > "${dir}/cron.new"; fi`]]) {
        writeFileSync(join(dir, 'bin', tool), `#!/bin/sh\n${body}\n`);
        chmodSync(join(dir, 'bin', tool), 0o755);
    }
    const r = spawnSync('bash', [join(HERE, 'uninstall.sh')], { encoding: 'utf8', env: { PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, HOME: dir, IMPS_HOME: join(dir, 'imps'), XDG_CONFIG_HOME: join(dir, 'config') } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(['imps-hourly.timer', 'imps-hourly.service', 'imps-label-watch.timer', 'other.timer'].map((f) => existsSync(join(units, f))), [false, false, false, true]);
    assert.match(readFileSync(join(dir, 'systemctl.log'), 'utf8'), /--user disable --now imps-hourly\.timer/);
    assert.equal(readFileSync(join(dir, 'cron.new'), 'utf8'), '0 0 * * * keep-me\n');
});

test('preflight takes a byte-order mark off config.json, so a worker keeps its roles', (t) => {
    const dir = temp(t);
    const file = join(dir, 'config.json');
    writeFileSync(file, '\uFEFF{"roles":["dispatch"]}');
    const r = spawnSync(process.execPath, [join(HERE, '..', 'preflight.mjs')], { encoding: 'utf8', env: { ...process.env, IMPS_HOME: dir } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { roles: ['dispatch'] });
});

test('setup.ps1 writes config.json and groom.cmd without a byte-order mark, and looks for the tracked quota file', () => {
    const text = readFileSync(join(HERE, 'setup.ps1'), 'utf8');
    assert.doesNotMatch(text, /Set-Content -LiteralPath \$(configPath|groom)/);
    assert.match(text, /'imps\\model_quota\.json'\)\) \{/);
});
