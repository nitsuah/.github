import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CACHE_TTL_MS, cacheKey, isReadOnlyCall, isStableLookup,
  ghCache, withCache, cachedJson
} from './gh-cache.mjs';

test('cacheKey stable 16 hex chars', () => {
  const k1 = cacheKey(['search', 'issues', 'x']);
  const k2 = cacheKey(['search', 'issues', 'x']);
  assert.strictEqual(k1, k2);
  assert.strictEqual(k1.length, 16);
  assert.ok(/^[0-9a-f]+$/.test(k1));
});

test('cacheKey differs when args differ', () => {
  assert.strictEqual(cacheKey(['a']), cacheKey(['a']));
  assert.ok(cacheKey(['a']) !== cacheKey(['b']));
});

test('isReadOnlyCall readOnly search issues', () => assert.ok(isReadOnlyCall(['search', 'issues', 'x'])));
test('isReadOnlyCall readOnly repo list', () => assert.ok(isReadOnlyCall(['repo', 'list', 'o'])));
test('isReadOnlyCall readOnly issue view', () => assert.ok(isReadOnlyCall(['issue', 'view', '1'])));
test('isReadOnlyCall readOnly api user', () => assert.ok(isReadOnlyCall(['api', 'user'])));
test('isReadOnlyCall mutating issue edit', () => assert.ok(!isReadOnlyCall(['issue', 'edit', '1'])));
test('isReadOnlyCall mutating issue comment', () => assert.ok(!isReadOnlyCall(['issue', 'comment', '1'])));
test('isReadOnlyCall mutating label create', () => assert.ok(!isReadOnlyCall(['label', 'create', 'x'])));
test('isReadOnlyCall mutating api POST', () => assert.ok(!isReadOnlyCall(['api', '-X', 'POST', 'repos/o/r/issues'])));
test('isReadOnlyCall mutating api field', () => assert.ok(!isReadOnlyCall(['api', 'repos/o/r/issues', '-f', 'title=x'])));

test('isStableLookup true repo list', () => assert.ok(isStableLookup(['repo', 'list', 'nitsuah'])));
test('isStableLookup true search issues imp-brief', () => assert.ok(isStableLookup(['search', 'issues', 'imp-brief', '--repo', 'o/r'])));
test('isStableLookup false queue search', () => assert.ok(!isStableLookup(['search', 'issues', '--label', 'imp:ready'])));
test('isStableLookup false claim search', () => assert.ok(!isStableLookup(['search', 'issues', '--label', 'imp:working'])));

test('ghCache miss then hit after put', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const cache = ghCache({ dir });
  assert.strictEqual(cache.get(['a']), null);
  cache.put(['a'], 'hello');
  assert.strictEqual(cache.get(['a']), 'hello');
  rmSync(dir, { recursive: true, force: true });
});

test('ghCache hit at 599s miss at 600s', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  let t = 1000;
  const cache = ghCache({ dir, now: () => t });
  cache.put(['x'], 'y');
  t += 599_000;
  assert.strictEqual(cache.get(['x']), 'y');
  t += 2_000;
  assert.strictEqual(cache.get(['x']), null);
  rmSync(dir, { recursive: true, force: true });
});

test('ghCache clear empties it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const cache = ghCache({ dir });
  cache.put(['a'], 'b');
  cache.clear();
  assert.strictEqual(cache.get(['a']), null);
  rmSync(dir, { recursive: true, force: true });
});

test('ghCache unwritable dir quietly misses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const badDir = join(dir, 'not-a-dir');
  writeFileSync(badDir, 'x');
  const cache = ghCache({ dir: badDir });
  cache.put(['a'], 'b');
  assert.strictEqual(cache.get(['a']), null);
  rmSync(dir, { recursive: true, force: true });
});

