import { test } from 'node:test';
import { strictEqual, deepEqual, throws, match, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pickImage, makePatch, applyPatch } from './snapshot-patch.mjs';

const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t.test', ...a], { encoding: 'utf8' });
const SHOT = 'tests/journeys/__screenshots__/a.spec.js/[phone] home/1.png';
const put = (dir, file, text) => {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), text);
};

/** Two identical repos (the two jobs' checkouts) with one committed baseline. */
function repos(t) {
  const root = mkdtempSync(join(tmpdir(), 'snapp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [a, b] = ['a', 'b'].map((n) => join(root, n));
  mkdirSync(a);
  git(a, 'init', '-q', '-b', 'main');
  put(a, SHOT, '\0old');
  git(a, 'add', '.');
  git(a, 'commit', '-q', '-m', 'init');
  execFileSync('git', ['clone', '-q', a, b]);
  return { a, b, patch: join(root, 'p.patch') };
}

test('image: defaults to the journeys.yml pin, takes a pinned override, rejects anything else', () => {
  const pin = /default: (mcr\.microsoft\.com\/playwright:\S+)/.exec(readFileSync(new URL('../.github/workflows/journeys.yml', import.meta.url), 'utf8'))[1];
  strictEqual(pickImage(''), pin);
  strictEqual(pickImage('mcr.microsoft.com/playwright:v1.66.0-noble'), 'mcr.microsoft.com/playwright:v1.66.0-noble');
  for (const bad of ['ubuntu:24.04', 'mcr.microsoft.com/playwright:latest', '--privileged']) throws(() => pickImage(bad), /pinned/);
});

test('make and apply carry only the baseline PNGs across', (t) => {
  const { a, b, patch } = repos(t);
  put(a, SHOT, '\0new');
  put(a, 'src/app.js', 'x');
  deepEqual(makePatch(a, patch), [SHOT]);
  deepEqual(applyPatch(b, patch), [SHOT]);
  strictEqual(readFileSync(join(b, SHOT), 'utf8'), '\0new');
});

test('no baseline change gives an empty patch', (t) => {
  const { a, patch } = repos(t);
  put(a, 'src/app.js', 'x');
  deepEqual(makePatch(a, patch), []);
  strictEqual(readFileSync(patch, 'utf8'), '');
});

test('apply rejects a file outside the snapshot folders', (t) => {
  const { a, b, patch } = repos(t);
  put(a, '.github/workflows/x.yml', 'on: push\n');
  git(a, 'add', '.');
  writeFileSync(patch, git(a, 'diff', '--cached', '--binary'));
  throws(() => applyPatch(b, patch), /x\.yml/);
});

test('apply rejects a symlink named like a baseline', { skip: process.platform === 'win32' }, (t) => {
  const { a, b, patch } = repos(t);
  symlinkSync('/etc/hostname', join(a, 'tests/journeys/__screenshots__/l.png'));
  git(a, 'add', '.');
  writeFileSync(patch, git(a, 'diff', '--cached', '--binary'));
  throws(() => applyPatch(b, patch), /l\.png/);
});

test('workflow: dispatch only, write token only in the PR job, draft PR', () => {
  const y = readFileSync(new URL('../.github/workflows/journeys-snapshots.yml', import.meta.url), 'utf8').replace(/\r/g, '');
  const [regenerate, openPr] = y.split('\n  open-pr:');
  match(regenerate, /if: github\.event_name == 'workflow_dispatch'/);
  ok(!regenerate.includes(': write'));
  deepEqual(openPr.match(/^ +[\w-]+: write$/gm).map((l) => l.trim()), ['contents: write', 'pull-requests: write']);
  match(openPr, /draft: always-true/);
  ok(!openPr.includes('docker ') && !openPr.includes('npm '));
});
