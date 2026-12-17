// Playwright pin checker tests
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEST_DIR = join(HERE, '..', 'test-pw-pin');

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

  it('handles lockfile v3 format (dependencies field)', () => {
    const lockfile = join(TEST_DIR, 'package-lock.json');
    writeFileSync(lockfile, JSON.stringify({
      dependencies: { '@playwright/test': '1.66.0' }
    }));
    const r = spawnSync('node', [join(HERE, 'playwright-pin.mjs'), '--image', 'mcr.microsoft.com/playwright:v1.66.0-jammy', '--lockfile', lockfile], {
      cwd: HERE,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(r.status, 0, `should pass v3: ${r.stderr}`);
  });
});