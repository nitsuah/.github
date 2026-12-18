import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LEASE_LABEL, parseTtl, renderLease, parseLease, leaseExpired, acquireLease, renewLease, releaseLease, listLeases, leasedRepos, withLeases, leasesOn, isSwarmBranch, main } from './lease.mjs';
import { discoverQueueCandidates } from './queue-discovery.mjs';
import { runSplitter } from './splitter.mjs';
import { planUnjam } from './bugbot-lib.mjs';

const NOW = Date.parse('2026-12-18T10:00:00Z');
const H = 3600_000;

/** A stateful stand-in for GitHub: issues per repo, search by label, create/edit/close/comment. */
function fakeGh(seed = {}) {
    const issues = []; // { repo, number, body, state, comments: [] }
    let next = 100;
    for (const [repo, body] of Object.entries(seed)) issues.push({ repo, number: next++, body, state: 'open', comments: [] });
    const calls = [];
    const gh = (args) => {
        calls.push(args);
        const val = (flag) => args[args.indexOf(flag) + 1];
        const [a, b] = args;
        if (a === 'label') return { code: 0, out: '' };
        if (a === 'issue' && b === 'list') return { code: 0, out: JSON.stringify(issues.filter((i) => i.repo === val('-R') && i.state === 'open').map((i) => ({ number: i.number, body: i.body }))) };
        if (a === 'issue' && b === 'create') { const i = { repo: val('-R'), number: next++, body: val('--body'), state: 'open', comments: [] }; issues.push(i); return { code: 0, out: `https://github.com/${i.repo}/issues/${i.number}` }; }
        const target = () => issues.find((i) => i.repo === val('-R') && i.number === Number(args[2]));
        if (a === 'issue' && b === 'edit') { target().body = val('--body'); return { code: 0, out: '' }; }
        if (a === 'issue' && b === 'comment') { target().comments.push(val('--body')); return { code: 0, out: '' }; }
        if (a === 'issue' && b === 'close') { target().state = 'closed'; return { code: 0, out: '' }; }
        if (a === 'search') return { code: 0, out: JSON.stringify(issues.filter((i) => i.state === 'open' && i.repo.startsWith(`${val('--owner')}/`)).map((i) => ({ repository: { name: i.repo.split('/')[1] }, number: i.number, body: i.body }))) };
        return { code: 1, out: 'unexpected ' + args.join(' ') };
    };
    return { gh, issues, calls };
}
const lease = (holder, expiresAt, extra = {}) => renderLease({ holder, machine: 'm1', acquiredAt: '2026-12-18T04:00:00Z', expiresAt, ...extra });

test('ttl parsing: units, bare minutes, clamping and junk', () => {
    assert.equal(parseTtl('6h'), 6 * H);
    assert.equal(parseTtl('90m'), 90 * 60_000);
    assert.equal(parseTtl('30'), 30 * 60_000);
    assert.equal(parseTtl('2d'), 48 * H);
    assert.equal(parseTtl('30d'), 7 * 24 * H);
    assert.equal(parseTtl('0m'), 60_000);
    assert.equal(parseTtl('soon'), 6 * H);
});

test('lease body round-trips; a body with no holder or expiry is no lease', () => {
    const body = lease('swarm', '2026-12-18T16:00:00Z');
    assert.deepEqual(parseLease(body), { holder: 'swarm', machine: 'm1', acquiredAt: '2026-12-18T04:00:00Z', expiresAt: '2026-12-18T16:00:00Z' });
    assert.deepEqual(parseLease(body.replace(/\n/g, '\r\n')).holder, 'swarm');
    assert.equal(parseLease('no front matter'), null);
    assert.equal(parseLease('---\nholder: x\nexpiresAt: later\n---'), null);
    assert.equal(leaseExpired(parseLease(body), NOW), false);
    assert.equal(leaseExpired(parseLease(body), Date.parse('2026-12-18T16:00:00Z')), true);
});

