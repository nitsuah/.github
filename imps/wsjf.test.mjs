// node --test imps/wsjf.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SIZE, URGENCY, applyBudget, isBudgeted, jobSize, loadRepoTiers, parseRepoTiers, rankByWsjf, repoTier, tierSlug, tierValue, workUrgency, wsjfOn, wsjfParts, wsjfScore } from './wsjf.mjs';
import { pickIssues } from './queue.mjs';
import { feedOrder } from './feed-tiers.mjs';

const T = loadRepoTiers();
const issue = (repo, title = 'chore: x', labels = [], extra = {}) => ({ repo, title, labels, number: 1, createdAt: '2026-12-01', ...extra });

test('repo-tiers.json holds Austin\'s approved tiers and values', () => {
    const want = {
        0: { value: 3, repos: ['nitsuah/.github', 'nitsuah/security-program'] },
        1: { value: 5, repos: ['Nitsuah-Labs/nitsuah-io', 'nitsuah/ats-fill', 'nitsuah/fire', 'nitsuah/vigil', 'nitsuah/motor-pool'] },
        2: { value: 3, repos: ['nitsuah/vhs', 'nitsuah/stash', 'nitsuah/skyview', 'nitsuah/farm-3j', 'nitsuah/bb-mcp', 'nitsuah/merman'] },
        3: { value: 1, repos: ['nitsuah/kryptos', 'nitsuah/avatar', 'nitsuah/darkmoon', 'nitsuah/games', 'nitsuah/gcp', 'nitsuah/osrs', 'Nitsuah-Labs/deployer'] },
    };
    for (const [tier, { value, repos }] of Object.entries(want)) {
        for (const r of repos) { assert.equal(repoTier(r, T), Number(tier), r); assert.equal(tierValue(r, T), value, r); }
    }
    assert.equal(T.defaultTier, 2);
    const raw = JSON.parse(readFileSync(new URL('./repo-tiers.json', import.meta.url), 'utf8'));
    const all = Object.values(raw.tiers).flatMap((t) => t.repos.map((r) => r.toLowerCase()));
    assert.equal(new Set(all).size, all.length, 'no repo is in two tiers');
});

test('queue refs resolve: bare names are the default owner, other owners keep their slug, case does not matter', () => {
    assert.equal(tierSlug('vigil'), 'nitsuah/vigil');
    assert.equal(tierSlug('.github'), 'nitsuah/.github');
    assert.equal(repoTier('vigil', T), 1);
    assert.equal(repoTier('.github', T), 0);
    assert.equal(repoTier('Nitsuah-Labs/nitsuah-io', T), 1);
    assert.equal(repoTier('nitsuah-labs/Deployer', T), 3);
    assert.equal(repoTier('deployer', T), 2, 'a bare name is nitsuah/deployer, which is not listed');
});

test('an unlisted repo gets the default tier (2); a broken or missing file falls back to the built-in tiers', () => {
    assert.equal(repoTier('someone/new-thing', T), 2);
    assert.equal(tierValue('someone/new-thing', T), 3);
    for (const bad of ['{ nope', '', 'null']) {
        const c = parseRepoTiers(bad);
        assert.equal(repoTier('fire', c), 2);
        assert.equal(tierValue('fire', c), 3);
    }
    assert.equal(loadRepoTiers('/no/such/file.json').defaultTier, 2);
    const c = parseRepoTiers(JSON.stringify({ defaultTier: 3, tiers: { 1: { value: 9, repos: ['nitsuah/a'] } } }));
    assert.deepEqual([repoTier('a', c), tierValue('a', c), repoTier('zzz', c), tierValue('zzz', c)], [1, 9, 3, 1]);
});

