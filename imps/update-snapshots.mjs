import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

function parseImage(yamlText) {
  const match = yamlText.match(/default:\s*(mcr\.microsoft\.com\/playwright:v[\w.\-]+)/);
  if (!match) {
    throw new Error('No default Playwright image found in journeys.yml');
  }
  return match[1];
}

function filterSnapshotPaths(paths) {
  const keep = [];
  const dropped = [];
  for (const p of paths) {
    if (p.endsWith('.png') && p.includes('-snapshots/')) {
      keep.push(p);
    } else {
      dropped.push(p);
    }
  }
  return { keep, dropped };
}

function buildPlan({ repoDir, image, files, branch }) {
  const plan = [];

  // Docker step
  plan.push({
    cmd: 'docker',
    args: [
      'run', '--rm',
      '-v', `${repoDir}:/app`,
      '-w', '/app',
      image,
      'sh', '-c',
      'npm ci --no-audit --no-fund && npx playwright test --update-snapshots=changed'
    ]
  });

  // Git checkout branch
  plan.push({ cmd: 'git', args: ['checkout', '-b', branch] });

  // Git add kept files
  if (files.length > 0) {
    plan.push({ cmd: 'git', args: ['add', '--', ...files] });
  }

  // Git commit
  plan.push({ cmd: 'git', args: ['commit', '-m', 'test: refresh playwright snapshot baselines'] });

  // Git push
  plan.push({ cmd: 'git', args: ['push', '-u', 'origin', branch] });

  // GH PR create
  plan.push({
    cmd: 'gh',
    args: [
      'pr', 'create', '--draft',
      '--title', 'test: refresh playwright snapshot baselines',
      '--body', 'Regenerated with the pinned image from journeys.yml. Review the PNG diffs before marking ready.'
    ]
  });

  return plan;
}

function getChangedFiles(repoDir) {
  const out = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' });
  return out.trim().split('\n').filter(Boolean).map(line => line.slice(3));
}

function isClean(repoDir) {
  const out = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' });
  return out.trim() === '';
}

function getDefaultBranch(repoDir) {
  const out = execFileSync('git', ['-C', repoDir, 'symbolic-ref', 'refs/remotes/origin/HEAD'], { encoding: 'utf8' });
  return out.trim().replace('refs/remotes/origin/', '');
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_JOURNEYS = resolve(__dirname, '../.github/workflows/journeys.yml');

function main() {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--repo') opts.repo = args[++i];
    else if (args[i] === '--journeys') opts.journeys = args[++i];
    else if (args[i] === '--dry-run') opts.dryRun = true;
  }

  if (!opts.repo) {
    console.error('Error: --repo <dir> is required');
    process.exit(1);
  }

  const repoDir = resolve(opts.repo);
  const journeysPath = opts.journeys ? resolve(opts.journeys) : DEFAULT_JOURNEYS;
  const dryRun = !!opts.dryRun;

  if (!isClean(repoDir)) {
    console.error('Error: working tree is not clean');
    process.exit(1);
  }

  const defaultBranch = getDefaultBranch(repoDir);
  if (defaultBranch === 'main' || defaultBranch === 'master') {
    console.error('Error: will not push to main or master');
    process.exit(1);
  }

  const yamlText = readFileSync(journeysPath, 'utf8');
  const image = parseImage(yamlText);

  if (dryRun) {
    const plan = buildPlan({ repoDir, image, files: [], branch: 'snapshot-update' });
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  // Run docker step
  execFileSync('docker', [
    'run', '--rm',
    '-v', `${repoDir}:/app`,
    '-w', '/app',
    image,
    'sh', '-c',
    'npm ci --no-audit --no-fund && npx playwright test --update-snapshots=changed'
  ], { stdio: 'inherit' });

  // Get changed snapshot files
  const changed = getChangedFiles(repoDir);
  const { keep, dropped } = filterSnapshotPaths(changed);

  if (dropped.length > 0) {
    console.error('Dropped non-snapshot files:', dropped.join(', '));
  }

  if (keep.length === 0) {
    console.log('No snapshot files changed');
    return;
  }

  const branch = `snapshot-update-${Date.now()}`;

  const plan = buildPlan({ repoDir, image, files: keep, branch });

  for (const step of plan) {
    execFileSync(step.cmd, step.args, { cwd: repoDir, stdio: 'inherit' });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

export { parseImage, filterSnapshotPaths, buildPlan };
