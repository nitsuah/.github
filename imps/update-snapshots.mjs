import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

function parseImage(yamlText) {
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

function filterSnapshotPaths(paths) {
  const keep = [];
  const dropped = [];
  for (const p of paths) {
    if (p.endsWith('.png') && (p.includes('-snapshots/') || p.includes('__screenshots__/'))) {
      keep.push(p);
    } else {
      dropped.push(p);
    }
  }
  return { keep, dropped };
}

function buildPlan({ repoDir, image, files, branch }) {
  const plan = [];

  // Docker step (a): run with --update-snapshots=changed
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

  // Git checkout branch (b)
  plan.push({ cmd: 'git', args: ['checkout', '-b', branch] });

  // Git add kept files (c)
  if (files.length > 0) {
    plan.push({ cmd: 'git', args: ['add', '--', ...files] });
  }

  // Git commit (d)
  plan.push({ cmd: 'git', args: ['commit', '-m', 'test: refresh playwright snapshot baselines'] });

  // Git push (e)
  plan.push({ cmd: 'git', args: ['push', '-u', 'origin', branch] });

  // GH PR create (f)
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
  const out = execFileSync('git', [
    '-C', repoDir,
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all'
  ], { encoding: 'utf8' });

  // Parse NUL-delimited porcelain v1 output
  // Format: XY PATH (for normal) or XY OLD_PATH -> NEW_PATH (for renames)
  // where X = index status, Y = worktree status
  const records = out.split('\0').filter(Boolean);
  const files = [];

  for (const record of records) {
    if (record.length < 3) continue;
    const status = record.slice(0, 2);
    const pathData = record.slice(3);

    // Handle rename: "R  oldpath -> newpath"
    if (status[0] === 'R' || status[1] === 'R') {
      const parts = pathData.split(' -> ');
      if (parts.length === 2) {
        files.push(parts[1]); // new path
      } else {
        files.push(pathData);
      }
    } else {
      // Normal file path - may be Git-quoted
      let path = pathData;
      if (path.startsWith('"') && path.endsWith('"')) {
        // Unquote Git-style escaped paths
        path = path.slice(1, -1).replace(/\\([\\"abfnrtv])/g, (_, c) => {
          const escapes = { '\\': '\\', '"': '"', a: '\u0007', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
          return escapes[c] || c;
        });
      }
      files.push(path);
    }
  }

  return files;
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

  // Guard against pushing to main/master
  const defaultBranch = getDefaultBranch(repoDir);
  if (defaultBranch === 'main' || defaultBranch === 'master') {
    console.error('Error: cannot run on default branch (main/master). Create a feature branch first.');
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

export { parseImage, filterSnapshotPaths, buildPlan, main };