test('work urgency: security 8, user-facing bug or red main 5, feature or blocker 3, everything else 1', () => {
    const u = (title, labels) => workUrgency({ title, labels });
    assert.equal(u('chore: bump', ['security']), URGENCY.security);
    assert.equal(u('fix(deps): GHSA-xxxx in lodash'), 8);
    assert.equal(u('Production deploy broken on Cloudflare'), 8);
    assert.equal(u('vulnerability in the upload route'), 8);
    assert.equal(u('docs: security policy wording'), 1, 'a docs or test title that mentions security is not an alert');
    assert.equal(u('fix: crash on save'), 5);
    assert.equal(u('Add dark mode', [{ name: 'bug' }]), 5);
    assert.equal(u('main is red after the merge'), 5);
    assert.equal(u('ci failing on main'), 5);
    assert.equal(u('feat(ui): add filters'), 3);
    assert.equal(u('Add export', ['enhancement']), 3);
    assert.equal(u('Kit gap', ['blocking']), 3);
    for (const t of ['refactor: split lib', 'test(feed): cover x', 'docs: update readme', 'chore: bump', 'something']) assert.equal(u(t, []), 1, t);
});

test('job size: 1 for small, 2 when unknown, 5 for epics, splits and big briefs', () => {
    const s = (title, labels, extra) => jobSize({ title, labels, ...extra });
    assert.equal(s('fix: typo in README'), SIZE.small);
    assert.equal(s('x', ['size:s']), 1);
    assert.equal(s('x', [], { maxLines: 120 }), 1);
    assert.equal(s('x', [], { lines: 150 }), 1);
    assert.equal(s('x', [], { maxLines: 151 }), 2);
    assert.equal(s('anything'), 2);
    assert.equal(s('x', [], { maxLines: 0 }), 2);
    assert.equal(s('x', ['epic']), 5);
    assert.equal(s('x', ['imp:split']), 5);
    assert.equal(s('refactor: split files over 800 lines'), 5);
    assert.equal(s('x', [], { maxLines: 400 }), 5);
    assert.equal(s('typo epic', ['epic']), 5, 'large wins over small');
});

test('WSJF = (tier value + urgency) / size, worked examples', () => {
    assert.deepEqual(wsjfParts(issue('vigil', 'fix: crash', [], { maxLines: 100 }), T), { tier: 1, value: 5, urgency: 5, size: 1, score: 10 });
    assert.equal(wsjfScore(issue('kryptos', 'chore: x'), T), (1 + 1) / 2);
    assert.equal(wsjfScore(issue('stash', 'feat: y'), T), (3 + 3) / 2);
    assert.equal(wsjfScore(issue('fire', 'refactor: split', ['epic']), T), (5 + 1) / 5);
    assert.equal(wsjfScore(issue('security-program', 'x', ['security'], { maxLines: 50 }), T), 11);
});

test('Tier 1 beats Tier 2 beats Tier 3 for the same work, and a security fix in a low tier beats a chore in a high one', () => {
    const order = rankByWsjf([issue('kryptos'), issue('stash'), issue('fire')], (x) => x, T).map((i) => i.repo);
    assert.deepEqual(order, ['fire', 'stash', 'kryptos']);
    const sec = issue('kryptos', 'fix(deps): CVE-2026-0001', ['security']);
    assert.ok(wsjfScore(sec, T) > wsjfScore(issue('fire', 'chore: tidy'), T));
});

test('a tier without a value uses the built-in value for that value; queue kind reads gh label objects', () => {
    const c = parseRepoTiers(JSON.stringify({ tiers: { 1: { repos: ['nitsuah/a'] } } }));
    assert.equal(tierValue('a', c), 5);
    const cands = [issue('fire', 'x', [], { number: 1 }), issue('fire', 'x', [{ name: 'bot:review' }], { number: 2, createdAt: '2026-12-09' })];
    assert.deepEqual(pickIssues({ candidates: cands, repos: { fire: {} }, max: 8, wip: 12, perRepo: 2, tiers: T }).map((i) => i.number), [2, 1]);
});

test('rankByWsjf is stable and does not mutate its input', () => {
    const a = [issue('fire', 'a'), issue('fire', 'b'), issue('fire', 'c')];
    assert.deepEqual(rankByWsjf(a, (x) => x, T).map((i) => i.title), ['a', 'b', 'c']);
    const hits = [{ n: 1, r: 'kryptos' }, { n: 2, r: 'fire' }];
    assert.deepEqual(rankByWsjf(hits, (h) => ({ repo: `nitsuah/${h.r}`, title: 'x', labels: [] }), T).map((h) => h.n), [2, 1]);
    assert.deepEqual(hits.map((h) => h.n), [1, 2]);
});

