// node --test imps/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmpVer, inRange, npmRange, lockVersions, stillVulnerable, npmAlerts, withOverride, fixRepo, laneTargets, withoutDependabotPr } from './lockfile-lane.mjs';

test('versions and GitHub ranges', () => {
    assert.equal(cmpVer('11.0.7', '11.0.10'), -1);
    assert.equal(cmpVer('2.0.0', '2.0.0'), 0);
    assert.equal(inRange('11.0.7', '>= 7.4.0, <= 11.0.7'), true);
    assert.equal(inRange('11.0.8', '>= 7.4.0, <= 11.0.7'), false);
    assert.equal(inRange('3.1.2', '< 3.1.3'), true);
    assert.equal(npmRange('>= 7.4.0, <= 11.0.7'), '>=7.4.0 <=11.0.7');
});

const lock = (versions) => ({ lockfileVersion: 3, packages: { '': {}, 'node_modules/minimatch': { version: versions[0] }, ...(versions[1] ? { 'node_modules/glob/node_modules/minimatch': { version: versions[1] } } : {}) } });
const alert = { number: 14, name: 'minimatch', manifest: 'backend/package-lock.json', range: '>= 11.0.0, <= 11.0.7', patched: '11.0.8' };

test('lockfile reading, Dependabot API mapping, scoped override', () => {
    assert.deepEqual(lockVersions(lock(['11.0.6', '3.1.2']), 'minimatch'), ['11.0.6', '3.1.2']);
    assert.deepEqual(stillVulnerable(lock(['11.0.6', '3.1.2']), alert), ['11.0.6']);
    const api = [{ number: 14, state: 'open', dependency: { manifest_path: 'backend/package-lock.json', package: { ecosystem: 'npm', name: 'minimatch' } }, security_vulnerability: { vulnerable_version_range: '>= 11.0.0, <= 11.0.7', first_patched_version: { identifier: '11.0.8' }, severity: 'high' } },
        { number: 15, state: 'open', dependency: { package: { ecosystem: 'pip', name: 'x' } }, security_vulnerability: { first_patched_version: { identifier: '1' } } },
        { number: 16, state: 'open', dependency: { package: { ecosystem: 'npm', name: 'tar' } }, security_vulnerability: { first_patched_version: null } }];
    assert.deepEqual(npmAlerts(api), [{ ...alert, severity: 'high' }]);
    assert.deepEqual(JSON.parse(withOverride('{"name":"x","overrides":{"a":"1"}}', alert)).overrides, { a: '1', 'minimatch@>=11.0.0 <=11.0.7': '11.0.8' });
});

// A fake world: clone writes the files, npm update/install rewrite the lock per scenario, git/gh succeed.
function world({ afterUpdate, afterInstall }) {
    const calls = [];
    const sh = (bin, args, opts = {}) => {
        calls.push([bin, ...args]);
        if (bin === 'gh' && args[0] === 'repo') {
            const wt = args[3];
            mkdirSync(join(wt, 'backend'), { recursive: true });
            writeFileSync(join(wt, 'backend', 'package.json'), '{"name":"b"}');
            writeFileSync(join(wt, 'backend', 'package-lock.json'), JSON.stringify(lock(['11.0.6'])));
        }
        if (bin === 'npm' && args[0] === 'update' && afterUpdate) writeFileSync(join(opts.cwd, 'package-lock.json'), JSON.stringify(lock(afterUpdate)));
        if (bin === 'npm' && args[0] === 'install' && afterInstall) writeFileSync(join(opts.cwd, 'package-lock.json'), JSON.stringify(lock(afterInstall)));
        if (bin === 'gh' && args[0] === 'pr') return { code: 0, out: 'https://github.com/o/r/pull/9\n' };
        return { code: 0, out: '' };
    };
    return { sh, calls };
}
const tmp = () => join(mkdtempSync(join(tmpdir(), 'lane-')), 'repo');

