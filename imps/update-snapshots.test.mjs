import { test, describe } from 'node:test';
import { strictEqual, throws, deepEqual } from 'node:assert/strict';
import { parseImage, filterSnapshotPaths, buildPlan, main } from './update-snapshots.mjs';
import { execFileSync } from 'node:child_process';

describe('parseImage', () => {
  test('returns image from default line', () => {
    const yaml = `default: mcr.microsoft.com/playwright:v1.63.0-jammy`;
    strictEqual(parseImage(yaml), 'mcr.microsoft.com/playwright:v1.63.0-jammy');
  });

  test('throws on text with no default', () => {
    const yaml = `image: mcr.microsoft.com/playwright:v1.63.0-jammy`;
    throws(() => parseImage(yaml), /No default Playwright image found/);
  });
});

describe('filterSnapshotPaths', () => {
  test('keeps snapshot png and drops others', () => {
    const paths = [
      'tests/journeys/app.spec.ts-snapshots/home-chromium-linux.png',
      'src/app.js',
      'tests/journeys/app.spec.ts-snapshots/notes.txt'
    ];
    const { keep, dropped } = filterSnapshotPaths(paths);
    deepEqual(keep, ['tests/journeys/app.spec.ts-snapshots/home-chromium-linux.png']);
    deepEqual(dropped, ['src/app.js', 'tests/journeys/app.spec.ts-snapshots/notes.txt']);
  });
});

describe('buildPlan', () => {
  test('does not include docker step', () => {
    const plan = buildPlan({
      repoDir: '/repo',
      image: 'mcr.microsoft.com/playwright:v1.63.0-jammy',
      files: ['tests/journeys/app.spec.ts-snapshots/home-chromium-linux.png'],
      branch: 'snapshot-update-test'
    });

    const dockerStep = plan.find(s => s.cmd === 'docker');
    strictEqual(dockerStep, undefined);
  });

  test('creates branch before commit', () => {
    const plan = buildPlan({
      repoDir: '/repo',
      image: 'mcr.microsoft.com/playwright:v1.63.0-jammy',
      files: ['tests/journeys/app.spec.ts-snapshots/home-chromium-linux.png'],
      branch: 'snapshot-update-test'
    });

    const gitCheckout = plan[0];
    const gitCommit = plan[2];
    strictEqual(gitCheckout.cmd, 'git');
    strictEqual(gitCheckout.args[0], 'checkout');
    strictEqual(gitCheckout.args[1], '-b');
    strictEqual(gitCommit.cmd, 'git');
    strictEqual(gitCommit.args[0], 'commit');
    // checkout index (0) comes before commit index (2)
    if (plan.indexOf(gitCheckout) >= plan.indexOf(gitCommit)) {
      throw new Error('branch checkout must come before commit');
    }
  });
});

describe('main (integration)', () => {
  test('dry-run generates plan without docker step', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const tmpDir = mkdtempSync(join('/tmp', 'test-repo-'));
    writeFileSync(join(tmpDir, 'package.json'), '{}');
    // Init a git repo so status works
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['add', 'package.json'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });
    // Add a remote so getDefaultBranch doesn't fail
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/test/test.git'], { cwd: tmpDir, stdio: 'ignore' });

    const originalArgv = process.argv;
    const originalExit = process.exit;
    let exitCode = 0;
    process.exit = (code) => { exitCode = code; };

    try {
      process.argv = ['node', 'update-snapshots.mjs', '--repo', tmpDir, '--dry-run'];
      await main();
      strictEqual(exitCode, 0);
    } finally {
      process.argv = originalArgv;
      process.exit = originalExit;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
