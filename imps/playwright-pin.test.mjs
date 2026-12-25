// Playwright pin checker tests
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
// Outside the repo: a folder that comes and goes in the root broke the size check when both ran at once.
const TEST_DIR = join(tmpdir(), `test-pw-pin-${process.pid}`);

function cleanup() {
  try { rmSync(TEST_DIR, { recursive: true }); } catch {}
}

before(() => cleanup());
after(() => cleanup());

describe('playwright-pin.mjs', () => {
  it('passes when lockfile and image versions match', () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const lockfile = join(TEST_DIR, 'package-lock.json');
    writeFileSync(lockfile, JSON.stringify({
      packages: {
        'node_modules/@playwright/test': { name: '@playwright/test', version: '1.66.0' }
      }
    }));
    const r = spawnSync('node', [join(HERE, 'playwright-pin.mjs'), '--image', 'mcr.microsoft.com/playwright:v1.66.0-jammy', '--lockfile', lockfile], {
      cwd: HERE,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(r.status, 0, `should pass: ${r.stderr}`);
    assert.ok(r.stdout.includes('OK: @playwright/test 1.66.0 matches workflow image 1.66.0'));
  });

  it('fails when lockfile version differs from image', () => {
    const lockfile = join(TEST_DIR, 'package-lock.json');
    writeFileSync(lockfile, JSON.stringify({
      packages: {
        'node_modules/@playwright/test': { name: '@playwright/test', version: '1.65.1' }
      }
    }));
    const r = spawnSync('node', [join(HERE, 'playwright-pin.mjs'), '--image', 'mcr.microsoft.com/playwright:v1.66.0-jammy', '--lockfile', lockfile], {
      cwd: HERE,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(r.status, 1, `should fail: ${r.stdout}`);
    assert.ok(r.stderr.includes('LOCKSTEP FAIL'));
    assert.ok(r.stderr.includes('1.65.1'));
    assert.ok(r.stderr.includes('1.66.0'));
  });

  it('fails when @playwright/test not in lockfile', () => {
    const lockfile = join(TEST_DIR, 'package-lock.json');
    writeFileSync(lockfile, JSON.stringify({ packages: {} }));
    const r = spawnSync('node', [join(HERE, 'playwright-pin.mjs'), '--image', 'mcr.microsoft.com/playwright:v1.66.0-jammy', '--lockfile', lockfile], {
      cwd: HERE,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(r.status, 1, `should fail: ${r.stdout}`);
    assert.ok(r.stderr.includes('@playwright/test not found in lockfile'));
  });

  it('reads the version from a realistic lockfile v3 packages map', () => {
    const lockfile = join(TEST_DIR, 'package-lock.json');
    writeFileSync(lockfile, JSON.stringify({
      name: 'caller', version: '1.0.0', lockfileVersion: 3, requires: true,
      packages: {
        '': { name: 'caller', version: '1.0.0', devDependencies: { '@playwright/test': '^1.66.0' } },
        'node_modules/@playwright/test': {
          version: '1.66.0', resolved: 'https://registry.npmjs.org/@playwright/test/-/test-1.66.0.tgz',
          dev: true, license: 'Apache-2.0', dependencies: { playwright: '1.66.0' }, bin: { playwright: 'cli.js' }
        },
        'node_modules/playwright': { version: '1.66.0', resolved: 'https://registry.npmjs.org/playwright/-/playwright-1.66.0.tgz', dev: true }
      }
    }));
    const r = spawnSync('node', [join(HERE, 'playwright-pin.mjs'), '--image', 'mcr.microsoft.com/playwright:v1.66.0-noble', '--lockfile', lockfile], {
      cwd: HERE,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(r.status, 0, `should pass v3 packages map: ${r.stderr}`);
    assert.ok(r.stdout.includes('OK: @playwright/test 1.66.0 matches workflow image 1.66.0'));
  });

  it('falls back to the legacy top-level dependencies field', () => {
    const lockfile = join(TEST_DIR, 'package-lock.json');
    writeFileSync(lockfile, JSON.stringify({
      dependencies: { '@playwright/test': '1.66.0' }
    }));
    const r = spawnSync('node', [join(HERE, 'playwright-pin.mjs'), '--image', 'mcr.microsoft.com/playwright:v1.66.0-jammy', '--lockfile', lockfile], {
      cwd: HERE,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(r.status, 0, `should pass legacy dependencies: ${r.stderr}`);
  });

  it('fails with a clear message for a prerelease package version', () => {
    const lockfile = join(TEST_DIR, 'package-lock.json');
    writeFileSync(lockfile, JSON.stringify({
      packages: { 'node_modules/@playwright/test': { name: '@playwright/test', version: '1.67.0-beta.1' } }
    }));
    const r = spawnSync('node', [join(HERE, 'playwright-pin.mjs'), '--image', 'mcr.microsoft.com/playwright:v1.67.0-noble', '--lockfile', lockfile], {
      cwd: HERE,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(r.status, 1, `should fail: ${r.stdout}`);
    assert.ok(r.stderr.includes('prerelease'), r.stderr);
    assert.ok(!r.stderr.includes('NaN'), r.stderr);
  });
});