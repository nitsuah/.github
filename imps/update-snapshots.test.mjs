import { test, describe } from 'node:test';
import { strictEqual, deepEqual, throws, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseImage, filterSnapshotPaths, buildPlan, parsePorcelainZ, getChangedFiles, isClean, currentBranch, getDefaultBranch, dryRunPlan } from './update-snapshots.mjs';

const IMG = 'mcr.microsoft.com/playwright:v1.63.0-jammy';
const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t.test', ...a], { encoding: 'utf8' });

function tmpRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'snap-'));
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'a');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

describe('parseImage', () => {
  test('plain, quoted and commented values', () => {
    strictEqual(parseImage(`on:\n  inputs:\n    image:\n      default: ${IMG}\n`), IMG);
    strictEqual(parseImage(`  default: "${IMG}"\n`), IMG);
    strictEqual(parseImage(`    default: '${IMG}' # pinned\n`), IMG);
  });
  test('no Playwright image is an error', () => {
    throws(() => parseImage('default: ubuntu:22.04\n'), /No default Playwright image/);
  });
});

describe('filterSnapshotPaths', () => {
  test('keeps PNGs inside snapshot directories only', () => {
    const { keep, dropped } = filterSnapshotPaths([
      'tests/journeys/app.spec.ts-snapshots/home-chromium-linux.png',
      '__screenshots__/a.png',
      'tests/journeys/random-snapshots.png',
      'tests/journeys/app.spec.ts-snapshots/notes.txt',
      'src/index.js',
    ]);
    deepEqual(keep, ['tests/journeys/app.spec.ts-snapshots/home-chromium-linux.png', '__screenshots__/a.png']);
    strictEqual(dropped.length, 3);
  });
});

describe('buildPlan', () => {
  const files = ['t/a.spec.ts-snapshots/x.png'];
  const plan = buildPlan({ repoDir: '/repo', image: IMG, files, branch: 'snap' });
  test('one docker step first, then branch, add, commit, push, draft PR', () => {
    deepEqual(plan.map((s) => s.cmd), ['docker', 'git', 'git', 'git', 'git', 'gh']);
    strictEqual(plan.filter((s) => s.cmd === 'docker').length, 1);
    deepEqual(plan[0].args.slice(0, 7), ['run', '--rm', '-v', '/repo:/app', '-w', '/app', IMG]);
    ok(plan[0].args.at(-1).includes('npm run test:journeys -- --update-snapshots=changed'));
    deepEqual(plan[2].args, ['add', '--', ...files]);
    ok(plan[5].args.includes('--draft'));
  });
  test('no files means no add step', () => {
    ok(!buildPlan({ repoDir: '/r', image: IMG, files: [], branch: 'b' }).some((s) => s.args[0] === 'add'));
  });
});

describe('parsePorcelainZ', () => {
  test('keeps the leading space of an unstaged status and skips a rename origin', () => {
    const out = [' M t/a-snapshots/home.png', 'R  new/b.png', 'old/b.png', '?? c.txt', ''].join('\0');
    deepEqual(parsePorcelainZ(out), ['t/a-snapshots/home.png', 'new/b.png', 'c.txt']);
  });
});

describe('git helpers', () => {
  test('isClean, getChangedFiles, currentBranch and getDefaultBranch on a real repo', () => {
    const dir = tmpRepo();
    try {
      strictEqual(isClean(dir), true);
      mkdirSync(join(dir, 't/a.spec.ts-snapshots'), { recursive: true });
      writeFileSync(join(dir, 't/a.spec.ts-snapshots/home.png'), 'x');
      writeFileSync(join(dir, 'a.txt'), 'changed');
      strictEqual(isClean(dir), false);
      deepEqual(getChangedFiles(dir).sort(), ['a.txt', 't/a.spec.ts-snapshots/home.png']);
      strictEqual(currentBranch(dir), 'main');
      git(dir, 'remote', 'add', 'origin', 'https://example.invalid/x.git');
      git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
      strictEqual(getDefaultBranch(dir), 'main');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('dry run', () => {
  test('the plan holds exactly one docker step', () => {
    const dir = mkdtempSync(join(tmpdir(), 'snapy-'));
    try {
      const journeys = join(dir, 'journeys.yml');
      writeFileSync(journeys, `default: ${IMG}\n`);
      const plan = dryRunPlan({ repoDir: dir, journeysPath: journeys });
      strictEqual(plan.filter((s) => s.cmd === 'docker').length, 1);
      strictEqual(plan[0].args[6], IMG);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CLI', () => {
  const cli = (args) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [new URL('./update-snapshots.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) { return { code: e.status, out: String(e.stdout), err: String(e.stderr) }; }
  };
  test('--dry-run prints one docker step on a feature branch and refuses on the default branch', () => {
    const dir = tmpRepo();
    try {
      const journeys = join(dir, 'journeys.yml');
      writeFileSync(journeys, `default: ${IMG}\n`);
      git(dir, 'add', 'journeys.yml');
      git(dir, 'commit', '-q', '-m', 'journeys');
      git(dir, 'remote', 'add', 'origin', 'https://example.invalid/x.git');
      git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
      const onMain = cli(['--repo', dir, '--journeys', journeys, '--dry-run']);
      strictEqual(onMain.code, 1);
      ok(/default branch/.test(onMain.err));
      git(dir, 'checkout', '-q', '-b', 'feature');
      const r = cli(['--repo', dir, '--journeys', journeys, '--dry-run']);
      strictEqual(r.code, 0);
      strictEqual(JSON.parse(r.out).filter((s) => s.cmd === 'docker').length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
