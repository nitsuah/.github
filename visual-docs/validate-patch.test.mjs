// node --test visual-docs/*.test.mjs   (real git; no network)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { validate, parseRaw, pathProblem } from './validate-patch.mjs';

const script = path.resolve(import.meta.dirname, 'validate-patch.mjs');
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
const git = (cwd, ...args) => execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

// A base repo, plus helper to turn edits made in a scratch clone into a patch applied to a fresh clone.
function scenario(edit, { base = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-patch-'));
  const seed = path.join(root, 'seed'); fs.mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  const files = { 'README.md': 'hello\n', 'package.json': '{"name":"x"}\n', 'docs/screenshots/a.png': PNG, ...base };
  for (const [p, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(seed, p)), { recursive: true }); fs.writeFileSync(path.join(seed, p), c); }
  git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'base');
  const work = path.join(root, 'work'); git(root, 'clone', '-q', seed, work);
  edit(work);
  const patch = path.join(root, 'out.patch');
  git(work, 'add', '-A');
  fs.writeFileSync(patch, git(work, 'diff', '--cached', '--binary', '-M')); // -M on purpose: rename headers are attacker-controlled
  const target = path.join(root, 'target'); git(root, 'clone', '-q', seed, target);
  return { patch, target, run: (opts = {}) => validate({ patch, repo: target, ...opts }) };
}
const put = (dir, p, c) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), c); };

test('accepts screenshots, root-level diagrams and nested diagrams', () => {
  const s = scenario((w) => {
    put(w, 'docs/screenshots/a.png', Buffer.concat([PNG, Buffer.from([1])]));
    put(w, 'docs/screenshots/sub/b.png', PNG);
    put(w, 'docs/diagrams/architecture.svg', '<svg/>');
    put(w, 'docs/diagrams/arch/deep/foo.svg', '<svg/>');
    put(w, 'README.md', 'hello world\n');
  });
  const r = s.run(); assert.ok(r.ok, JSON.stringify(r)); assert.equal(r.files.length, 5);
});

test('accepts deleting a stale screenshot', () => {
  const s = scenario((w) => fs.rmSync(path.join(w, 'docs/screenshots/a.png')));
  assert.ok(s.run().ok);
});

test('empty patch reports no changes', () => {
  const s = scenario(() => {});
  const r = s.run(); assert.ok(r.ok); assert.equal(r.hasChanges, false);
});

test('rejects paths outside the allowlist and wrong extensions', () => {
  assert.ok(!scenario((w) => put(w, 'package.json', '{"evil":1}\n')).run().ok);
  assert.ok(!scenario((w) => put(w, 'docs/screenshots/x.svg', '<svg/>')).run().ok);
  assert.ok(!scenario((w) => put(w, 'docs/diagrams/x.mmd', 'graph TD')).run().ok);
  assert.ok(!scenario((w) => put(w, '.github/workflows/x.yml', 'on: push')).run().ok);
});

test('rename cannot hide a deletion outside the allowlist (both sides are validated)', () => {
  const s = scenario((w) => { fs.mkdirSync(path.join(w, 'docs/screenshots'), { recursive: true }); fs.renameSync(path.join(w, 'package.json'), path.join(w, 'docs/screenshots/pkg.png')); });
  assert.match(fs.readFileSync(s.patch, 'utf8'), /rename from package\.json/, 'fixture must carry a rename header');
  const r = s.run(); assert.ok(!r.ok);
  assert.ok(r.errors.some((e) => e.startsWith('package.json:')), JSON.stringify(r.errors));
});

test('rejects symlinks, executables and old-mode changes', () => {
  assert.ok(!scenario((w) => fs.symlinkSync('/etc/passwd', path.join(w, 'docs/screenshots/l.png'))).run().ok);
  const x = scenario((w) => { put(w, 'docs/screenshots/run.png', PNG); fs.chmodSync(path.join(w, 'docs/screenshots/run.png'), 0o755); });
  assert.ok(!x.run().ok);
});