test('acquire creates the issue (label, title, front matter), then another holder is refused', () => {
    const f = fakeGh();
    const r = acquireLease({ gh: f.gh, repo: 'nitsuah/fire', holder: 'swarm', machine: 'box', ttlMs: 6 * H, now: NOW });
    assert.equal(r.ok, true);
    assert.equal(r.lease.expiresAt, new Date(NOW + 6 * H).toISOString());
    const create = f.calls.find((c) => c[0] === 'issue' && c[1] === 'create');
    assert.deepEqual([create[create.indexOf('--title') + 1], create[create.indexOf('--label') + 1]], ['imps lease', LEASE_LABEL]);
    const second = acquireLease({ gh: f.gh, repo: 'nitsuah/fire', holder: 'imps', now: NOW + H });
    assert.deepEqual([second.ok, second.reason, second.lease.holder], [false, 'held', 'swarm']);
    assert.equal(f.issues.length, 1);
});

test('the holder acquiring again renews and keeps acquiredAt', () => {
    const f = fakeGh({ 'nitsuah/fire': lease('swarm', new Date(NOW + H).toISOString()) });
    const r = acquireLease({ gh: f.gh, repo: 'nitsuah/fire', holder: 'swarm', ttlMs: 6 * H, now: NOW });
    assert.deepEqual([r.ok, r.takeover, r.lease.acquiredAt], [true, false, '2026-12-18T04:00:00Z']);
    assert.equal(r.lease.expiresAt, new Date(NOW + 6 * H).toISOString());
});

test('an expired lease is taken over, with a comment saying so; an unreadable one too', () => {
    const f = fakeGh({ 'nitsuah/fire': lease('swarm', new Date(NOW - H).toISOString()), 'nitsuah/vhs': 'garbage' });
    const r = acquireLease({ gh: f.gh, repo: 'nitsuah/fire', holder: 'imps', machine: 'm2', now: NOW });
    assert.deepEqual([r.ok, r.takeover, r.lease.holder], [true, true, 'imps']);
    assert.match(f.issues[0].comments[0], /taken over by imps .*lease by swarm expired/);
    const g = acquireLease({ gh: f.gh, repo: 'nitsuah/vhs', holder: 'swarm', now: NOW });
    assert.deepEqual([g.ok, g.takeover], [true, true]);
    assert.match(f.issues[1].comments[0], /unreadable/);
});

test('renew pushes the expiry out for the holder only', () => {
    const f = fakeGh({ 'nitsuah/fire': lease('swarm', new Date(NOW + H).toISOString()) });
    assert.equal(renewLease({ gh: f.gh, repo: 'nitsuah/fire', holder: 'imps', now: NOW }).reason, 'held');
    assert.equal(renewLease({ gh: f.gh, repo: 'nitsuah/vhs', holder: 'swarm', now: NOW }).reason, 'no lease');
    const r = renewLease({ gh: f.gh, repo: 'nitsuah/fire', holder: 'swarm', ttlMs: 2 * H, now: NOW });
    assert.deepEqual([r.ok, r.lease.expiresAt], [true, new Date(NOW + 2 * H).toISOString()]);
});

test('release closes the holder lease only (force closes any); releasing nothing is fine', () => {
    const f = fakeGh({ 'nitsuah/fire': lease('swarm', new Date(NOW + H).toISOString()) });
    assert.deepEqual(releaseLease({ gh: f.gh, repo: 'nitsuah/fire', holder: 'imps' }), { ok: true, closed: [] });
    assert.equal(f.issues[0].state, 'open');
    assert.deepEqual(releaseLease({ gh: f.gh, repo: 'nitsuah/fire', holder: 'swarm' }), { ok: true, closed: [100] });
    assert.equal(f.issues[0].state, 'closed');
    assert.deepEqual(releaseLease({ gh: f.gh, repo: 'nitsuah/fire', holder: 'swarm' }), { ok: true, closed: [] });
    const g = fakeGh({ 'nitsuah/vhs': lease('imps', new Date(NOW + H).toISOString()) });
    assert.deepEqual(releaseLease({ gh: g.gh, repo: 'nitsuah/vhs', holder: 'swarm', force: true }).closed, [100]);
});

test('after an acquire then release, the repo can be leased again by someone else', () => {
    const f = fakeGh();
    acquireLease({ gh: f.gh, repo: 'nitsuah/fire', holder: 'swarm', now: NOW });
    releaseLease({ gh: f.gh, repo: 'nitsuah/fire', holder: 'swarm' });
    assert.equal(acquireLease({ gh: f.gh, repo: 'nitsuah/fire', holder: 'imps', now: NOW }).ok, true);
});

