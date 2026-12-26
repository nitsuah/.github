#!/usr/bin/env node
//   node snapshot-patch.mjs image [override]    the Playwright image to run (default: journeys.yml's pin)
//   node snapshot-patch.mjs make <repo> <file>  untrusted job: patch of the changed baseline PNGs only
//   node snapshot-patch.mjs apply <repo> <file> write job: apply it, reject anything but baseline PNGs
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseImage, filterSnapshotPaths, getChangedFiles } from '../imps/update-snapshots.mjs';
import { parseRaw } from '../visual-docs/validate-patch.mjs';

const JOURNEYS = fileURLToPath(new URL('../.github/workflows/journeys.yml', import.meta.url));
const IMAGE = /^mcr\.microsoft\.com\/playwright:v\d+\.\d+\.\d+(-[a-z]+)?$/;
const git = (repo, ...args) => execFileSync('git', ['-C', repo, '--literal-pathspecs', ...args], { maxBuffer: 1 << 28 });

export function pickImage(override) {
  const image = override || parseImage(readFileSync(JOURNEYS, 'utf8'));
  if (!IMAGE.test(image)) throw new Error(`not a pinned Playwright image: ${image}`);
  return image;
}

export function makePatch(repo, file) {
  const { keep, dropped } = filterSnapshotPaths(getChangedFiles(repo));
  if (dropped.length) console.log('Left out (not snapshot PNGs):', dropped.join(', '));
  if (keep.length) git(repo, 'add', '--', ...keep);
  writeFileSync(file, keep.length ? git(repo, 'diff', '--cached', '--binary', '--no-renames', '--no-ext-diff', '--', ...keep) : '');
  return keep;
}

export function applyPatch(repo, file) {
  git(repo, 'apply', '--index', '--binary', resolve(file));
  const entries = parseRaw(git(repo, 'diff', '--cached', '--raw', '-z', '--no-renames', '--no-ext-diff'));
  const { dropped } = filterSnapshotPaths(entries.map((e) => e.path));
  const odd = entries.filter((e) => ![e.oldMode, e.newMode].every((m) => m === '100644' || m === '000000'));
  const bad = [...dropped, ...odd.map((e) => e.path)];
  if (bad.length) throw new Error(`not a plain snapshot PNG: ${bad.join(', ')}`);
  return entries.map((e) => e.path);
}

function main([cmd, a, b]) {
  if (cmd === 'image') return console.log(pickImage(a));
  if (cmd !== 'make' && cmd !== 'apply') throw new Error('usage: snapshot-patch.mjs image|make|apply');
  const files = (cmd === 'make' ? makePatch : applyPatch)(a, b);
  console.log(`${files.length} baseline PNG(s).`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `has_changes=${files.length > 0}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
