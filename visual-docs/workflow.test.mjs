// Static guards for the reusable workflow: regressions the per-repo copies kept shipping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// Guards look at code, not at the comments that explain why a pattern is banned.
const code = (s) => s.split('\n').filter((l) => !/^\s*(#|\/\/)/.test(l)).join('\n');
const wf = code(fs.readFileSync(path.join(root, '.github/workflows/visual-docs.yml'), 'utf8'));
const diff = code(fs.readFileSync(path.join(import.meta.dirname, 'visual-diff.mjs'), 'utf8'));
const section = (name) => wf.slice(wf.indexOf('\n  ' + name + ':\n'));

test('is a reusable workflow with least-privilege defaults', () => {
  assert.match(wf, /^on:\n  workflow_call:/m);
  assert.match(wf, /^permissions: \{\}$/m);
  assert.ok(!/tools_ref/.test(wf), 'tooling comes from the pinned workflow commit, not an input');
  assert.ok(!/github\.workflow_sha/.test(wf), 'in a called workflow github.workflow_sha is the CALLER commit');
  assert.equal((wf.match(/ref: \$\{\{ job\.workflow_sha \}\}/g) || []).length, 2);
  assert.equal((wf.match(/repository: \$\{\{ job\.workflow_repository \}\}/g) || []).length, 2);
  const regen = section('regenerate').split('\n  open-pr:')[0];
  assert.match(regen, /permissions:\n      contents: read/);
  assert.ok(!/contents: write|pull-requests: write/.test(regen), 'untrusted job must not hold write permissions');
  assert.match(section('open-pr'), /contents: write\n      pull-requests: write/);
});

test('every checkout drops credentials and every action is pinned to a full SHA', () => {
  const checkouts = wf.match(/uses: actions\/checkout@/g) || [];
  const persists = wf.match(/persist-credentials: false/g) || [];
  assert.equal(persists.length, checkouts.length);
  for (const m of wf.matchAll(/^\s+(?:- )?uses: ([^\s]+)@([^\s]+)/gm)) assert.match(m[2], /^[0-9a-f]{40}$/, m[1]);
});

test('the trusted job runs only the pinned validator: no npm, no repo or artifact code', () => {
  const trusted = section('open-pr');
  assert.ok(!/npm |npx |bash -c|node -e/.test(trusted));
  assert.match(trusted, /validate-patch\.mjs/);
  assert.match(trusted, /add-paths:/);
});

test('findings that recurred in the per-repo copies stay fixed', () => {
  assert.ok(!/sharp\/lib\/index\.js|VISUAL_DIFF_SHARP_MODULE/.test(wf + diff), 'deep sharp path does not exist in 0.35');
  assert.match(diff, /^import sharp from 'sharp';$/m);
  assert.match(wf, /VISUAL_VIEWPORT: \$\{\{ inputs\.viewport \}\}/);
  for (const line of wf.split('\n').filter((l) => /\|\| true/.test(l))) assert.match(line, /command -v/, 'only the Chrome probe may swallow a failure: ' + line.trim());
  assert.ok(!/event\.before/.test(wf), 'baseline must come from the checked-out commit, never an all-zero event SHA');
  assert.match(wf, /VISUAL_BASE_SHA=\$base/);
  assert.match(wf, /name: visual-review\n(?:.*\n)*?/);
  assert.match(wf, /if: \$\{\{ !cancelled\(\) \}\}\n        with:\n          name: visual-review/, 'evidence must upload even when RED fails the step');
  assert.ok(!/grep -q/.test(wf), 'grep -q under pipefail can SIGPIPE its producer');
});

test('workflow inputs reach shell only through env, never interpolated into run scripts', () => {
  for (const block of wf.split(/\n\s+run: /).slice(1)) {
    const body = block.split(/\n      - |\n  [a-z-]+:\n/)[0];
    assert.ok(!/\$\{\{\s*inputs\./.test(body), 'inputs interpolated into a run script: ' + body.slice(0, 80));
  }
});

test('package pins sharp exactly and has a lockfile', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'package.json'), 'utf8'));
  assert.match(pkg.dependencies.sharp, /^\d+\.\d+\.\d+$/);
  assert.ok(fs.existsSync(path.join(import.meta.dirname, 'package-lock.json')));
});
