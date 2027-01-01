#!/usr/bin/env node
// Repo leases: one open issue per leased repo, label `imps:lease`, title `imps lease`, in the repo itself, so every
// machine that can reach GitHub sees who is working where. Imps and the swarm each hold a lease while they work a repo;
// dispatch, felguard, groom and the splitter skip a repo under another holder's lease (the same path as `excludeRepos`,
// which stays as the local override). Leases expire, so a crashed holder never blocks a repo for more than its TTL.
//
//   node imps/lease.mjs acquire <owner/repo> [--holder swarm] [--ttl 6h]   exit 0 acquired, 1 held by another, 2 error
//   node imps/lease.mjs renew   <owner/repo> [--holder swarm] [--ttl 6h]
//   node imps/lease.mjs release <owner/repo> [--holder swarm] [--force]
//   node imps/lease.mjs list [--owner nitsuah]
//
// Every function takes `gh(args) -> { code, out }`, so tests stub GitHub. Kill switch: IMPS_LEASES=0 or config "leases": false.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const LEASE_LABEL = 'imps:lease';
export const LEASE_TITLE = 'imps lease';
/** What a lease is for: its label, title, label description and the note in its body. */
export const REPO_LEASE = {
    label: LEASE_LABEL, title: LEASE_TITLE, about: 'An imps repo lease: the kit skips this repo while it is unexpired',
    note: 'An imps repo lease. The imps kit skips this repo while the lease is unexpired. Renew it, or close this issue to release it.',
};
export const DEFAULT_TTL_MS = 6 * 3600_000;
const MAX_TTL_MS = 7 * 24 * 3600_000;

const parse = (s, d) => { try { return JSON.parse(s || ''); } catch { return d; } };
const iso = (ms) => new Date(ms).toISOString();

/** `6h`, `90m`, `2d` or a bare number of minutes -> milliseconds, clamped to 1 minute .. 7 days; bad input -> the default. */
export function parseTtl(text, fallback = DEFAULT_TTL_MS) {
    const m = String(text ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*([mhd]?)$/i);
    if (!m) return fallback;
    const unit = { m: 60_000, h: 3600_000, d: 86_400_000 }[(m[2] || 'm').toLowerCase()];
    return Math.min(MAX_TTL_MS, Math.max(60_000, Math.round(Number(m[1]) * unit)));
}

/** Work on a `swarm/*` branch belongs to the swarm lead that opened it: bugbot and fix-sweep never push or merge it. */
export const isSwarmBranch = (ref) => /^swarm\//.test(String(ref ?? ''));

export const leasesOn = (config = {}, env = process.env) => env.IMPS_LEASES !== '0' && env.IMPS_LEASES !== 'false' && config.leases !== false;

export function renderLease({ holder, machine, acquiredAt, expiresAt, note = REPO_LEASE.note }) {
    return ['---', `holder: ${holder}`, `machine: ${machine || 'unknown'}`, `acquiredAt: ${acquiredAt}`, `expiresAt: ${expiresAt}`, '---',
        '', note,
        '', '🤖 Generated with [Claude Code](https://claude.com/claude-code)'].join('\n');
}

/** The front matter of a lease body, or null if it has no holder or no readable expiry. */
export function parseLease(body) {
    const m = String(body ?? '').replace(/\r/g, '').match(/^---\n([\s\S]*?)\n---/);
    if (!m) return null;
    const f = Object.fromEntries(m[1].split('\n').map((l) => l.match(/^(\w+):\s*(.*)$/)).filter(Boolean).map((x) => [x[1], x[2].trim()]));
    if (!f.holder || !Number.isFinite(Date.parse(f.expiresAt))) return null;
    return { holder: f.holder, machine: f.machine || null, acquiredAt: f.acquiredAt || null, expiresAt: f.expiresAt };
}
export const leaseExpired = (lease, now = Date.now()) => !lease || Date.parse(lease.expiresAt) <= now;

/** Open lease issues of one repo, oldest first (the oldest is the lease; later ones are duplicates from a lost race). */
export function findLeases(gh, slug, label = LEASE_LABEL) {
    // REST, not search: the search index lags a new issue by ~20 s, so a lease just taken would read as absent (held-check
    // races, release that closes nothing). The issues API is consistent.
    const r = gh(['api', `repos/${slug}/issues?labels=${encodeURIComponent(label)}&state=open&per_page=20`]);
    if (r.code) return null;
    return parse(r.out, []).filter((i) => !i.pull_request).sort((a, b) => a.number - b.number).map((i) => ({ number: i.number, lease: parseLease(i.body) }));
}

