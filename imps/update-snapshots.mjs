import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const DOCKER_CMD = 'npm ci --no-audit --no-fund && npm run test:journeys -- --update-snapshots=changed';

export function parseImage(yamlText) {
  // Handle YAML variations: optional quotes, comments, indentation
  const lines = yamlText.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('default:')) {
      // Extract value after 'default:' - handle quotes and comments
      const afterDefault = trimmed.slice('default:'.length).trim();
      // Remove inline comments
      const withoutComment = afterDefault.split('#')[0].trim();
      // Remove surrounding quotes (single or double)
      const unquoted = withoutComment.replace(/^["']|["']$/g, '');
      const match = unquoted.match(/^(mcr\.microsoft\.com\/playwright:v[\w.\-]+)/);
      if (match) {
        return match[1];
      }
    }
  }
  throw new Error('No default Playwright image found in journeys.yml');
}

export function filterSnapshotPaths(paths) {
  const keep = [];
  const dropped = [];
  for (const p of paths) {
    if (p.endsWith('.png') && /(^|\/)([^/]+-snapshots|__screenshots__)\//.test(p)) {
      keep.push(p);
    } else {
      dropped.push(p);
    }
  }
  return { keep, dropped };
}

export function buildPlan({ repoDir, image, files, branch }) {
  const plan = [];

  plan.push({
    cmd: 'docker',
    args: [
      'run', '--rm',
      '-v', `${repoDir}:/app`,
      '-w', '/app',
      image,
      'sh', '-c',
      DOCKER_CMD
    ]
  });

  plan.push({ cmd: 'git', args: ['checkout', '-b', branch] });

  if (files.length > 0) {
    plan.push({ cmd: 'git', args: ['add', '--', ...files] });
  }

  plan.push({ cmd: 'git', args: ['commit', '-m', 'test: refresh playwright snapshot baselines'] });

  plan.push({ cmd: 'git', args: ['push', '-u', 'origin', branch] });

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

/** Paths from `git status --porcelain=v1 -z` output: records are `XY path`, and a rename or copy is followed by one extra record holding the old path. */
export function parsePorcelainZ(out) {
  const records = String(out).split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.length < 4) continue;
    files.push(rec.slice(3));
    if (/[RC]/.test(rec.slice(0, 2))) i++;
  }
  return files;
}

export function getChangedFiles(repoDir) {
  const out = execFileSync('git', ['-C', repoDir, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { encoding: 'utf8' });
  return parsePorcelainZ(out);
}

export function isClean(repoDir) {
  const out = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' });
  return out.trim() === '';
}

export function currentBranch(repoDir) {
  return execFileSync('git', ['-C', repoDir, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
}

export function getDefaultBranch(repoDir) {
  const out = execFileSync('git', ['-C', repoDir, 'symbolic-ref', 'refs/remotes/origin/HEAD'], { encoding: 'utf8' });
  return out.trim().replace('refs/remotes/origin/', '');
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_JOURNEYS = resolve(__dirname, '../.github/workflows/journeys.yml');

/** The plan `--dry-run` prints: the one docker step, then the publish steps for the files it would pick up. */
export function dryRunPlan({ repoDir, journeysPath }) {
  const image = parseImage(readFileSync(journeysPath, 'utf8'));
  return buildPlan({ repoDir, image, files: [], branch: 'snapshot-update' });
}

export function main(argv = process.argv.slice(2)) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo') opts.repo = argv[++i];
    else if (argv[i] === '--journeys') opts.journeys = argv[++i];
    else if (argv[i] === '--dry-run') opts.dryRun = true;
  }
  if (!opts.repo) {
    console.error('Error: --repo <dir> is required');
    process.exit(1);
  }
  const repoDir = resolve(opts.repo);
  const journeysPath = opts.journeys ? resolve(opts.journeys) : DEFAULT_JOURNEYS;

  if (!isClean(repoDir)) {
    console.error('Error: working tree is not clean');
    process.exit(1);
  }
  if (currentBranch(repoDir) === getDefaultBranch(repoDir)) {
    console.error('Error: this is the default branch; check out a feature branch first.');
    process.exit(1);
  }

  if (opts.dryRun) {
    console.log(JSON.stringify(dryRunPlan({ repoDir, journeysPath }), null, 2));
    return;
  }

  try {
    execFileSync('gh', ['auth', 'status'], { stdio: 'ignore' });
  } catch {
    console.error('Error: the gh CLI is missing or not signed in (gh auth status); it opens the draft PR at the end.');
    process.exit(1);
  }

  const image = parseImage(readFileSync(journeysPath, 'utf8'));
  const [docker] = buildPlan({ repoDir, image, files: [], branch: 'x' });
  execFileSync(docker.cmd, docker.args, { stdio: 'inherit' });

  const { keep, dropped } = filterSnapshotPaths(getChangedFiles(repoDir));
  if (dropped.length > 0) console.log('Left out (not snapshot PNGs):', dropped.join(', '));
  if (keep.length === 0) {
    console.log('No snapshot files changed');
    return;
  }
  const branch = `snapshot-update-${Date.now()}`;
  // The docker step already ran above; the rest of the plan publishes the kept files.
  for (const step of buildPlan({ repoDir, image, files: keep, branch }).slice(1)) {
    execFileSync(step.cmd, step.args, { cwd: repoDir, stdio: 'inherit' });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