test('rejects a file whose OLD mode was not regular, even if the new mode is', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-patch-old-'));
  const seed = path.join(root, 'seed'); fs.mkdirSync(path.join(seed, 'docs/screenshots'), { recursive: true });
  git(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'docs/screenshots/a.png'), PNG); fs.chmodSync(path.join(seed, 'docs/screenshots/a.png'), 0o755);
  git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'base');
  const work = path.join(root, 'work'); git(root, 'clone', '-q', seed, work);
  fs.writeFileSync(path.join(work, 'docs/screenshots/a.png'), Buffer.concat([PNG, Buffer.from([9])]));
  const patch = path.join(root, 'p.patch'); fs.writeFileSync(patch, git(work, 'diff', '--binary'));
  const r = validate({ patch, repo: seed });
  assert.ok(!r.ok); assert.ok(r.errors.some((e) => /100755/.test(e)), JSON.stringify(r.errors));
});

test('a large unsupported-mode patch is still rejected (no early-exit pipeline to hide behind)', () => {
  const s = scenario((w) => { for (let i = 0; i < 300; i++) fs.symlinkSync('x', path.join(w, 'docs/screenshots/l' + i + '.png')); });
  const r = s.run({ maxFiles: 1000 });
  assert.ok(!r.ok); assert.equal(r.errors.filter((e) => /file mode/.test(e)).length, 300);
});

test('enforces size and file-count limits', () => {
  const s = scenario((w) => put(w, 'docs/screenshots/big.png', Buffer.alloc(4096, 1)));
  assert.ok(!s.run({ maxBytes: 100 }).ok);
  const t = scenario((w) => { for (let i = 0; i < 5; i++) put(w, 'docs/screenshots/f' + i + '.png', PNG); });
  assert.ok(!t.run({ maxFiles: 3 }).ok);
});

test('a patch that does not apply, or targets a path outside the repo, fails', () => {
  const s = scenario(() => {});
  fs.writeFileSync(s.patch, 'diff --git a/../evil.png b/../evil.png\nnew file mode 100644\n--- /dev/null\n+++ b/../evil.png\n@@ -0,0 +1 @@\n+x\n');
  assert.throws(() => s.run());
});

test('pathProblem and parseRaw unit checks', () => {
  const rules = { screenshots: 'docs/screenshots', diagrams: 'docs/diagrams', readme: 'README.md' };
  for (const bad of ['..', 'a/../b', './x', '/etc/x', 'docs/screenshots/../../package.json', 'docs\\screenshots\\a.png', 'docs/screenshots/.git/x.png', 'docs/screenshotsX/a.png', 'docs/diagrams']) {
    assert.ok(pathProblem(bad, rules), bad);
  }
  for (const good of ['README.md', 'docs/screenshots/a.png', 'docs/diagrams/a.svg', 'docs/diagrams/x/y/z.svg']) assert.equal(pathProblem(good, rules), null, good);
  assert.deepEqual(parseRaw(Buffer.from(':100644 000000 aaaa 0000 D\0docs/a.png\0')), [{ oldMode: '100644', newMode: '000000', status: 'D', path: 'docs/a.png' }]);
  assert.throws(() => parseRaw(Buffer.from('garbage\0x\0')));
});

test('CLI: writes has_changes to GITHUB_OUTPUT and exits 1 on rejection', () => {
  const ok = scenario((w) => put(w, 'docs/diagrams/a.svg', '<svg/>'));
  const out = path.join(os.tmpdir(), 'gh-out-' + process.pid + '-' + Date.now());
  const r = spawnSync(process.execPath, [script, '--patch', ok.patch, '--repo', ok.target], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: out } });
  assert.equal(r.status, 0, r.stderr); assert.equal(fs.readFileSync(out, 'utf8'), 'has_changes=true\n');
  const bad = scenario((w) => put(w, 'package.json', 'x\n'));
  const b = spawnSync(process.execPath, [script, '--patch', bad.patch, '--repo', bad.target], { encoding: 'utf8' });
  assert.equal(b.status, 1); assert.match(b.stderr, /::error::package\.json/);
  const empty = scenario(() => {});
  const e = spawnSync(process.execPath, [script, '--patch', empty.patch, '--repo', empty.target], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: out } });
  assert.equal(e.status, 0); assert.ok(fs.readFileSync(out, 'utf8').endsWith('has_changes=false\n'));
});