const bodyFor = ({ holder, machine, now, ttlMs, acquiredAt, note }) => renderLease({ holder, machine, note, acquiredAt: acquiredAt || iso(now), expiresAt: iso(now + ttlMs) });

/**
 * Take the lease on `repo` (owner/name). Fails if an unexpired lease by another holder exists; an expired or unreadable
 * one is taken over (and said so in a comment); the holder's own lease is renewed. Returns { ok, reason?, lease?, number?, takeover? }.
 */
export function acquireLease({ gh, repo, holder, machine = null, ttlMs = DEFAULT_TTL_MS, now = Date.now(), kind = REPO_LEASE }) {
    const found = findLeases(gh, repo, kind.label);
    if (!found) return { ok: false, reason: 'could not list leases' };
    const [first] = found;
    if (first) {
        const mine = first.lease?.holder === holder;
        if (first.lease && !leaseExpired(first.lease, now) && !mine) return { ok: false, reason: 'held', number: first.number, lease: first.lease };
        const body = bodyFor({ holder, machine, now, ttlMs, note: kind.note, acquiredAt: mine && !leaseExpired(first.lease, now) ? first.lease.acquiredAt : null });
        if (gh(['issue', 'edit', String(first.number), '-R', repo, '--body', body]).code) return { ok: false, reason: 'could not update the lease issue' };
        if (!mine) gh(['issue', 'comment', String(first.number), '-R', repo, '--body', `Lease taken over by ${holder} (${machine || 'unknown'}): the previous ${first.lease ? `lease by ${first.lease.holder} expired ${first.lease.expiresAt}` : 'lease body was unreadable'}.`]);
        return { ok: true, number: first.number, takeover: !mine, lease: parseLease(body) };
    }
    gh(['label', 'create', kind.label, '-R', repo, '-c', 'fbca04', '-d', kind.about, '--force']);
    const body = bodyFor({ holder, machine, now, ttlMs, note: kind.note });
    const made = gh(['issue', 'create', '-R', repo, '--title', kind.title, '--label', kind.label, '--body', body]);
    if (made.code) return { ok: false, reason: 'could not create the lease issue' };
    const number = Number((String(made.out).match(/\/issues\/(\d+)/) || [])[1]);
    // Two machines can create at once: the oldest open issue is the lease, the loser closes its own and reports held.
    const after = findLeases(gh, repo, kind.label) || [];
    const winner = after[0];
    if (winner && winner.number !== number) {
        gh(['issue', 'close', String(number), '-R', repo, '--comment', `Lost the lease race to #${winner.number}.`]);
        return { ok: false, reason: 'held', number: winner.number, lease: winner.lease };
    }
    return { ok: true, number, takeover: false, lease: parseLease(body) };
}

/** Push the holder's own lease expiry out. Fails if there is no lease or another holder has it. */
export function renewLease({ gh, repo, holder, machine = null, ttlMs = DEFAULT_TTL_MS, now = Date.now() }) {
    const found = findLeases(gh, repo);
    if (!found) return { ok: false, reason: 'could not list leases' };
    const [first] = found;
    if (!first || first.lease?.holder !== holder) return { ok: false, reason: first ? 'held' : 'no lease', number: first?.number, lease: first?.lease };
    const body = bodyFor({ holder, machine: machine || first.lease.machine, now, ttlMs, acquiredAt: first.lease.acquiredAt });
    if (gh(['issue', 'edit', String(first.number), '-R', repo, '--body', body]).code) return { ok: false, reason: 'could not update the lease issue' };
    return { ok: true, number: first.number, lease: parseLease(body) };
}

/** Close the holder's lease issue (`force` closes any holder's). Releasing a lease that is not there is a success. */
export function releaseLease({ gh, repo, holder, force = false, kind = REPO_LEASE }) {
    const found = findLeases(gh, repo, kind.label);
    if (!found) return { ok: false, reason: 'could not list leases' };
    const closed = [];
    for (const i of found) {
        if (!force && i.lease?.holder !== holder) continue;
        if (!gh(['issue', 'close', String(i.number), '-R', repo, '--comment', `Lease released by ${holder}.`]).code) closed.push(i.number);
    }
    const failed = found.filter((i) => (force || i.lease?.holder === holder) && !closed.includes(i.number));
    return { ok: !failed.length, closed };
}

