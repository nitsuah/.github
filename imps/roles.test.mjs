import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ROLES, activeRoles, roleOn, roleGate } from './roles.mjs';
import { mergePr, MERGE_READY_LABEL } from './merge.mjs';
import { kitFiles, KIT_DIR } from './kit-files.mjs';

test('no roles configured: every role is on, so an unconfigured machine behaves as before', () => {
    assert.deepEqual([...activeRoles({}, {})].sort(), [...ROLES].sort());
    assert.equal(roleOn('merge', {}, {}), true);
    assert.equal(roleOn('merge', { roles: 'all' }, {}), true);
});

test('config.roles (array or comma list) and IMPS_ROLES narrow the set; env wins; junk is ignored; [] is none', () => {
    assert.deepEqual([...activeRoles({ roles: ['dispatch', ' Bugbot ', 'nope'] }, {})], ['dispatch', 'bugbot']);
    assert.deepEqual([...activeRoles({ roles: 'swarm,vuln' }, {})], ['swarm', 'vuln']);
    assert.deepEqual([...activeRoles({ roles: ['dispatch'] }, { IMPS_ROLES: 'merge' })], ['merge']);
    assert.equal(activeRoles({ roles: [] }, {}).size, 0);
});

test('roleGate runs a loop whose role is on, and prints one role-off line when it is off', () => {
    const lines = [];
    assert.equal(roleGate('bugbot', { config: {}, env: {}, print: (s) => lines.push(s) }), true);
    assert.equal(lines.length, 0);
    assert.equal(roleGate('bugbot', { name: 'bugbot sweep', config: { roles: ['dispatch'] }, env: {}, print: (s) => lines.push(s) }), false);
    assert.equal(lines.length, 1);
    assert.deepEqual([JSON.parse(lines[0]).event, JSON.parse(lines[0]).role, JSON.parse(lines[0]).entry, JSON.parse(lines[0]).roles], ['role-off', 'bugbot', 'bugbot sweep', ['dispatch']]);
});

const recorder = () => { const calls = []; return { calls, run: (args) => { if (args[1] === 'view') return { code: 0, out: '{"labels":[],"reviews":[],"isCrossRepository":false}', err: '' }; if (/\/issues\?/.test(args[1])) return { code: 0, out: '[]', err: '' }; calls.push(args); return { code: 0, out: '', err: '' }; } }; };
const merge = (over) => mergePr({ repo: 'nitsuah/fire', pr: 7, headSha: 'abc', body: 'Merged-by-agent: x', ...over });

test('with the merge role, mergePr runs gh pr merge with the head match and body', () => {
    const g = recorder();
    assert.equal(merge({ run: g.run, config: {}, env: {} }).code, 0);
    assert.deepEqual(g.calls, [['pr', 'merge', '7', '-R', 'nitsuah/fire', '--squash', '--match-head-commit', 'abc', '--body', 'Merged-by-agent: x']]);
    const h = recorder();
    merge({ run: h.run, deleteBranch: true, config: { roles: ['merge'] }, env: {} });
    assert.ok(h.calls[0].includes('--delete-branch'));
});

test('without the merge role, mergePr never calls gh pr merge: it labels the PR imps:merge-ready and reports deferred', () => {
    const g = recorder();
    const r = merge({ run: g.run, config: { roles: ['dispatch', 'bugbot'] }, env: {} });
    assert.deepEqual([r.deferred, r.code], [true, 1]);
    assert.match(r.err, /no merge role; labelled imps:merge-ready/);
    assert.ok(!g.calls.some((c) => c.includes('merge')));
    assert.deepEqual(g.calls.at(-1), ['pr', 'edit', '7', '-R', 'nitsuah/fire', '--add-label', MERGE_READY_LABEL]);
});

test('only merge.mjs runs gh pr merge: every other kit module goes through mergePr()', () => {
    const offenders = kitFiles({ ext: '.mjs', tests: false }).filter((f) => f !== 'merge.mjs')
        .filter((f) => /\[\s*'pr',\s*'merge'/.test(readFileSync(`${KIT_DIR}/${f}`, 'utf8')));
    assert.deepEqual(offenders, []);
});

test('every loop entry point checks its role', () => {
    const gated = { 'dispatch-ctx.mjs': 'dispatch', 'felguard.mjs': 'warlocks', 'splitter.mjs': 'warlocks', 'groom/groom-det.mjs': 'warlocks', 'groom/groom.mjs': 'warlocks', 'bugbot.mjs': 'bugbot', 'swarm.mjs': 'swarm' };
    for (const [file, role] of Object.entries(gated)) assert.match(readFileSync(`${KIT_DIR}/${file}`, 'utf8'), new RegExp(`roleGate\\('${role}'`), `${file} must gate on ${role}`);
});
