import { test, describe } from 'node:test';
import { strictEqual, throws, deepEqual } from 'node:assert/strict';
import { parseImage, filterSnapshotPaths, buildPlan } from './update-snapshots.mjs';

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
  test('includes --update-snapshots=changed and image in docker step', () => {
    const plan = buildPlan({
      repoDir: '/repo',
      image: 'mcr.microsoft.com/playwright:v1.63.0-jammy',
      files: ['tests/journeys/app.spec.ts-snapshots/home-chromium-linux.png'],
      branch: 'snapshot-update-test'
    });

    const dockerStep = plan[0];
    strictEqual(dockerStep.cmd, 'docker');
    const args = dockerStep.args.join(' ');
    if (!args.includes('--update-snapshots=changed')) {
      throw new Error('docker step missing --update-snapshots=changed');
    }
    if (!args.includes('mcr.microsoft.com/playwright:v1.63.0-jammy')) {
      throw new Error('docker step missing image');
    }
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
    strictEqual(gitCommit.cmd, 'git');
    strictEqual(gitCommit.args[0], 'commit');
    // checkout index (1) comes before commit index (3)
    if (plan.indexOf(gitCheckout) >= plan.indexOf(gitCommit)) {
      throw new Error('branch checkout must come before commit');
    }
  });
});