/** One search per owner (the dispatch-wide view; may lag ~20 s behind a new lease): every open lease, with `expired` set. Returns null if a search failed outright. */
export function listLeases({ gh, owners, now = Date.now() }) {
    const out = [];
    for (const owner of owners) {
        const r = gh(['search', 'issues', '--owner', owner, '--label', LEASE_LABEL, '--state', 'open', '--limit', '100', '--json', 'repository,number,body']);
        if (r.code) return null;
        for (const h of parse(r.out, [])) {
            const lease = parseLease(h.body);
            out.push({ repo: `${owner}/${h.repository?.name}`, number: h.number, ...(lease || { holder: null, machine: null, acquiredAt: null, expiresAt: null }), expired: leaseExpired(lease, now) });
        }
    }
    return out;
}

/** Lower-case `owner/name` of every repo under an unexpired lease. A lookup failure reports nothing leased (the failure is logged by the caller). */
export function leasedRepos({ gh, owners, now = Date.now() }) {
    const all = listLeases({ gh, owners, now });
    return new Set((all || []).filter((l) => !l.expired).map((l) => l.repo.toLowerCase()));
}

/** `config` with the leased repos added to `excludeRepos`, so every loop that honours excludeRepos honours leases. Fail open, loudly. */
export function withLeases(config = {}, gh, { owners, now = Date.now(), env = process.env, log = (m) => console.error(m) } = {}) {
    if (!leasesOn(config, env)) return config;
    const all = listLeases({ gh, owners, now });
    if (!all) { log('lease lookup failed; no repos treated as leased this cycle'); return config; }
    const leased = all.filter((l) => !l.expired).map((l) => l.repo.toLowerCase());
    return leased.length ? { ...config, excludeRepos: [...(config.excludeRepos || []), ...leased] } : config;
}

const spawnGh = (args) => { const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 }); return { code: r.status ?? 1, out: (r.stdout || '').trim() || (r.stderr || '').trim() }; };

export async function main(argv = process.argv.slice(2), { gh = spawnGh, now = Date.now(), print = (s) => console.log(s) } = {}) {
    const { values: o, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { holder: { type: 'string' }, ttl: { type: 'string' }, owner: { type: 'string' }, force: { type: 'boolean' } } });
    const [cmd, repo] = positionals;
    const config = (() => { try { return JSON.parse(readFileSync(join(process.env.IMPS_HOME || join(homedir(), '.imps'), 'config.json'), 'utf8')); } catch { return {}; } })();
    if (cmd === 'list' && /^[^/\s]+\/[^/\s]+$/.test(repo || '')) { // one repo: the consistent read, not the search index
        const found = findLeases(gh, repo);
        print(JSON.stringify(found ? found.map((f) => ({ repo, number: f.number, ...(f.lease || {}), expired: leaseExpired(f.lease, now) })) : { ok: false, reason: 'lookup failed' }, null, 2));
        return found ? 0 : 2;
    }
    if (cmd === 'list') {
        const { resolveQueueOwners } = await import('./lib.mjs');
        const { DEFAULTS } = await import('./defaults.mjs');
        const rows = listLeases({ gh, owners: o.owner ? [o.owner] : resolveQueueOwners(config, null, DEFAULTS.owner), now });
        print(JSON.stringify(rows ?? { ok: false, reason: 'search failed' }, null, 2));
        return rows ? 0 : 2;
    }
    if (!['acquire', 'renew', 'release'].includes(cmd) || !/^[^/\s]+\/[^/\s]+$/.test(repo || '')) { print('usage: lease.mjs acquire|renew|release <owner/repo> [--holder swarm] [--ttl 6h] [--force] | list [--owner o]'); return 2; }
    const { resolveMachine } = await import('./runner.mjs');
    const args = { gh, repo, holder: o.holder || 'swarm', machine: resolveMachine(config), now, ...(o.ttl ? { ttlMs: parseTtl(o.ttl) } : {}) };
    const r = cmd === 'acquire' ? acquireLease(args) : cmd === 'renew' ? renewLease(args) : releaseLease({ ...args, force: Boolean(o.force) });
    print(JSON.stringify({ cmd, repo, ...r }));
    return r.ok ? 0 : r.reason === 'held' ? 1 : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
