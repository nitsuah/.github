import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prioritizeCandidates } from './bugbot-lib.mjs';

const TIERS = { fire: 1, 'nitsuah-io': 2, stash: 3, games: 4, '.github': 1 };
const pr = (number, slug, extra = {}) => ({ number, slug, labels: [], checksGreen: true, headAt: new Date(Date.now() - number * 60_000).toISOString(), ...extra });
const order = (prs, opts) => prioritizeCandidates(prs, { answeredFirst: false, ...opts }).map((p) => p.number);

test('prioritizeCandidates: T1 and T2 repos come before T3 and T4 when tiers are given', () => {
    const prs = [pr(1, 'nitsuah/games'), pr(2, 'nitsuah/fire'), pr(3, 'Nitsuah-Labs/nitsuah-io'), pr(4, 'nitsuah/stash'), pr(5, 'nitsuah/.github')];
    const got = order(prs, { tiers: TIERS });
    assert.deepEqual(got.slice(0, 2).sort(), [2, 5]); // the two T1 repos, oldest head first within the tier
    assert.equal(got[2], 3);
    assert.equal(got[3], 4);
    assert.equal(got[4], 1);
});

test('prioritizeCandidates: a stalled or imp PR still beats tier, and an unknown repo counts as T3', () => {
    const prs = [pr(1, 'nitsuah/fire'), pr(2, 'nitsuah/games', { stalled: true }), pr(3, 'nitsuah/games', { labels: [{ name: 'imp' }] }), pr(4, 'nitsuah/unlisted'), pr(5, 'nitsuah/stash')];
    assert.deepEqual(order(prs, { tiers: TIERS }), [2, 3, 1, 5, 4]);
});

test('prioritizeCandidates: with no tiers the order is the old one (green checks, then oldest head)', () => {
    const prs = [pr(1, 'a/b', { checksGreen: false }), pr(2, 'a/b'), pr(3, 'a/c')];
    assert.deepEqual(order(prs), [3, 2, 1]);
});
