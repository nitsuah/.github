import { test } from 'node:test';
import assert from 'node:assert';
import { pickIssues } from './queue.mjs';

test('pickIssues: tier-aware ordering (T1 before T2 before T3 before T4)', () => {
  const candidates = [
    { repo: 'ats-fill', number: 1, labels: [], createdAt: '2024-01-01T00:00:00Z', title: 'T4 issue' },
    { repo: 'stash', number: 2, labels: [], createdAt: '2024-01-01T00:00:00Z', title: 'T3 issue' },
    { repo: 'nitsuah-io', number: 3, labels: [], createdAt: '2024-01-01T00:00:00Z', title: 'T2 issue' },
    { repo: 'fire', number: 4, labels: [], createdAt: '2024-01-01T00:00:00Z', title: 'T1 issue' },
  ];
  const repos = {
    'ats-fill': { impPRs: 0, humanPRs: 0, lastCommitHours: 100 },
    'stash': { impPRs: 0, humanPRs: 0, lastCommitHours: 100 },
    'nitsuah-io': { impPRs: 0, humanPRs: 0, lastCommitHours: 100 },
    'fire': { impPRs: 0, humanPRs: 0, lastCommitHours: 100 },
  };
  const tiers = {
    'fire': 1,
    'nitsuah-io': 2,
    'stash': 3,
    'ats-fill': 4,
  };
  const picked = pickIssues({ candidates, repos, max: 10, tiers, wsjf: false });
  const pickedRepos = picked.map(p => p.repo);
  // T1 (fire) first, then T2 (nitsuah-io), then T3 (stash), then T4 (ats-fill)
  assert.equal(pickedRepos[0], 'fire');
  assert.equal(pickedRepos[1], 'nitsuah-io');
  assert.equal(pickedRepos[2], 'stash');
  assert.equal(pickedRepos[3], 'ats-fill');
});

test('pickIssues: within same tier, older issues picked first', () => {
  const candidates = [
    { repo: 'fire', number: 1, labels: [], createdAt: '2024-01-02T00:00:00Z', title: 'newer T1' },
    { repo: 'fire', number: 2, labels: [], createdAt: '2024-01-01T00:00:00Z', title: 'older T1' },
    { repo: 'motor-pool', number: 3, labels: [], createdAt: '2024-01-03T00:00:00Z', title: 'newest T1' },
  ];
  const repos = {
    'fire': { impPRs: 0, humanPRs: 0, lastCommitHours: 100 },
    'motor-pool': { impPRs: 0, humanPRs: 0, lastCommitHours: 100 },
  };
  const tiers = {
    'fire': 1,
    'motor-pool': 1,
  };
  const picked = pickIssues({ candidates, repos, max: 10, tiers, wsjf: false, perRepo: 3 });
  const pickedNumbers = picked.map(p => p.number);
  // Older first: #2 (Jan 1), #1 (Jan 2), #3 (Jan 3)
  assert.deepEqual(pickedNumbers, [2, 1, 3]);
});

test('pickIssues: T1 repos may take second concurrent run before T4 gets first', () => {
  const candidates = [
    { repo: 'ats-fill', number: 1, labels: [], createdAt: '2024-01-01T00:00:00Z', title: 'T4 issue' },
    { repo: 'fire', number: 2, labels: [], createdAt: '2024-01-01T00:00:00Z', title: 'T1 issue 1' },
    { repo: 'fire', number: 3, labels: [], createdAt: '2024-01-01T00:00:00Z', title: 'T1 issue 2' },
    { repo: 'motor-pool', number: 4, labels: [], createdAt: '2024-01-01T00:00:00Z', title: 'T1 issue 3' },
  ];
  const repos = {
    'ats-fill': { impPRs: 0, humanPRs: 0, lastCommitHours: 100 },
    'fire': { impPRs: 0, humanPRs: 0, lastCommitHours: 100 },
    'motor-pool': { impPRs: 0, humanPRs: 0, lastCommitHours: 100 },
  };
  const tiers = {
    'fire': 1,
    'motor-pool': 1,
    'ats-fill': 4,
  };
  const picked = pickIssues({ candidates, repos, max: 10, tiers, wsjf: false, perRepo: 2 });
  const pickedRepos = picked.map(p => p.repo);
  // T1 repos (fire, motor-pool) should be picked before T4 (ats-fill)
  // With perRepo: 2, fire can have 2, motor-pool 1, ats-fill 1
  // But tier ordering means all T1 issues come first
  assert.equal(pickedRepos[0], 'fire');
  assert.equal(pickedRepos[1], 'fire');
  assert.equal(pickedRepos[2], 'motor-pool');
  assert.equal(pickedRepos[3], 'ats-fill');
});