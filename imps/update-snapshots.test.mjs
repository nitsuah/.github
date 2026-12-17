import { test, describe } from 'node:test';
import { strictEqual, throws, deepEqual, ok } from 'node:assert/strict';
import { parseImage, filterSnapshotPaths, buildPlan, main } from './update-snapshots.mjs';
import { execFileSync } from 'node:child_process';

describe('parseImage', () => {
  test('returns image from default line', () => {
    const yaml = `default: mcr.microsoft.com/playwright:v1.63.0-jammy`;
    strictEqual(parseImage(yaml), 'mcr.microsoft.com/playwright:v1.63.0-jammy');
  });

  test('returns image from default line with double quotes', () => {
    const yaml = `default: "mcr.microsoft.com/playwright:v1.63.0-jammy"`;
    strictEqual(parseImage(yaml), 'mcr.microsoft.com/playwright:v1.63.0-jammy');
  });

  test('returns image from default line with single quotes', () => {
    const yaml = `default: 'mcr.microsoft.com/playwright:v1.63.0-jammy'`;
    strictEqual(parseImage(yaml), 'mcr.microsoft.com/playwright:v1.63.0-jammy');
  });

  test('returns image from default line with inline comment', () => {
    const yaml = `default: mcr.microsoft.com/playwright:v1.63.0-jammy # comment`;
    strictEqual(parseImage(yaml), 'mcr.microsoft.com/playwright:v1.63.0-jammy');
  });

  test('returns image from default line with indentation', () => {
    const yaml = `  default: mcr.microsoft.com/playwright:v1.63.0-jammy`;
    strictEqual(parseImage(yaml), 'mcr.microsoft.com/playwright:v1.63.0-jammy');
  });

  test('throws on text with no default', () => {
    const yaml = `image: mcr.microsoft.com/playwright:v1.63.0-jammy`;
    throws(() => parseImage(yaml), /No default Playwright image found/);
  });
});

describe('filterSnapshotPaths', () => {
  test('keeps snapshot png in -snapshots/ layout and drops others', () => {
    const paths = [
      'tests/journeys/app.spec.ts-snapshots/home-chromium-linux.png',
      'src/app.js',
      'tests/journeys/app.spec.ts-snapshots/notes.txt'
    ];
    const { keep, dropped } = filterSnapshotPaths(paths);
    deepEqual(keep, ['tests/journeys/app.spec.ts-snapshots/home-chromium-linux.png']);
    deepEqual(dropped, ['src/app.js', 'tests/journeys/app.spec.ts-snapshots/notes.txt']);
  });

  test('keeps snapshot png in __screenshots__/ layout and drops others', () => {
    const paths = [
      'tests/journeys/__screenshots__/app.spec.ts/home/home.png',
      'src/app.js',
      'tests/journeys/__screenshots__/app.spec.ts/notes.txt'
    ];
    const { keep, dropped } = filterSnapshotPaths(paths);
    deepEqual(keep, ['tests/journeys/__screenshots__/app.spec.ts/home/home.png']);
    deepEqual(dropped, ['src/app.js', 'tests/journeys/__screenshots__/app.spec.ts/notes.txt']);
  });

  test('keeps both layouts in mixed input', () => {
    const paths = [
      'tests/journeys/app.spec.ts-snapshots/home.png',
      'tests/journeys/__screenshots__/app.spec.ts/home.png',
      'src/app.js'
    ];
    const { keep, dropped } = filterSnapshotPaths(paths);
    deepEqual(keep, [
      'tests/journeys/app.spec.ts-snapshots/home.png',
      'tests/journeys/__screenshots__/app.spec.ts/home.png'
    ]);
    deepEqual(dropped, ['src/app.js']);
  });

  test('drops PNG files not in snapshot directories', () => {
    const paths = [
      'tests/journeys/random.png',
      'docs/screenshot.png'
    ];
    const { keep, dropped } = filterSnapshotPaths(paths);
    deepEqual(keep, []);
    deepEqual(dropped, ['tests/journeys/random.png', 'docs/screenshot.png']);
  });
});

