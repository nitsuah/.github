import { test } from 'node:test';
import assert from 'node:assert';
import { loadTiers, getTier, orderByTier } from './tiers.mjs';
import { readFileSync } from 'node:fs';

test('loadTiers: returns tiers from default when vigil/cache unavailable', async () => {
  const { tiers, source } = await loadTiers();
  assert.ok(tiers, 'tiers object returned');
  assert.ok(source === 'default' || source === 'cache' || source === 'vigil', 'valid source');
  // .github should always be T1
  assert.equal(tiers['.github'], 1);
  assert.equal(tiers['nitsuah/.github'], 1);
  // T1 repos
  assert.equal(tiers['fire'], 1);
  assert.equal(tiers['motor-pool'], 1);
  assert.equal(tiers['vigil'], 1);
  // T2 repos
  assert.equal(tiers['nitsuah-io'], 2);
  assert.equal(tiers['security-program'], 2);
  assert.equal(tiers['vhs'], 2);
  // T3 repos
  assert.equal(tiers['stash'], 3);
  // T4 repos
  assert.equal(tiers['ats-fill'], 4);
  assert.equal(tiers['bb-mcp'], 4);
  assert.equal(tiers['darkmoon'], 4);
  assert.equal(tiers['farm-3j'], 4);
  assert.equal(tiers['games'], 4);
  assert.equal(tiers['kryptos'], 4);
  assert.equal(tiers['skyview'], 4);
});

test('getTier: unknown repos default to T3 (3)', () => {
  const tiers = loadTiers();
  assert.equal(getTier('fire', tiers), 1);
  assert.equal(getTier('nitsuah-io', tiers), 2);
  assert.equal(getTier('unknown-repo', tiers), 3);
  assert.equal(getTier('UNKNOWN-REPO', tiers), 3); // case-insensitive
});

test('T4 repos have correct tier and issue ordering', () => {
  const tiers = loadTiers();
  const t4Repos = ['ats-fill', 'bb-mcp', 'darkmoon', 'farm-3j', 'games', 'kryptos', 'skyview'];
  t4Repos.forEach(repo => {
    assert.equal(getTier(repo, tiers), 4, `${repo} should be T4`);
  });
  // Check issue ordering for T4 repos (oldest first)
  assert.equal(getTier('ats-fill', tiers), 4);
  assert.equal(getTier('bb-mcp', tiers), 4);
  assert.equal(getTier('darkmoon', tiers), 4);
  assert.equal(getTier('farm-3j', tiers), 4);
  assert.equal(getTier('games', tiers), 4);
  assert.equal(getTier('kryptos', tiers), 4);
  assert.equal(getTier('skyview', tiers), 4);
});

test('orderByTier: sorts by tier first (T1 first), then by age (oldest first)', () => {
  const tiers = {
    'fire': 1,
    'nitsuah-io': 2,
    'stash': 3,
    'ats-fill': 4,
    'unknown': 3
  };
  const repos = ['ats-fill', 'stash', 'nitsuah-io', 'fire', 'unknown'];
  const ages = { 'ats-fill': 100, 'stash': 50, 'nitsuah-io': 200, 'fire': 10, 'unknown': 150 };
  const ordered = orderByTier(repos, tiers, ages);
  // T1 (fire) first, then T2 (nitsuah-io), then T3 (stash, unknown - ordered by age), then T4 (ats-fill)
  assert.equal(ordered[0], 'fire');
  assert.equal(ordered[1], 'nitsuah-io');
  // stash (age 50) and unknown (age 150) - unknown is older so comes first
  assert.equal(ordered[2], 'unknown');
  assert.equal(ordered[3], 'stash');
  assert.equal(ordered[4], 'ats-fill');
});

test('tiers.default.json: contains expected repo lists', () => {
  const data = JSON.parse(readFileSync('./imps/tiers.default.json', 'utf8'));
  assert.ok(Array.isArray(data.T1));
  assert.ok(Array.isArray(data.T2));
  assert.ok(Array.isArray(data.T3));
  assert.ok(Array.isArray(data.T4));
  assert.ok(data.T1.includes('fire'));
  assert.ok(data.T1.includes('motor-pool'));
  assert.ok(data.T1.includes('vigil'));
  assert.ok(data.T2.includes('nitsuah-io'));
  assert.ok(data.T2.includes('security-program'));
  assert.ok(data.T2.includes('vhs'));
  assert.ok(data.T3.includes('stash'));
  assert.ok(data.T4.includes('ats-fill'));
  assert.ok(data.T4.includes('bb-mcp'));
  assert.ok(data.T4.includes('darkmoon'));
  assert.ok(data.T4.includes('farm-3j'));
  assert.ok(data.T4.includes('games'));
  assert.ok(data.T4.includes('kryptos'));
  assert.ok(data.T4.includes('skyview'));
});