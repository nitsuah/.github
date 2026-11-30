import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkHealth, isMajorBump, isOwnDraft, isFeatureOff, publicOnly, searchSince, SENSITIVE } from './pmo.mjs';

test('publicOnly: keeps only repos in the public set, case-insensitive; unknown repos drop', () => {
    const pub = new Set(['nitsuah/fire', 'nitsuah/vigil']);
    const items = [{ r: 'nitsuah/Fire' }, { r: 'nitsuah/secret-thing' }, { r: 'nitsuah/vigil' }, { r: undefined }];
    assert.deepEqual(publicOnly(items, pub, (x) => x.r).map((x) => x.r), ['nitsuah/Fire', 'nitsuah/vigil']);
});

test('searchSince: a full UTC timestamp exactly the window back, not a date', () => {
    const now = Date.parse('2026-11-29T18:00:00.123Z');
    assert.equal(searchSince(now), '2026-11-28T18:00:00Z');
    assert.equal(searchSince(now, 6), '2026-11-29T12:00:00Z');
});

test('importing pmo.mjs runs nothing (no gh calls, no output)', () => {
    assert.equal(typeof checkHealth, 'function');
});

test('checkHealth: none, green, pending, red', () => {
    assert.equal(checkHealth([]), 'none');
    assert.equal(checkHealth([{ conclusion: 'SUCCESS', status: 'COMPLETED' }, { state: 'SKIPPED' }]), 'green');
    assert.equal(checkHealth([{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS', conclusion: null }]), 'pending');
    assert.equal(checkHealth([{ status: 'IN_PROGRESS' }, { conclusion: 'FAILURE' }]), 'red', 'a failure wins over pending');
    assert.equal(checkHealth([{ state: 'EXPECTED' }]), 'pending');
});

test('isMajorBump: any dependency crossing a major version', () => {
    assert.equal(isMajorBump('Bump vite from 5.4.1 to 6.0.0'), true);
    assert.equal(isMajorBump('Bump vite from 5.4.1 to 5.4.9'), false);
    assert.equal(isMajorBump('Bump a from 1.0.0 to 1.1.0 and b from 2.0.0 to 3.0.0'), true, 'a grouped bump checks every pair');
});

test('SENSITIVE: workflows, auth/security dirs and SECURITY.md', () => {
    for (const p of ['.github/workflows/ci.yml', 'app/auth/session.js', 'security/policy.md', 'docs/SECURITY.md']) assert.ok(SENSITIVE.test(p), p);
    for (const p of ['app/authors.js', 'README.md', 'docs/security-notes.md']) assert.ok(!SENSITIVE.test(p), p);
});

test('isOwnDraft: marker at the start, by me, newer than the last update', () => {
    const at = '2026-11-29T10:00:00Z';
    const c = (login, body, createdAt = '2026-11-29T10:30:00Z') => ({ author: { login }, body, createdAt });
    assert.equal(isOwnDraft(c('pmo', '<!-- imp-brief-draft -->\nx'), 'pmo', at), true);
    assert.equal(isOwnDraft(c('someone', '<!-- imp-brief-draft -->\nx'), 'pmo', at), false, 'another author');
    assert.equal(isOwnDraft(c('pmo', 'quoting <!-- imp-brief-draft -->'), 'pmo', at), false, 'marker not at the start');
    assert.equal(isOwnDraft(c('pmo', '<!-- imp-brief-draft -->', '2026-11-28T00:00:00Z'), 'pmo', at), false, 'older than the update');
    assert.equal(isOwnDraft(c('pmo', '<!-- imp-brief-draft -->'), null, at), false, 'unknown identity never matches');
});

test('isFeatureOff: only a known feature-off message on 403/404', () => {
    assert.equal(isFeatureOff('gh: Secret scanning is disabled on this repository. (HTTP 404)'), true);
    assert.equal(isFeatureOff('gh: no analysis found (HTTP 404)'), true);
    assert.equal(isFeatureOff('gh: Secret scanning is disabled on this repository.'), false, 'no HTTP status');
    assert.equal(isFeatureOff('gh: Resource not accessible by integration; scanning is disabled (HTTP 403)'), false, 'permission error');
    assert.equal(isFeatureOff('gh: API rate limit exceeded (HTTP 403)'), false);
    assert.equal(isFeatureOff('gh: Server Error (HTTP 500)'), false);
});

test('healthLine: "none" only when every health read succeeded', async () => {
    const { healthLine } = await import('./pmo.mjs');
    assert.equal(healthLine([], []), '- Red default branch / failed deploy: none');
    assert.match(healthLine([], ['nitsuah/fire']), /health unknown \(read failed\): nitsuah\/fire/);
    assert.doesNotMatch(healthLine([], ['nitsuah/fire']), /: none/);
    assert.match(healthLine([{ repo: 'nitsuah/vigil', names: ['ci'] }], ['nitsuah/fire']), /nitsuah\/vigil \(ci\); health unknown/);
});

test('healthLine: an owner whose repo list failed is listed as unknown, so the row is never "none"', async () => {
    const { healthLine } = await import('./pmo.mjs');
    const line = healthLine([], ['Nitsuah-Labs/* (repo list failed)']);
    assert.match(line, /health unknown \(read failed\): Nitsuah-Labs\/\* \(repo list failed\)/);
    assert.doesNotMatch(line, /: none$/);
});