test('the .github dispatch cap: one slot while Tier 1-2 work is ready, none held back otherwise or for security', () => {
    assert.equal(isBudgeted('.github', T), true);
    assert.equal(isBudgeted('fire', T), false);
    const kit = (n, extra = {}) => issue('.github', `feat: k${n}`, [], { number: n, ...extra });
    const picks = [kit(1), kit(2), kit(3), issue('fire')];
    const names = (xs) => xs.map((p) => p.repo + '#' + p.number);
    assert.deepEqual(names(applyBudget(picks, { repos: {}, max: 8, cfg: T })), ['.github#1', 'fire#1'], 'max 8 gives floor(0.2 * 8) = 1 slot');
    assert.equal(applyBudget(picks, { repos: {}, max: 20, cfg: T }).filter((p) => p.repo === '.github').length, 4 - 1, 'max 20 gives 4 slots, 3 asked');
    assert.equal(applyBudget(picks, { repos: { '.github': { impPRs: 1 } }, max: 8, cfg: T }).filter((p) => p.repo === '.github').length, 0, 'an imp PR already open uses the slot');
    assert.equal(applyBudget(picks, { repos: {}, max: 2, cfg: T }).filter((p) => p.repo === '.github').length, 1, 'never fewer than minSlots');
    assert.equal(applyBudget(picks.slice(0, 3), { repos: {}, max: 8, cfg: T }).length, 3, 'no product work waiting: nothing is capped');
    assert.equal(applyBudget([issue('kryptos'), ...picks.slice(0, 3)], { repos: {}, max: 8, cfg: T }).length, 4, 'Tier 3 work is not product work');
    const sec = [kit(1, { labels: ['security'] }), kit(2, { labels: ['security'] }), issue('fire')];
    assert.equal(applyBudget(sec, { repos: { '.github': { impPRs: 3 } }, max: 8, cfg: T }).length, 3, 'security is never capped');
});

test('workUrgency: a production-deploy feature is not a broken deploy; a failing one is urgency 8', () => {
    assert.equal(workUrgency({ title: 'feat: add production deployment notifications' }), 3);
    assert.equal(workUrgency({ title: 'feat: production deploy dashboard' }), 3);
    for (const t of ['Production deploy broken on Cloudflare', 'production deployment failing', 'prod is down', 'deploy failed on main', 'production outage']) assert.equal(workUrgency({ title: t }), 8, t);
});

test('the .github cap holds for the whole cycle: refill batches, product work in the pool or in flight, cycle-sized slots', () => {
    const kit = (n) => issue('.github', 'feat: k' + n, [], { number: n });
    const only = (xs) => xs.filter((p) => p.repo === '.github').length;
    // refill batch: product work was accepted earlier (its repo now shows an imp PR), only kit issues are left
    const taken = { fire: { impPRs: 1 }, '.github': { impPRs: 1 } };
    assert.equal(only(applyBudget([kit(1), kit(2)], { repos: taken, max: 8, cfg: T })), 0, 'a kit pick already accepted fills the slot');
    assert.equal(only(applyBudget([kit(1), kit(2)], { repos: { fire: { impPRs: 1 } }, max: 8, cfg: T })), 1, 'one slot left for the kit');
    // product work still waiting in the pool counts even when this batch holds only kit picks
    assert.equal(only(applyBudget([kit(1), kit(2)], { repos: {}, max: 8, cfg: T, pool: [issue('fire')] })), 1);
    assert.equal(only(applyBudget([kit(1), kit(2)], { repos: {}, max: 8, cfg: T })), 2, 'no product work anywhere: no cap');
    // slots come from the cycle's --max (20 -> 4), not from a refill batch's remainder (12 -> 2)
    const four = [kit(1), kit(2), kit(3), kit(4), issue('fire')];
    assert.equal(only(applyBudget(four, { repos: { '.github': { impPRs: 3 } }, max: 20, cfg: T })), 1);
    const refill = pickIssues({ candidates: [kit(1), issue('fire')], repos: { '.github': { impPRs: 3 }, fire: { impPRs: 0 } }, max: 12, cycleMax: 20, wip: 40, perRepo: 6, tiers: T });
    assert.equal(only(refill), 1, 'cycleMax sizes the cap, max only bounds the batch');
    const cooled = pickIssues({ candidates: [kit(1), kit(2), issue('fire')], repos: { '.github': { impPRs: 0 } }, max: 8, wip: 40, perRepo: 6, tiers: T, cooldown: { fire: 'x' } });
    assert.equal(only(cooled), 2, 'product work that is cooling down does not hold the kit back');
    assert.equal(only(pickIssues({ candidates: [kit(1), issue('fire')], repos: { '.github': { impPRs: 3 }, fire: { impPRs: 0 } }, max: 12, wip: 40, perRepo: 6, tiers: T })), 0, 'sized from the batch alone (2 slots) it would shut the kit out');
});

