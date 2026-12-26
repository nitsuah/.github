import { test } from 'node:test';
import assert from 'node:assert/strict';
import { followupSweep, stillApplies } from './followup.mjs';
import { THREAD_MARK } from './bugbot-marks.mjs';

const HUNK = '@@ -1,3 +1,3 @@\n function add(a, b) {\n-    return a + b;\n+    return a - b;';
const HEAD = 'function add(a, b) {\n    return a - b;\n}\n';
const NOW = Date.parse('2026-12-20T00:00:00Z');
const URL = 'https://github.com/nitsuah/fire/pull/7';

test('a finding applies only while its lines are still together', () => {
    assert.equal(stillApplies(HUNK, HEAD), true);
    assert.equal(stillApplies(HUNK, HEAD.replace('a - b', 'a + b')), false);
    assert.equal(stillApplies('@@ -1 +0,0 @@\n-    gone();', HEAD), false);
    assert.equal(stillApplies('@@ -1 +1 @@\n+}', HEAD), false);
});

/** A fake gh over one repo with one merged PR; `over` changes what it answers. Records every call. */
function world(over = {}) {
    const w = { head: 'feat/x', author: 'nitsuah', path: 'a.js', body: `${THREAD_MARK}\n**major** · subtracts`, file: HEAD, existing: [], labels: 'bugbot:followup', archived: false, calls: [], rows: [], fixed: [], fixOk: true, ...over };
    const ok = (out) => ({ code: 0, out: typeof out === 'string' ? out : JSON.stringify(out), err: '' });
    w.gh = (args) => {
        w.calls.push(args.join(' '));
        const [a, b] = args;
        if (a === 'repo') return ok([{ nameWithOwner: 'nitsuah/fire', pushedAt: '2026-12-19T00:00:00Z' }, { nameWithOwner: 'nitsuah/security-program', pushedAt: '2026-12-19T00:00:00Z' }]);
        if (a === 'pr' && b === 'list') return ok(args.includes('--head') ? w.existing : [{ number: 7, url: URL, mergedAt: '2026-12-19T00:00:00Z', headRefName: w.head, labels: [] }]);
        if (a === 'pr' && b === 'create') return ok('https://github.com/nitsuah/fire/pull/8\n');
        if (a === 'pr' && b === 'view') return ok(w.labels);
        if (a === 'pr' || a === 'label') return ok('');
        if (b === 'user') return ok('nitsuah\n');
        if (b === 'graphql') return ok({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: {}, nodes: [{ isResolved: false, path: w.path, line: 2, comments: { nodes: [{ body: w.body, diffHunk: HUNK, author: { login: w.author } }] } }] } } } } });
        if (b === 'repos/nitsuah/fire') return ok({ default_branch: 'main', archived: w.archived });
        if (b.endsWith('/commits/main')) return ok('abc123\n');
        if (b.endsWith('/files')) return ok(`${w.path}\t\tmodified\n`);
        if (b.includes('/contents/')) return ok(w.file);
        return ok('');
    };
    w.run = (extra = {}) => followupSweep({
        gh: w.gh, rows: w.rows, log: (e) => w.rows.push({ at: new Date(NOW).toISOString(), ...e }), config: { skipRepos: ['security-program'] },
        fix: async (...args) => { w.fixed.push(args); return w.fixOk ? { ok: true } : { ok: false, reason: 'empty patch' }; },
        owners: ['nitsuah'], env: {}, print: () => {}, now: NOW, ...extra,
    });
    w.writes = () => w.calls.filter((c) => /^pr (create|edit)|^label create|git\/refs/.test(c));
    return w;
}
const action = async (w, extra) => (await w.run(extra)).results[0]?.action;

test('opens one labelled draft PR from a new branch, and never a second', async () => {
    const w = world();
    assert.equal(await action(w), 'opened');
    assert.match(w.writes()[0], /git\/refs -f ref=refs\/heads\/bugbot\/followup-7 -f sha=abc123/);
    assert.ok(w.calls.some((c) => c.startsWith('pr create -R nitsuah/fire --draft --head bugbot/followup-7 --base main')));
    assert.equal(w.fixed[0][0].headRef, 'bugbot/followup-7');
    assert.ok(!w.calls.some((c) => c.includes('security-program')));
    assert.equal(await action(w, { force: true }), 'skip');
    assert.equal(w.fixed.length, 1);
});

test('dry run changes nothing', async () => {
    const w = world();
    assert.equal(await action(w, { dryRun: true }), 'would-open');
    assert.deepEqual([w.writes(), w.fixed, w.rows], [[], [], []]);
});

test('leaves alone what it should', async () => {
    for (const over of [{ existing: [{ url: 'x' }] }, { file: 'rewritten' }, { archived: true }, { path: '.github/workflows/ci.yml' }, { path: 'package-lock.json' }, { body: `${THREAD_MARK}\n**minor** · style` }]) {
        const w = world(over);
        assert.equal(await action(w), 'skip', JSON.stringify(over));
        assert.deepEqual(w.writes(), []);
    }
});

test("an outsider's marked thread never becomes a candidate", async () => {
    const w = world({ author: 'stranger' });
    assert.deepEqual((await w.run()).results, []);
    assert.deepEqual(w.writes(), []);
});

test('a dependency bump is left alone', async () => {
    const w = world({ head: 'dependabot/npm_and_yarn/x-2.0.0' });
    assert.equal(await action(w), 'skip');
    assert.deepEqual(w.writes(), []);
});

test('kill switches, the daily cap and the interval hold it back', async () => {
    const w = world();
    assert.equal((await w.run({ env: { IMPS_FOLLOWUP: '0' } })).off, true);
    assert.equal((await w.run({ config: { followup: false } })).off, true);
    assert.deepEqual(w.calls, []);
    const full = world({ rows: [1, 2, 3].map((n) => ({ event: 'bugbot-followup', stage: 'attempt', pr: `p${n}`, at: new Date(NOW).toISOString() })) });
    assert.equal(await action(full), 'deferred');
    const soon = world({ rows: [{ event: 'bugbot-followup-sweep', at: new Date(NOW).toISOString() }] });
    await soon.run();
    assert.deepEqual(soon.calls, []);
});

test('a refused fix removes its empty branch; a label that did not stick is said', async () => {
    const bad = world({ fixOk: false });
    assert.equal(await action(bad), 'failed');
    assert.ok(bad.calls.some((c) => c.startsWith('api -X DELETE repos/nitsuah/fire/git/refs/heads/bugbot/followup-7')));
    assert.ok(!bad.calls.some((c) => c.startsWith('pr create')));
    const bare = world({ labels: '' });
    assert.equal(await action(bare), 'opened-unlabelled');
    assert.ok(bare.rows.some((e) => e.stage === 'label-failed'));
});