test('npm update fixes it: no override, one PR that closes the issue', () => {
    const w = world({ afterUpdate: ['11.0.8'] });
    const wd = tmp();
    try {
        const r = fixRepo({ slug: 'o/r', alerts: [alert], sh: w.sh, workdir: wd, issue: 453 });
        assert.deepEqual(r.fixed.map((a) => a.how), ['update']);
        assert.equal(r.pr, 'https://github.com/o/r/pull/9');
        assert.equal(JSON.parse(readFileSync(join(wd, 'backend', 'package.json'), 'utf8')).overrides, undefined);
        const pr = w.calls.find((c) => c[0] === 'gh' && c[1] === 'pr');
        assert.match(pr[pr.indexOf('--body') + 1], /Closes #453/);
    } finally { rmSync(join(wd, '..'), { recursive: true, force: true }); }
});

test('update is not enough: a scoped override is added and verified', () => {
    const w = world({ afterUpdate: ['11.0.6'], afterInstall: ['11.0.8'] });
    const wd = tmp();
    try {
        const r = fixRepo({ slug: 'o/r', alerts: [alert], sh: w.sh, workdir: wd });
        assert.deepEqual(r.fixed.map((a) => a.how), ['override']);
        assert.deepEqual(JSON.parse(readFileSync(join(wd, 'backend', 'package.json'), 'utf8')).overrides, { 'minimatch@>=11.0.0 <=11.0.7': '11.0.8' });
    } finally { rmSync(join(wd, '..'), { recursive: true, force: true }); }
});

test('a major-crossing override is refused unless allowed; nothing fixed means no PR', () => {
    const major = { ...alert, range: '< 8.0.0', patched: '8.0.0', name: 'minimatch' };
    const w = world({ afterUpdate: ['11.0.6'] });
    const wd = tmp();
    try {
        const r = fixRepo({ slug: 'o/r', alerts: [{ ...major, range: '>= 7.0.0, < 12.0.0', patched: '12.0.0' }], sh: w.sh, workdir: wd });
        assert.deepEqual(r.failed.map((a) => a.why), ['major']);
        assert.equal(r.pr, null);
        assert.equal(w.calls.some((c) => c[0] === 'git' && c.includes('push')), false);
    } finally { rmSync(join(wd, '..'), { recursive: true, force: true }); }
});

test('an override that does not clear the alert is reverted: no stray package.json edit', () => {
    const w = world({ afterUpdate: ['11.0.6'], afterInstall: ['11.0.6'] });
    const wd = tmp();
    try {
        const r = fixRepo({ slug: 'o/r', alerts: [alert], sh: w.sh, workdir: wd, dry: true });
        assert.equal(r.fixed.length, 0);
        assert.equal(r.failed.length, 1);
        assert.equal(readFileSync(join(wd, 'backend', 'package.json'), 'utf8'), '{"name":"b"}');
    } finally { rmSync(join(wd, '..'), { recursive: true, force: true }); }
});

test('a package name that is not plain npm never reaches a command', () => {
    const bad = ['a&calc', 'a|b', 'a;b', 'a b', 'a>b', '$(id)', 'a`id`', 'a%PATH%', 'a^b', 'a"b', '-g', '--prefix=x', '@s/-x', '@s/a&b', '../x', 'a\nb', ''];
    const w = world({ afterUpdate: ['11.0.8'] });
    const wd = tmp();
    try {
        const r = fixRepo({ slug: 'o/r', alerts: bad.map((name) => ({ ...alert, name })), sh: w.sh, workdir: wd });
        assert.deepEqual(r.failed.map((a) => a.why), bad.map(() => 'name'));
        assert.equal(w.calls.some((c) => c[0] === 'npm'), false);
        assert.equal(r.pr, null);
    } finally { rmSync(join(wd, '..'), { recursive: true, force: true }); }
});

test('scoped, dotted and legacy upper-case names are still fixed', () => {
    for (const name of ['@babel/core', 'lodash.merge', 'JSONStream', 'under_score-9']) {
        const w = world({ afterUpdate: ['11.0.8'] });
        const wd = tmp();
        try {
            const r = fixRepo({ slug: 'o/r', alerts: [{ ...alert, name }], sh: w.sh, workdir: wd, dry: true });
            assert.deepEqual([r.failed, r.fixed.map((a) => a.how)], [[], ['already']], name);
        } finally { rmSync(join(wd, '..'), { recursive: true, force: true }); }
    }
});

test('queued repos come first; every other repo is looked at once a day', () => {
    const now = Date.parse('2027-01-02T12:00:00Z');
    const seen = { 'o/fresh': '2027-01-02T01:00:00Z', 'o/old': '2027-01-01T01:00:00Z' };
    const r = laneTargets([{ slug: 'o/queued', issue: 7 }], ['o/Queued', 'o/fresh', 'o/old', 'o/new'], seen, now);
    assert.deepEqual(r, [{ slug: 'o/queued', issue: 7 }, { slug: 'o/old', issue: null, scan: true }, { slug: 'o/new', issue: null, scan: true }]);
});

test('an alert Dependabot already has a PR for is left to that PR', () => {
    const alerts = ['lodash', '@babel/core', 'core'].map((name) => ({ name }));
    const left = (heads) => withoutDependabotPr(alerts, heads).map((a) => a.name);
    assert.deepEqual(left(['dependabot/npm_and_yarn/web/babel/core-7.26.1', 'imp/lodash-4']), ['lodash']);
    assert.deepEqual(left(['dependabot/github_actions/lodash-4']), ['lodash', '@babel/core', 'core']);
    assert.deepEqual(left(['dependabot/npm_and_yarn/npm_and_yarn-1a2b3c4d5e']), []);
});

// The router-down cycle runs this on every machine, so the role is checked in the lane itself.
test('a machine without the warlocks role never runs the lane', () => {
    const home = mkdtempSync(join(tmpdir(), 'lane-role-'));
    try {
        const r = spawnSync(process.execPath, [fileURLToPath(new URL('./lockfile-lane.mjs', import.meta.url)), '--dry-run'], {
            encoding: 'utf8', env: { ...process.env, IMPS_HOME: home, IMPS_ROLES: 'dispatch', IMPS_LOCKFILE_LANE: '1', PATH: home, Path: home },
        });
        assert.equal(r.status, 0);
        assert.match(r.stdout, /"event":"role-off","role":"warlocks","entry":"lockfile-lane"/);
    } finally { rmSync(home, { recursive: true, force: true }); }
});
