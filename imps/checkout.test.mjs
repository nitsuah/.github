// node --test imps/*.test.mjs   (no deps)
// Tests for checkout.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { resolveQueueOwners, normalizeRepoExclusions, resolveImpsCodeRoot, targetCheckout, uniqueImpBranchName, cloneMissingCheckout } from './lib.mjs';

test('resolveQueueOwners defaults to nitsuah and honors an explicit --owner', () => {
    assert.deepEqual(resolveQueueOwners({}, null), ['nitsuah']);
    assert.deepEqual(resolveQueueOwners({ owners: ['nitsuah', 'Nitsuah-Labs'] }, null), ['nitsuah', 'Nitsuah-Labs']);
    assert.deepEqual(resolveQueueOwners({ owners: ['Nitsuah-Labs'] }, 'nitsuah'), ['nitsuah']);
});

test('resolveQueueOwners removes duplicate owners case-insensitively', () => {
    assert.deepEqual(resolveQueueOwners({ owners: ['nitsuah', 'Nitsuah', 'Nitsuah-Labs', 'nitsuah-labs'] }), ['nitsuah', 'Nitsuah-Labs']);
});

test('normalizeRepoExclusions is case-insensitive and cannot remove deployer exclusion', () => {
    assert.deepEqual(normalizeRepoExclusions(['Nitsuah-Labs/Other', 'nitsuah-labs/other', 'invalid']), ['nitsuah-labs/deployer', 'nitsuah-labs/other']);
    assert.deepEqual(normalizeRepoExclusions([]), ['nitsuah-labs/deployer']);
});

test('resolveImpsCodeRoot honors IMPS_CODE and otherwise uses the home code directory', () => {
    assert.equal(resolveImpsCodeRoot({ env: { IMPS_CODE: '/custom/repos' }, home: '/home/test' }), '/custom/repos');
    assert.equal(resolveImpsCodeRoot({ env: { IMPS_CODE: '' }, home: '/home/test' }), join('/home/test', 'code'));
    assert.equal(resolveImpsCodeRoot({ env: {}, home: '/home/test' }), join('/home/test', 'code'));
});

test('targetCheckout accepts a .git directory or worktree file marker and skips missing checkouts', () => {
    const marker = join('/repos', 'fire', '.git');
    const checked = targetCheckout('fire', { codeRoot: '/repos', exists: (path) => path === marker });
    assert.equal(checked.checkedOut, true);
    assert.equal(checked.path, join('/repos', 'fire'));
    assert.equal(checked.gitMarker, marker);

    const worktree = targetCheckout('fire-worktree', { codeRoot: '/repos', exists: (path) => path === join('/repos', 'fire-worktree', '.git') });
    assert.equal(worktree.checkedOut, true, 'the injected existence check accepts a worktree .git file');

    const missing = targetCheckout('security-program', { codeRoot: '/repos', exists: () => false });
    assert.equal(missing.checkedOut, false);
    assert.equal(missing.path, join('/repos', 'security-program'));
});

test('targetCheckout rejects path traversal and non-slug repository names', () => {
    for (const repo of ['../outside', 'a/b/c', 'a/..', '.', '..', '']) {
        assert.throws(() => targetCheckout(repo, { codeRoot: '/repos', exists: () => true }), /Invalid repository name/);
    }
});

test('uniqueImpBranchName never reuses an existing local branch', () => {
    const base = 'imp/150-2611020023';
    assert.equal(uniqueImpBranchName(150, '2611020023', () => false), base);

    const used = new Set([base]);
    assert.equal(uniqueImpBranchName(150, '2611020023', (name) => used.has(name)), `${base}-2`);
    used.add(`${base}-2`);
    assert.equal(uniqueImpBranchName(150, '2611020023', (name) => used.has(name)), `${base}-3`);
    assert.deepEqual([...used], [base, `${base}-2`], 'existing refs are checked but never deleted or modified');

    assert.throws(() => uniqueImpBranchName('not-an-issue', '2611020023', () => false), /Invalid issue or run suffix/);
});

test('cloneMissingCheckout clones a missing repo once and never throws (#822)', () => {
    const calls = [];
    const ok = (code) => (slug, path) => { calls.push([slug, path]); return { code }; };
    assert.equal(cloneMissingCheckout('fire', { path: '/c/fire', checkedOut: true }, { clone: ok(0) }), true);
    assert.equal(calls.length, 0);
    const target = { path: '/c/Nitsuah-Labs__nitsuah-io', checkedOut: false };
    assert.equal(cloneMissingCheckout('Nitsuah-Labs/nitsuah-io', target, { clone: ok(0) }), true);
    assert.deepEqual(calls, [['Nitsuah-Labs/nitsuah-io', target.path]]);
    assert.equal(cloneMissingCheckout('Nitsuah-Labs/nitsuah-io', target, { clone: ok(1) }), false);
    assert.equal(cloneMissingCheckout('Nitsuah-Labs/nitsuah-io', target, { clone: () => { throw new Error('boom'); } }), false);
});
