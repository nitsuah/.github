// node --test journeys/lockstep.test.mjs   (no deps)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./lockstep.mjs', import.meta.url));
const npmLock = (version) => JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/@playwright/test': { version } } });
const pnpmLock = (...versions) => `lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      '@playwright/test':\n        specifier: 1.66.1\npackages:\n${versions
    .map((v) => `  '@playwright/test@${v}':\n    resolution: {integrity: sha512-x}\n`).join('')}snapshots:\n  '@playwright/test@${versions[0]}':\n    dependencies:\n`;

function check(t, files, { image = '1.66.1', setup = 'npm ci', command = 'npm run test:journeys' } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'lock-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const [file, text] of Object.entries(files)) {
        mkdirSync(join(dir, file, '..'), { recursive: true });
        writeFileSync(join(dir, file), text);
    }
    const env = { ...process.env, IMAGE: `mcr.microsoft.com/playwright:v${image}-jammy`, SETUP: setup, COMMAND: command };
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: dir, env, encoding: 'utf8' });
    return `${r.status} ${r.stdout.trim()}`;
}

test('finds the lockfile where the install runs (stash, games, kryptos shapes)', (t) => {
    const stash = { 'backend/express/package-lock.json': npmLock('1.40.0'), 'tests/journeys/package-lock.json': npmLock('1.65.1') };
    const cd = { setup: 'cd tests/journeys && npm ci', command: 'cd tests/journeys && npm run test:journeys' };
    assert.match(check(t, stash, { ...cd, image: '1.65.1' }), /^0 .*matches tests\/journeys\/package-lock\.json/);
    assert.match(check(t, stash, cd), /^1 ::error::bump image to v1\.65\.1 /);
    assert.match(check(t, { 'app/package-lock.json': npmLock('1.66.1') }, { setup: 'cd app && npm ci' }), /^0 .*matches app\//);
    assert.match(check(t, { 'frontend/package-lock.json': npmLock('1.67.0') }, { setup: 'npm --prefix frontend ci' }), /^1 .*v1\.67\.0/);
});

test('reads the resolved version from pnpm-lock.yaml (farm-3j shape)', (t) => {
    const farm = { 'pnpm-lock.yaml': pnpmLock('1.66.1') };
    assert.match(check(t, farm, { setup: 'pnpm install --frozen-lockfile' }), /^0 .*matches pnpm-lock\.yaml/);
    assert.match(check(t, farm, { image: '1.65.1' }), /^1 ::error::bump image to v1\.66\.1 /);
});

test('warns with the reason when no version can be read', (t) => {
    assert.match(check(t, { 'bun.lock': '' }), /^0 ::warning::.*no package-lock\.json or pnpm-lock\.yaml/);
    assert.match(check(t, { 'package-lock.json': '{"packages":{}}' }), /^0 ::warning::.*has no @playwright\/test/);
    assert.match(check(t, { 'package-lock.json': '{' }), /^0 ::warning::.*could not be parsed/);
    assert.match(check(t, { 'pnpm-lock.yaml': pnpmLock('1.66.1', '1.60.0') }), /^0 ::warning::.*several/);
});

test('the reusable workflow runs this check with the install commands', () => {
    const y = readFileSync(new URL('../.github/workflows/journeys.yml', import.meta.url), 'utf8');
    for (const part of ['node .journeys-kit/journeys/lockstep.mjs', 'SETUP: ${{ inputs.setup }}', 'COMMAND: ${{ inputs.command }}']) {
        assert.ok(y.includes(part), part);
    }
});