test('losing a creation race closes the duplicate and reports held', () => {
    const f = fakeGh();
    const inner = f.gh;
    const gh = (args) => { // another machine's lease lands (older number) between our list and our create
        if (args[0] === 'issue' && args[1] === 'create') f.issues.push({ repo: 'nitsuah/fire', number: 50, body: lease('imps', new Date(NOW + H).toISOString()), state: 'open', comments: [] });
        return inner(args);
    };
    const r = acquireLease({ gh, repo: 'nitsuah/fire', holder: 'swarm', now: NOW });
    assert.deepEqual([r.ok, r.reason, r.number], [false, 'held', 50]);
    assert.equal(f.issues.find((i) => i.number === 100).state, 'closed');
});

test('listLeases is one search per owner and marks expired ones; leasedRepos drops them', () => {
    const f = fakeGh({ 'nitsuah/fire': lease('swarm', new Date(NOW + H).toISOString()), 'nitsuah/vhs': lease('imps', new Date(NOW - H).toISOString()), 'Nitsuah-Labs/x': lease('swarm', new Date(NOW + H).toISOString()) });
    const rows = listLeases({ gh: f.gh, owners: ['nitsuah', 'Nitsuah-Labs'], now: NOW });
    assert.equal(f.calls.filter((c) => c[0] === 'search').length, 2);
    assert.deepEqual(rows.map((r) => [r.repo, r.holder, r.expired]), [['nitsuah/fire', 'swarm', false], ['nitsuah/vhs', 'imps', true], ['Nitsuah-Labs/x', 'swarm', false]]);
    assert.deepEqual([...leasedRepos({ gh: f.gh, owners: ['nitsuah', 'Nitsuah-Labs'], now: NOW })].sort(), ['nitsuah-labs/x', 'nitsuah/fire']);
    assert.equal(listLeases({ gh: () => ({ code: 1, out: 'rate limit' }), owners: ['nitsuah'] }), null);
});

test('withLeases adds leased repos to excludeRepos, keeps the local list, and fails open when GitHub does', () => {
    const f = fakeGh({ 'nitsuah/fire': lease('swarm', new Date(NOW + H).toISOString()) });
    const cfg = withLeases({ excludeRepos: ['nitsuah/.github'] }, f.gh, { owners: ['nitsuah'], now: NOW });
    assert.deepEqual(cfg.excludeRepos, ['nitsuah/.github', 'nitsuah/fire']);
    const quiet = [];
    assert.deepEqual(withLeases({ a: 1 }, () => ({ code: 1, out: '' }), { owners: ['nitsuah'], log: (m) => quiet.push(m) }), { a: 1 });
    assert.equal(quiet.length, 1);
    assert.equal(withLeases({ leases: false }, f.gh, { owners: ['nitsuah'], now: NOW }).excludeRepos, undefined);
    assert.equal(leasesOn({}, { IMPS_LEASES: '0' }), false);
    assert.equal(leasesOn({}, {}), true);
});

test('dispatch candidate filter drops leased repos', () => {
    const row = (name, n) => ({ repository: { name, owner: { login: 'nitsuah' } }, number: n, title: 't', createdAt: 'x', labels: ['imp:ready'] });
    const rows = [row('fire', 1), row('vhs', 2)];
    const f = fakeGh({ 'nitsuah/fire': lease('swarm', new Date(NOW + H).toISOString()) });
    const leased = [...leasedRepos({ gh: f.gh, owners: ['nitsuah'], now: NOW })];
    assert.deepEqual(discoverQueueCandidates(rows, leased).map((c) => c.number), [2]);
});

test('the splitter skips a leased repo through the excluded set withLeases builds', () => {
    const f = fakeGh({ 'nitsuah/fire': lease('swarm', new Date(NOW + H).toISOString()) });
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

test('the CLI maps outcomes to exit codes: 0 acquired, 1 held, 2 bad usage', async () => {
    const f = fakeGh();
    const out = [];
    const run = (...argv) => main(argv, { gh: f.gh, now: NOW, print: (s) => out.push(s) });
    assert.equal(await run('acquire', 'nitsuah/fire', '--holder', 'swarm', '--ttl', '2h'), 0);
    assert.equal(await run('acquire', 'nitsuah/fire', '--holder', 'imps'), 1);
    assert.equal(await run('release', 'nitsuah/fire', '--holder', 'swarm'), 0);
    assert.equal(await run('acquire', 'nofullname'), 2);
    assert.match(out[0], /"ok":true/);
});
