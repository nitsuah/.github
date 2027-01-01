#!/usr/bin/env node
// lockfile lane: the deterministic fix for npm Dependabot alerts that have no PR (felguard routes `lockfile` items
// here, and every other repo is looked at once a day; imps never take lockfile bumps). Per repo: clone, for each open npm alert try `npm update <pkg>
// --package-lock-only`, and if a vulnerable version is still locked, add a scoped `overrides` entry
// ("pkg@<vulnerable range>": "<patched>") and relock. Verified by reading the lockfile; no model involved.
// Opens one PR per repo (`felguard/lockfile-*`); CI, bugbot and CodeRabbit gate it like anything else.
//   node lockfile-lane.mjs [--dry-run] [--repo owner/name]   Kill switch: IMPS_LOCKFILE_LANE=0. At most 2 repos a cycle.
// Overrides never cross a major version unless IMPS_LOCKFILE_ALLOW_MAJOR=1 (those stay listed as not fixed).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { stopGate } from './fleet-stop.mjs';
import { writeLockAtomic } from './locks.mjs';
import { roleGate } from './roles.mjs';

const num = (v) => String(v || '0').split(/[.+-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
export function cmpVer(a, b) {
    const x = num(a); const y = num(b);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return 0;
}
/** GitHub's ">= 7.4.0, <= 11.0.7" range: does `v` fall inside it? */
export function inRange(v, range = '') {
    return String(range).split(',').map((s) => s.trim()).filter(Boolean).every((part) => {
        const m = part.match(/^(>=|<=|>|<|=)?\s*([\w.+-]+)$/);
        if (!m) return false;
        const c = cmpVer(v, m[2]);
        return { '>=': c >= 0, '<=': c <= 0, '>': c > 0, '<': c < 0, '=': c === 0, undefined: c === 0 }[m[1]];
    });
}
/** npm's spelling of the same range for an overrides key. */
export const npmRange = (range = '') => String(range).split(',').map((s) => s.trim().replace(/\s+/g, '')).filter(Boolean).join(' ');
/** Every locked version of `name` (lockfile v2/v3 `packages`, any nesting). */
export function lockVersions(lock = {}, name) {
    return Object.entries(lock.packages || {}).filter(([k]) => k === `node_modules/${name}` || k.endsWith(`/node_modules/${name}`)).map(([, v]) => v.version).filter(Boolean);
}
export const stillVulnerable = (lock, alert) => lockVersions(lock, alert.name).filter((v) => inRange(v, alert.range));
/** Alerts from the Dependabot API → the fields the lane needs, npm only, with a patched version. */
export function npmAlerts(apiAlerts = []) {
    return apiAlerts.filter((a) => a.state === 'open' && a.dependency?.package?.ecosystem === 'npm' && a.security_vulnerability?.first_patched_version?.identifier)
        .map((a) => ({ number: a.number, name: a.dependency.package.name, manifest: a.dependency.manifest_path, range: a.security_vulnerability.vulnerable_version_range, patched: a.security_vulnerability.first_patched_version.identifier, severity: a.security_vulnerability.severity || a.security_advisory?.severity || '' }));
}
// npm is a .cmd on Windows, so it runs through a shell there: only a plain package name may reach its arguments.
const NPM_NAME = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i;
/** Alerts that no open Dependabot PR already handles. A grouped PR does not name its packages, so it counts for all of them. */
export function withoutDependabotPr(alerts, heads = []) {
    const npm = heads.filter((h) => h.startsWith('dependabot/npm_and_yarn/'));
    if (npm.some((h) => /\/npm_and_yarn-[0-9a-f]+$/.test(h))) return [];
    return alerts.filter((a) => !npm.some((h) => h.includes(`/${a.name.replace(/^@/, '')}-`)));
}
/** Repos to look at now: queued ones first, then each other repo not looked at in the last day (`seen`: slug -> ISO time). */
export function laneTargets(queued, repos, seen = {}, now = Date.now()) {
    const have = new Set(queued.map((t) => t.slug.toLowerCase()));
    const due = repos.filter((r) => !have.has(r.toLowerCase()) && !(now - Date.parse(seen[r]) < 24 * 3600_000));
    return [...queued, ...due.map((slug) => ({ slug, issue: null, scan: true }))];
}
/** Add (or replace) a scoped override in package.json text; returns the new text. */
export function withOverride(pkgText, alert) {
    const pkg = JSON.parse(pkgText);
    pkg.overrides = { ...(pkg.overrides || {}), [`${alert.name}@${npmRange(alert.range)}`]: alert.patched };
    return JSON.stringify(pkg, null, 2) + '\n';
}

/**
 * Fix one repo. sh(bin, args, opts) -> { code, out }. Returns { fixed: [alert], failed: [alert], pr }.
 */
export function fixRepo({ slug, alerts, sh, workdir, dry = false, issue = null, allowMajor = false }) {
    const fixed = []; const failed = [];
    if (sh('gh', ['repo', 'clone', slug, workdir, '--', '--depth', '1']).code) return { fixed, failed: alerts, pr: null, error: 'clone failed' };
    for (const a of alerts) {
        if (!NPM_NAME.test(a.name)) { failed.push({ ...a, why: 'name' }); continue; }
        const dir = join(workdir, dirname(a.manifest));
        const lockPath = join(workdir, a.manifest);
        if (!existsSync(lockPath)) { failed.push(a); continue; }
        const read = () => JSON.parse(readFileSync(lockPath, 'utf8'));
        if (!stillVulnerable(read(), a).length) { fixed.push({ ...a, how: 'already' }); continue; }
        sh('npm', ['update', a.name, '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir });
        if (!stillVulnerable(read(), a).length) { fixed.push({ ...a, how: 'update' }); continue; }
        // An override that crosses a major version can break callers; it needs the owner's go-ahead (lockfileAllowMajor).
        if (!allowMajor && stillVulnerable(read(), a).some((v) => num(v)[0] < num(a.patched)[0])) { failed.push({ ...a, why: 'major' }); continue; }
        const pkgPath = join(dir, 'package.json');
        const pkgBefore = readFileSync(pkgPath, 'utf8');
        const lockBefore = readFileSync(lockPath, 'utf8');
        writeFileSync(pkgPath, withOverride(pkgBefore, a));
        sh('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir });
        if (!stillVulnerable(read(), a).length) fixed.push({ ...a, how: 'override' });
        else { writeFileSync(pkgPath, pkgBefore); writeFileSync(lockPath, lockBefore); failed.push(a); } // a failed override leaves no stray edit in the PR
    }
    const real = fixed.filter((a) => a.how !== 'already');
    if (!real.length || dry) return { fixed, failed, pr: null };
    const branch = `felguard/lockfile-${new Date().toISOString().slice(0, 10)}-${real.map((a) => a.number).join('-')}`.slice(0, 80);
    const g = (...args) => sh('git', ['-C', workdir, ...args]);
    if (g('checkout', '-b', branch).code || g('add', '-A').code) return { fixed, failed, pr: null, error: 'git failed' };
    const lines = real.map((a) => `- #${a.number} \`${a.name}\` ${a.range} → ${a.patched} (${a.how}) in \`${a.manifest}\``);
    if (g('-c', 'user.name=felguard', '-c', 'user.email=felguard@users.noreply.github.com', 'commit', '-q', '-m', `fix(deps): patch ${real.length} npm alert(s) (felguard lockfile lane)\n\n${lines.join('\n')}`).code) return { fixed, failed, pr: null, error: 'commit failed' };
    if (g('push', '-q', '-u', 'origin', branch).code) return { fixed, failed, pr: null, error: 'push failed' };
    const body = [`Deterministic lockfile fix from the felguard lockfile lane (no model). Each alert was re-checked against the new lockfile.`, '', ...lines, ...(failed.length ? ['', `Not fixed here: ${failed.map((a) => `#${a.number} ${a.name}${a.why === 'major' ? ' (needs a major bump: owner call)' : a.why === 'name' ? ' (refused: not a plain npm package name)' : ''}`).join(', ')}.`] : []), ...(issue ? ['', `Closes #${issue}`] : [])].join('\n');
    // A lockfile-only change has no changelog line, so without this label the risk guard fails every lane PR (motor-pool#433).
    sh('gh', ['label', 'create', 'no-changelog', '-R', slug, '-c', 'cfd3d7', '-d', 'No CHANGELOG entry needed']);
    const pr = sh('gh', ['pr', 'create', '-R', slug, '--label', 'no-changelog', '--head', branch, '--title', `fix(deps): patch ${real.length} npm alert(s) (felguard lockfile lane)`, '--body', body]);
    return { fixed, failed, pr: pr.code ? null : String(pr.out).trim() };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    // Gated here, not only by the dispatcher: the router-down cycle (dispatch-quiet.mjs) runs it on every machine.
    if (process.env.IMPS_LOCKFILE_LANE === '0' || !roleGate('warlocks', { name: 'lockfile-lane' }) || !stopGate('lockfile-lane')) process.exit(0);
    const { values: o } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, repo: { type: 'string' } } });
    const sh = (bin, args, opts = {}) => { const r = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, timeout: 300_000, shell: process.platform === 'win32' && bin === 'npm', ...opts }); return { code: r.status ?? 1, out: r.stdout || '' }; }; // nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true -- shell only for npm on Windows; fixRepo refuses any package name that is not plain npm
    const parse = (s, d) => { try { return JSON.parse(s || ''); } catch { return d; } };
    const seenFile = join(process.env.IMPS_HOME || join(homedir(), '.imps'), 'lockfile-lane.json');
    const seen = existsSync(seenFile) ? parse(readFileSync(seenFile, 'utf8'), {}) : {};
    const owners = ['nitsuah', 'Nitsuah-Labs'];
    // Work list: --repo, else repos with an open `felguard:lockfile` issue (and that issue, to close it), then the daily look.
    const targets = o.repo ? [{ slug: o.repo, issue: null }]
        : laneTargets(owners.flatMap((owner) => parse(sh('gh', ['search', 'issues', '--owner', owner, '--state', 'open', '--label', 'felguard:lockfile', '--json', 'repository,number']).out, []))
            .map((h) => ({ slug: h.repository.nameWithOwner || `${h.repository.owner?.login || 'nitsuah'}/${h.repository.name}`, issue: h.number })),
        owners.flatMap((owner) => parse(sh('gh', ['repo', 'list', owner, '--source', '--no-archived', '--limit', '200', '--json', 'nameWithOwner']).out, [])).map((r) => r.nameWithOwner), seen);
    let worked = 0;
    for (const t of targets) {
        if (worked === 2) break;
        if (parse(sh('gh', ['pr', 'list', '-R', t.slug, '--state', 'open', '--search', 'head:felguard/lockfile-', '--json', 'number']).out, []).length) continue;
        const answer = sh('gh', ['api', `repos/${t.slug}/dependabot/alerts?state=open&ecosystem=npm&per_page=100`]);
        let alerts = npmAlerts(parse(answer.out, []));
        if (t.scan) {
            if (answer.code) continue; // unreadable is not "no alerts": look again next cycle
            if (alerts.length) {
                const prs = sh('gh', ['pr', 'list', '-R', t.slug, '--state', 'open', '--limit', '200', '--json', 'headRefName']);
                if (prs.code) continue;
                alerts = withoutDependabotPr(alerts, parse(prs.out, []).map((p) => p.headRefName));
            }
            seen[t.slug] = new Date().toISOString();
            if (!o['dry-run']) writeLockAtomic(seenFile, seen);
        }
        if (!alerts.length) continue;
        worked++;
        const workdir = mkdtempSync(join(tmpdir(), 'felguard-lock-'));
        try {
            const r = fixRepo({ slug: t.slug, alerts, sh, workdir: join(workdir, 'repo'), dry: Boolean(o['dry-run']), issue: t.issue, allowMajor: process.env.IMPS_LOCKFILE_ALLOW_MAJOR === '1' });
            console.log(JSON.stringify({ event: 'lockfile-lane', repo: t.slug, fixed: r.fixed.map((a) => `${a.number}:${a.how}`), failed: r.failed.map((a) => a.number), pr: r.pr, error: r.error || null }));
        } finally { rmSync(workdir, { recursive: true, force: true }); }
    }
}