test('withCache shape string two identical repo list calls run fake once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const cache = ghCache({ dir });
  let runs = 0;
  const run = withCache(async (args) => { runs++; return `out-${args[2]}`; }, { cache, match: isStableLookup });
  const a = await run(['repo', 'list', 'o']);
  const b = await run(['repo', 'list', 'o']);
  assert.strictEqual(a, 'out-o');
  assert.strictEqual(b, 'out-o');
  assert.strictEqual(runs, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('withCache shape string throwing run not cached and rethrows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const cache = ghCache({ dir });
  let runs = 0;
  const run = withCache(async () => { runs++; throw new Error('boom'); }, { cache, match: isStableLookup });
  await assert.rejects(run(['repo', 'list', 'o']), /boom/);
  await assert.rejects(run(['repo', 'list', 'o']), /boom/);
  assert.strictEqual(runs, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('withCache shape string search issues --label imp:ready passed through every time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const cache = ghCache({ dir });
  let runs = 0;
  const run = withCache(async (args) => { runs++; return args.join(' '); }, { cache, match: isStableLookup });
  const a = await run(['search', 'issues', '--label', 'imp:ready']);
  const b = await run(['search', 'issues', '--label', 'imp:ready']);
  assert.strictEqual(runs, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('withCache shape string issue edit between repo list calls clears cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const cache = ghCache({ dir });
  let runs = 0;
  const run = withCache(async (args) => { runs++; return `out-${args[2]}`; }, { cache, match: isStableLookup });
  await run(['repo', 'list', 'o']);
  await run(['issue', 'edit', '1', '--body', 'x']);
  await run(['repo', 'list', 'o']);
  assert.strictEqual(runs, 3); // the edit runs, and clears the cache, so the second list runs again
  rmSync(dir, { recursive: true, force: true });
});

test('withCache shape result code 1 not stored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const cache = ghCache({ dir });
  let runs = 0;
  const run = withCache(async () => { runs++; return { code: 1, out: 'err' }; }, { cache, match: isStableLookup, shape: 'result' });
  const a = await run(['repo', 'list', 'o']);
  const b = await run(['repo', 'list', 'o']);
  assert.strictEqual(a.code, 1);
  assert.strictEqual(b.code, 1);
  assert.strictEqual(runs, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('withCache shape result hit returns { code: 0, out }', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const cache = ghCache({ dir });
  let runs = 0;
  const run = withCache(async () => { runs++; return { code: 0, out: 'ok' }; }, { cache, match: isStableLookup, shape: 'result' });
  const a = await run(['repo', 'list', 'o']);
  const b = await run(['repo', 'list', 'o']);
  assert.deepStrictEqual(a, { code: 0, out: 'ok' });
  assert.deepStrictEqual(b, { code: 0, out: 'ok' });
  assert.strictEqual(runs, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('cachedJson second call does not call getJson', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const cache = ghCache({ dir });
  let calls = 0;
  const getJson = async () => { calls++; return { x: 1 }; };
  const a = await cachedJson(cache, ['a'], getJson);
  const b = await cachedJson(cache, ['a'], getJson);
  assert.deepStrictEqual(a, { x: 1 });
  assert.deepStrictEqual(b, { x: 1 });
  assert.strictEqual(calls, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('cachedJson throw stores nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const cache = ghCache({ dir });
  let calls = 0;
  const getJson = async () => { calls++; throw new Error('x'); };
  await assert.rejects(cachedJson(cache, ['a'], getJson), /x/);
  await assert.rejects(cachedJson(cache, ['a'], getJson), /x/);
  assert.strictEqual(calls, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('isReadOnlyCall mutating api --method=DELETE', () => assert.ok(!isReadOnlyCall(['api', 'repos/o/r/issues/1', '--method=DELETE'])));
test('isReadOnlyCall mutating api attached -XPATCH', () => assert.ok(!isReadOnlyCall(['api', '-XPATCH', 'repos/o/r/issues/1'])));
test('isReadOnlyCall mutating api --raw-field=title=x', () => assert.ok(!isReadOnlyCall(['api', 'repos/o/r/issues', '--raw-field=title=x'])));
test('isReadOnlyCall mutating api attached -ftitle=x', () => assert.ok(!isReadOnlyCall(['api', 'repos/o/r/issues', '-ftitle=x'])));
test('isStableLookup false imp-brief search filtered on imp:ready', () => assert.ok(!isStableLookup(['search', 'issues', 'imp-brief', '--label', 'imp:ready'])));
test('isStableLookup false imp-brief search with --label=imp:working', () => assert.ok(!isStableLookup(['search', 'issues', 'imp-brief', '--label=imp:working'])));
test('withCache non-matching write clears cache even when it throws', async () => {
  let cleared = 0;
  const cache = { get: () => null, put() {}, clear: () => { cleared++; } };
  const wrapped = withCache(async () => { throw new Error('boom'); }, { cache });
  await assert.rejects(wrapped(['issue', 'edit', '1']));
  assert.equal(cleared, 1);
});
test('withCache non-matching read-only call does not clear', async () => {
  let cleared = 0;
  const cache = { get: () => null, put() {}, clear: () => { cleared++; } };
  const wrapped = withCache(async () => 'ok', { cache });
  assert.equal(await wrapped(['search', 'issues', '--label', 'imp:ready']), 'ok');
  assert.equal(cleared, 0);
});

test('withCache a read pending across a write does not store its result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const cache = ghCache({ dir });
  let release;
  const gate = new Promise((r) => { release = r; });
  let runs = 0;
  const run = withCache(async (args) => { runs++; if (args[0] === 'repo' && runs === 1) await gate; return 'out'; }, { cache, match: isStableLookup });
  const pending = run(['repo', 'list', 'o']);
  await run(['issue', 'edit', '1']);
  release();
  await pending;
  assert.strictEqual(cache.get(['repo', 'list', 'o']), null);
  rmSync(dir, { recursive: true, force: true });
});
test('ghCache put leaves no temp files behind', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-cache-'));
  const cache = ghCache({ dir });
  cache.put(['repo', 'list', 'o'], 'a');
  cache.put(['repo', 'list', 'o'], 'b');
  assert.strictEqual(cache.get(['repo', 'list', 'o']), 'b');
  assert.deepStrictEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  rmSync(dir, { recursive: true, force: true });
});