describe('buildPlan', () => {
  test('includes docker step as first element with correct args', () => {
    const plan = buildPlan({
      repoDir: '/repo',
      image: 'mcr.microsoft.com/playwright:v1.63.0-jammy',
      files: ['tests/journeys/app.spec.ts-snapshots/home-chromium-linux.png'],
      branch: 'snapshot-update-test'
    });

    const dockerStep = plan[0];
    strictEqual(dockerStep.cmd, 'docker');
    strictEqual(dockerStep.args[0], 'run');
    strictEqual(dockerStep.args[1], '--rm');
    strictEqual(dockerStep.args[2], '-v');
    strictEqual(dockerStep.args[3], '/repo:/app');
    strictEqual(dockerStep.args[4], '-w');
    strictEqual(dockerStep.args[5], '/app');
    strictEqual(dockerStep.args[6], 'mcr.microsoft.com/playwright:v1.63.0-jammy');
    strictEqual(dockerStep.args[7], 'sh');
    strictEqual(dockerStep.args[8], '-c');
    strictEqual(dockerStep.args[9], 'npm ci --no-audit --no-fund && npx playwright test --update-snapshots=changed');
  });

  test('creates branch before commit', () => {
    const plan = buildPlan({
      repoDir: '/repo',
      image: 'mcr.microsoft.com/playwright:v1.63.0-jammy',
      files: ['tests/journeys/app.spec.ts-snapshots/home-chromium-linux.png'],
      branch: 'snapshot-update-test'
    });

    const gitCheckout = plan[1];
    const gitCommit = plan[3];
    strictEqual(gitCheckout.cmd, 'git');
    strictEqual(gitCheckout.args[0], 'checkout');
    strictEqual(gitCheckout.args[1], '-b');
    strictEqual(gitCheckout.args[2], 'snapshot-update-test');
    strictEqual(gitCommit.cmd, 'git');
    strictEqual(gitCommit.args[0], 'commit');
    // checkout index (1) comes before commit index (3)
    ok(plan.indexOf(gitCheckout) < plan.indexOf(gitCommit));
  });

  test('includes all required steps in order', () => {
    const plan = buildPlan({
      repoDir: '/repo',
      image: 'mcr.microsoft.com/playwright:v1.63.0-jammy',
      files: ['tests/journeys/app.spec.ts-snapshots/home-chromium-linux.png'],
      branch: 'snapshot-update-test'
    });

    strictEqual(plan.length, 6);
    strictEqual(plan[0].cmd, 'docker');
    strictEqual(plan[1].cmd, 'git'); // checkout -b
    strictEqual(plan[2].cmd, 'git'); // add
    strictEqual(plan[3].cmd, 'git'); // commit
    strictEqual(plan[4].cmd, 'git'); // push
    strictEqual(plan[5].cmd, 'gh');  // pr create
  });

  test('omits git add step when no files', () => {
    const plan = buildPlan({
      repoDir: '/repo',
      image: 'mcr.microsoft.com/playwright:v1.63.0-jammy',
      files: [],
      branch: 'snapshot-update-test'
    });

    // Should be: docker, checkout, commit, push, gh (no add)
    strictEqual(plan.length, 5);
    strictEqual(plan[0].cmd, 'docker');
    strictEqual(plan[1].cmd, 'git'); // checkout
    strictEqual(plan[2].cmd, 'git'); // commit
    strictEqual(plan[3].cmd, 'git'); // push
    strictEqual(plan[4].cmd, 'gh');
  });
});

describe('main (integration)', () => {
  test('dry-run generates plan with docker step', async () => {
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
    // Set default branch to something other than main/master to avoid guard
    execFileSync('git', ['branch', '-m', 'develop'], { cwd: tmpDir, stdio: 'ignore' });
    // Set origin/HEAD to the local branch (for test purposes)
    execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/develop'], { cwd: tmpDir, stdio: 'ignore' });

    const originalArgv = process.argv;
    const originalExit = process.exit;
    let exitCode = 0;
    let consoleOutput = '';
    const originalLog = console.log;
    console.log = (...args) => { consoleOutput += args.join(' ') + '\n'; };

    try {
      process.argv = ['node', 'update-snapshots.mjs', '--repo', tmpDir, '--dry-run'];
      process.exit = (code) => { exitCode = code; };
      await main();
      strictEqual(exitCode, 0);

      const plan = JSON.parse(consoleOutput.trim());
      strictEqual(plan.length, 5); // no files = no git add step
      strictEqual(plan[0].cmd, 'docker');
      strictEqual(plan[0].args[9], 'npm ci --no-audit --no-fund && npx playwright test --update-snapshots=changed');
    } finally {
      process.argv = originalArgv;
      process.exit = originalExit;
      console.log = originalLog;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
