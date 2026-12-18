import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderLease, withLeases, leasedRepos, isSwarmBranch } from './lease.mjs';
import { discoverQueueCandidates } from './queue-discovery.mjs';
import { runSplitter } from './splitter.mjs';
import { planUnjam } from './bugbot-lib.mjs';

const NOW = Date.parse('2026-12-18T10:00:00Z');
const H = 3600_000;
const lease = (holder, expiresAt) => renderLease({ holder, machine: 'm1', acquiredAt: '2026-12-18T04:00:00Z', expiresAt });
/** GitHub stand-in whose lease search returns `fire` under a swarm lease. */
const leasedFire = () => (args) => (args[0] === 'search' ? { code: 0, out: JSON.stringify([{ repository: { name: 'fire' }, number: 1, body: lease('swarm', new Date(NOW + H).toISOString()) }]) } : { code: 1, out: '' });

test('dispatch candidate filter drops leased repos', () => {
    const row = (name, n) => ({ repository: { name, owner: { login: 'nitsuah' } }, number: n, title: 't', createdAt: 'x', labels: ['imp:ready'] });
    const rows = [row('fire', 1), row('vhs', 2)];
    const f = { gh: leasedFire() };
    const leased = [...leasedRepos({ gh: f.gh, owners: ['nitsuah'], now: NOW })];
    assert.deepEqual(discoverQueueCandidates(rows, leased).map((c) => c.number), [2]);
});

test('the splitter skips a leased repo through the excluded set withLeases builds', () => {
    const f = { gh: leasedFire() };
    const cfg = withLeases({}, f.gh, { owners: ['nitsuah'], now: NOW });
    const asked = [];
    const gh = (args) => { asked.push(args); return args[0] === 'search' ? { code: 0, out: JSON.stringify([{ repository: { name: 'fire' }, number: 5, title: 'x', labels: [{ name: 'imp:split' }], author: { login: 'nitsuah' }, body: '## Slices\n- [ ] a' }]) } : { code: 1, out: '' }; };
    const r = runSplitter({ gh, owners: ['nitsuah'], excluded: new Set(cfg.excludeRepos), dry: true });
    assert.equal(asked.filter((a) => a[0] === 'issue').length, 0);
    assert.equal(r.filed + r.finished + r.stopped + r.waiting + r.ignored, 0);
});

test('bugbot: a swarm/* branch is never unjam-merged or acked, and swarm branches are recognised', () => {
    const SHA = 'a'.repeat(40);
    const ready = { headSha: SHA, crStatus: { state: 'rate-limited', stalled: true }, bugbot: { sha: SHA, verdict: 'approve', scope: 'full' }, openThreads: 0, checksGreen: true, otherChecksGreen: true, risk: 'medium', labels: [], ackedHeads: [], ownerAcked: false, trustedAuthor: true, crossRepository: false, historyComplete: true };
    assert.equal(planUnjam(ready).action, 'merge');
    const swarm = planUnjam({ ...ready, headRef: 'swarm/882' });
    assert.deepEqual([swarm.action, swarm.reason], ['none', 'swarm branch: its lead merges it']);
    assert.equal(planUnjam({ ...ready, headRef: 'imp/12-abc' }).action, 'merge');
    assert.deepEqual(['swarm/9', 'swarm/852-felguard', 'imp/swarm/1', 'swarmy', undefined].map(isSwarmBranch), [true, true, false, false, false]);
});
