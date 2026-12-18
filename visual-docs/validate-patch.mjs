#!/usr/bin/env node
// Trusted-job gate for the generated visual-docs patch.
//
//   node validate-patch.mjs --patch FILE [--repo DIR] [--screenshots docs/screenshots]
//        [--diagrams docs/diagrams] [--readme README.md] [--max-bytes N] [--max-files N]
//
// Applies the (untrusted) patch to the index of --repo, then validates the RESULT, not the patch
// text: `git diff --cached --raw -z --no-renames` lists every touched path separately (both sides
// of a rename appear as a delete plus an add) with old and new modes. It never executes anything
// from the patch or the repository. Exit 0 = valid (or empty), 1 = rejected, 2 = bad usage.
// When GITHUB_OUTPUT is set it writes has_changes=true|false.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const REGULAR_OR_ABSENT = new Set(['100644', '000000']);
const SCREENSHOT_EXT = /\.(png|jpe?g|webp)$/i;
const DIAGRAM_EXT = /\.(svg|png)$/i;

function cleanDir(name, value) {
  const v = String(value).replace(/\/+$/, '');
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(v) || v.split('/').some((s) => s === '..' || s === '.' || s.toLowerCase() === '.git')) {
    throw new Error('invalid --' + name + ' path: ' + value);
  }
  return v;
}

export function pathProblem(file, { screenshots, diagrams, readme }) {
  if (file.includes('\\') || file.includes('\0') || file.startsWith('/')) return 'unsafe path';
  const segs = file.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git')) return 'path traversal or .git segment';
  if (readme && file === readme) return null;
  // `*` semantics: any depth below the directory, so nested diagram folders are valid.
  if (file.startsWith(screenshots + '/')) return SCREENSHOT_EXT.test(file) ? null : 'unsupported screenshot type';
  if (file.startsWith(diagrams + '/')) return DIAGRAM_EXT.test(file) ? null : 'unsupported diagram type';
  return 'outside the generated-output allowlist';
}

export function parseRaw(buf) {
  const parts = buf.toString('utf8').split('\0');
  if (parts[parts.length - 1] === '') parts.pop();
  const entries = [];
  for (let i = 0; i < parts.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(parts[i]);
    if (!m || parts[i + 1] === undefined) throw new Error('unparseable git diff output: ' + parts[i]);
    entries.push({ oldMode: m[1], newMode: m[2], status: m[3], path: parts[i + 1] });
  }
  return entries;
}

export function validate({ patch, repo = '.', screenshots = 'docs/screenshots', diagrams = 'docs/diagrams',
  readme = 'README.md', maxBytes = 50 * 1024 * 1024, maxFiles = 500 }) {
  const rules = { screenshots: cleanDir('screenshots', screenshots), diagrams: cleanDir('diagrams', diagrams), readme: readme ? cleanDir('readme', readme) : '' };
  const git = (args, opts = {}) => execFileSync('git', args, { cwd: repo, maxBuffer: 1 << 30, ...opts });
  const size = fs.statSync(patch).size;
  if (size === 0) return { ok: true, hasChanges: false, files: [] };
  if (size > maxBytes) return { ok: false, errors: ['patch is ' + size + ' bytes, over the ' + maxBytes + ' byte limit'] };
  git(['apply', '--index', '--whitespace=nowarn', path.resolve(patch)], { stdio: ['ignore', 'pipe', 'pipe'] });
  const entries = parseRaw(git(['diff', '--cached', '--raw', '-z', '--no-renames', '--no-ext-diff']));
  const errors = [];
  if (entries.length === 0) return { ok: true, hasChanges: false, files: [] };
  if (entries.length > maxFiles) errors.push(entries.length + ' files changed, over the limit of ' + maxFiles);
  for (const e of entries) {
    const problem = pathProblem(e.path, rules);
    if (problem) errors.push(e.path + ': ' + problem);
    // Check EVERY entry (no early exit): old and new mode must both be a regular file or absent.
    if (!REGULAR_OR_ABSENT.has(e.oldMode) || !REGULAR_OR_ABSENT.has(e.newMode)) {
      errors.push(e.path + ': unsupported file mode ' + e.oldMode + ' -> ' + e.newMode + ' (symlink, executable or submodule)');
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, hasChanges: true, files: entries.map((e) => e.path) };
}

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i < 0 ? fallback : process.argv[i + 1];
}

function main() {
  const patch = arg('patch', '');
  if (!patch || !fs.existsSync(patch)) { console.error('Usage: node validate-patch.mjs --patch FILE [--repo DIR] ...'); process.exit(2); }
  let result;
  try {
    result = validate({
      patch, repo: arg('repo', '.'), screenshots: arg('screenshots', 'docs/screenshots'),
      diagrams: arg('diagrams', 'docs/diagrams'), readme: arg('readme', 'README.md'),
      maxBytes: Number(arg('max-bytes', 50 * 1024 * 1024)), maxFiles: Number(arg('max-files', 500)),
    });
  } catch (e) {
    console.error('::error::patch did not apply or validate: ' + (String(e.stderr ?? '').trim() || e.message));
    process.exit(1);
  }
  if (!result.ok) {
    for (const err of result.errors) console.error('::error::' + err);
    process.exit(1);
  }
  console.log(result.hasChanges ? 'Validated ' + result.files.length + ' generated file(s).' : 'No generated changes.');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'has_changes=' + result.hasChanges + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