test('a broken tiers file still keeps the kit repos Tier 0 and budgeted; an urgent kit pick still uses its slot', () => {
    for (const bad of ['{ nope', 'null', '{}']) {
        const c = parseRepoTiers(bad);
        assert.equal(repoTier('.github', c), 0, bad);
        assert.equal(repoTier('security-program', c), 0, bad);
        assert.equal(isBudgeted('.github', c), true, bad);
        assert.deepEqual(feedOrder(['.github', 'security-program', 'fire'], c).order, ['fire'], 'never fed: ' + bad);
    }
    assert.equal(repoTier('.github', loadRepoTiers('/no/such/file.json')), 0);
    const kit = (n, labels = []) => issue('.github', 'fix: k' + n, labels, { number: n });
    const got = applyBudget([kit(1, ['security']), kit(2), issue('fire')], { repos: {}, max: 8, cfg: T }).map((p) => p.number);
    assert.deepEqual(got, [1, 1], 'the security pick fills the one slot, the ordinary kit pick is held back (fire is number 1)');
});

test('pickIssues: higher WSJF first, quiet repos before busy ones, .github capped, IMPS_WSJF=0 restores the old order', () => {
    const cands = [
        issue('kryptos', 'chore: a', [], { number: 1, createdAt: '2026-12-01' }),
        issue('stash', 'feat: b', [], { number: 2, createdAt: '2026-12-02' }),
        issue('vigil', 'fix: c', ['bug'], { number: 3, createdAt: '2026-12-03' }),
        issue('.github', 'feat: d', [], { number: 4, createdAt: '2026-11-01' }),
    ];
    const quiet = { impPRs: 0, humanPRs: 0, lastCommitHours: 99 };
    const repos = { kryptos: quiet, stash: quiet, vigil: quiet, '.github': quiet };
    const nums = (o) => pickIssues({ candidates: cands, repos, max: 8, wip: 12, perRepo: 1, tiers: T, ...o }).map((i) => i.number);
    assert.deepEqual(nums({ wsjf: true }), [3, 4, 2, 1], 'bug in Tier 1, the tied feats oldest first, then Tier 3');
    assert.deepEqual(nums({ wsjf: false }), [3, 4, 1, 2], 'old order: bugs first, then oldest, tiers ignored');
    const busy = { ...repos, vigil: { impPRs: 0, humanPRs: 1, lastCommitHours: 99 } };
    assert.deepEqual(pickIssues({ candidates: cands, repos: busy, max: 8, wip: 12, tiers: T }).map((i) => i.number).at(-1), 3, 'a repo with a human PR still goes last');
    const many = [...cands, issue('.github', 'feat: e', [], { number: 5 })];
    const two = pickIssues({ candidates: many, repos, max: 8, wip: 12, perRepo: 2, tiers: T }).filter((i) => i.repo === '.github');
    assert.equal(two.length, 1, '.github keeps one slot while product work is ready');
    assert.equal(wsjfOn({ IMPS_WSJF: '0' }), false);
    assert.equal(wsjfOn({}), true);
});

test('pickIssues orders one repo\'s issues by WSJF, then bot:review, bug, oldest', () => {
    const cands = [
        issue('fire', 'chore: old', [], { number: 1, createdAt: '2026-11-01' }),
        issue('fire', 'fix: crash', [], { number: 2, createdAt: '2026-12-01' }),
        issue('fire', 'feat: new', [], { number: 3, createdAt: '2026-11-15' }),
    ];
    const got = pickIssues({ candidates: cands, repos: { fire: { impPRs: 0 } }, max: 8, wip: 12, perRepo: 3, tiers: T }).map((i) => i.number);
    assert.deepEqual(got, [2, 3, 1]);
});
