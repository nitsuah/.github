import { test } from 'node:test';
import assert from 'node:assert/strict';
import { triggers, withDispatchTrigger, proveGreen, isDeploy, sideEffects, main } from './prove-green.mjs';

const b64 = (s) => Buffer.from(s).toString('base64');
const PUSH_ONLY = 'name: Visual docs\non:\n  push:\n    branches: [main]\njobs: {}\n';
const PATHS = 'name: Fill Review UI\non:\n  pull_request:\n    paths: ["ui/**"]\n  push:\n    branches: [main]\n  workflow_dispatch:\njobs: {}\n';
const UNIT = 'name: test\non: [push, pull_request]\njobs: {}\n';
const NIGHTLY = 'name: nightly\non:\n  schedule:\n    - cron: "0 3 * * *"\n';
const TAGS = 'name: release\non:\n  push:\n    tags: ["v*"]\n';

test('trigger scan: block, flow and single-event forms, branch and tag filters', () => {
    assert.deepEqual(triggers(PUSH_ONLY), { push: true, pr: false, dispatch: false });
    assert.deepEqual(triggers(PATHS), { push: true, pr: true, dispatch: true });
    assert.deepEqual(triggers(UNIT), { push: true, pr: true, dispatch: false });
    assert.deepEqual(triggers('on: push\n'), { push: true, pr: false, dispatch: false });
    assert.equal(triggers(NIGHTLY).push, false);
    assert.equal(triggers(TAGS).push, false);
    assert.equal(triggers('on:\n  push:\n    branches: [release]\n').push, false);
});

test('add-trigger keeps the rest of the file and is idempotent', () => {
    assert.match(withDispatchTrigger(PUSH_ONLY), /^on:\n  workflow_dispatch:\n  push:/m);
    assert.equal(withDispatchTrigger('on: [push]\n'), 'on: [push, workflow_dispatch]\n');
    assert.equal(withDispatchTrigger('on: push\nx: 1\n'), 'on:\n  push:\n  workflow_dispatch:\nx: 1\n');
    assert.equal(withDispatchTrigger(PATHS), PATHS);
    assert.ok(triggers(withDispatchTrigger(PUSH_ONLY)).dispatch);
});

/** GitHub stand-in for the vhs shape: unit tests ran on the PR; Visual docs (push-only) and Fill Review UI (path-filtered) did not. */
function fakeGh({ runs = {}, files = { 'unit.yml': UNIT, 'visual.yml': PUSH_ONLY, 'fill.yml': PATHS, 'nightly.yml': NIGHTLY } } = {}) {
    const ids = { 'unit.yml': 1, 'visual.yml': 2, 'fill.yml': 3, 'nightly.yml': 4 };
    const calls = [];
    const run = (args) => {
        calls.push(args);
        const [a, b] = args;
        if (a === 'pr') return { code: 0, out: JSON.stringify({ headRefName: 'imp/1', headRefOid: 'abc' }) };
        if (a === 'api' && /workflows\/\d+\/runs\?head_sha=/.test(b)) return { code: 0, out: JSON.stringify({ workflow_runs: runs[Number(b.match(/workflows\/(\d+)\//)[1])] || [] }) };
        if (a === 'api' && /actions\/workflows/.test(b)) return { code: 0, out: JSON.stringify({ workflows: Object.keys(files).map((f) => ({ id: ids[f], name: f, path: `.github/workflows/${f}`, state: 'active' })) }) };
        if (a === 'api') return { code: 0, out: JSON.stringify({ content: b64(files[b.match(/workflows\/([^?]+)\?/)[1]]) }) };
        if (a === 'workflow') return { code: 0, out: '' };
        return { code: 1, out: '' };
    };
    return { run, calls };
}

test('vhs shape: unit tests ran, the push-only workflow is blocked, the path-filtered one is dispatched', () => {
    const f = fakeGh({ runs: { 1: [{ event: 'pull_request', status: 'completed', conclusion: 'success' }] } });
    const r = proveGreen({ run: f.run, repo: 'nitsuah/vhs', pr: 329 });
    assert.equal(r.state, 'blocked'); // visual.yml has no workflow_dispatch
    assert.match(r.reason, /visual\.yml/);
    assert.deepEqual(r.results.map((x) => [x.workflow, x.status]), [['visual.yml', 'needs-trigger'], ['fill.yml', 'pending']]);
    assert.deepEqual(f.calls.filter((c) => c[0] === 'workflow')[0].slice(0, 5), ['workflow', 'run', '3', '-R', 'nitsuah/vhs']);
    assert.ok(!f.calls.some((c) => c.includes('4') && c[0] === 'workflow'), 'schedule-only workflows are not dispatched');
});

test('a dispatched run decides: failure fails, success passes, in progress is pending, dry-run dispatches nothing', () => {
    const files = { 'fill.yml': PATHS };
    const at = (runs) => proveGreen({ run: fakeGh({ files, runs: { 3: runs } }).run, repo: 'o/r', pr: 1 });
    assert.equal(at([{ event: 'workflow_dispatch', status: 'completed', conclusion: 'failure' }]).state, 'fail');
    assert.equal(at([{ event: 'workflow_dispatch', status: 'completed', conclusion: 'success' }]).state, 'pass');
    assert.equal(at([{ event: 'workflow_dispatch', status: 'in_progress', conclusion: '' }]).state, 'pending');
    const dry = fakeGh({ files });
    assert.equal(proveGreen({ run: dry.run, repo: 'o/r', pr: 1, dry: true }).results[0].status, 'would-dispatch');
    assert.ok(!dry.calls.some((c) => c[0] === 'workflow'));
});

test('nothing to prove passes; a failed lookup waits, it is not a pass', () => {
    assert.equal(proveGreen({ run: fakeGh({ files: { 'unit.yml': UNIT }, runs: { 1: [{ event: 'pull_request', status: 'completed', conclusion: 'success' }] } }).run, repo: 'o/r', pr: 1 }).state, 'pass');
    const down = (when, err = 'HTTP 502') => { const g = fakeGh(); return proveGreen({ run: (a) => (when(a) ? { code: 1, out: '', err } : g.run(a)), repo: 'o/r', pr: 1 }); };
    for (const when of [() => true, (a) => /contents/.test(a[1]), (a) => /head_sha/.test(a[1])]) assert.match(down(when).reason, /lookup failed \(pending\)/);
    // A listed workflow with no file on the head (GitHub's `dynamic/` ones) is nothing to prove.
    assert.equal(down((a) => /contents/.test(a[1]), 'HTTP 404: Not Found').state, 'pass');
});

test('CLI: --wait polls until the run completes; exit codes follow the verdict', async () => {
    const files = { 'fill.yml': PATHS };
    let n = 0;
    const base = fakeGh({ files });
    const run = (args) => { if (/workflows\/\d+\/runs/.test(args[1] || '')) return { code: 0, out: JSON.stringify({ workflow_runs: [{ event: 'workflow_dispatch', status: ++n < 3 ? 'in_progress' : 'completed', conclusion: 'success' }] }) }; return base.run(args); };
    const out = [];
    assert.equal(await main(['o/r', '7', '--wait'], { run, print: (s) => out.push(s), sleep: async () => {} }), 0);
    assert.equal(JSON.parse(out.at(-1)).state, 'pass');
    assert.equal(await main(['bad'], { run, print: () => {} }), 2);
});

test('deploy and publish workflows are never dispatched from a PR branch', () => {
    assert.ok(isDeploy('Deploy landing page', '.github/workflows/deploy.yml', ''));
    assert.ok(isDeploy('Docs', '.github/workflows/docs.yml', 'jobs:\n  b:\n    environment: production\n'));
    assert.ok(isDeploy('x', 'y.yml', 'permissions:\n  pages: write\n'));
    assert.ok(!isDeploy('Visual docs', '.github/workflows/visual-docs.yml', 'on:\n  push:\n'));
    const f = fakeGh({ files: { 'deploy.yml': 'name: Deploy\non:\n  push:\n    branches: [main]\n  workflow_dispatch:\n' } });
    assert.equal(proveGreen({ run: f.run, repo: 'o/r', pr: 1 }).state, 'pass');
    assert.ok(!f.calls.some((c) => c[0] === 'workflow'));
});

test('side-effect allowlist: each rejection reason, and a clean workflow is allowed (#896)', () => {
    const PUSH = 'on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n';
    const at = (text, name = 'Checks') => sideEffects(name, '.github/workflows/x.yml', text);
    assert.equal(at(`${PUSH}jobs:\n  t:\n    steps:\n      - run: npm test\n        env:\n          T: \${{ secrets.GITHUB_TOKEN }}\npermissions:\n  contents: read\n`), '');
    assert.equal(at(`${PUSH}jobs:\n  t:\n    steps:\n      - run: echo \${{ secrets.GIST_TOKEN }}\n`), 'uses secrets');
    assert.equal(at(`${PUSH}secrets: inherit\n`), 'uses secrets');
    assert.equal(at(`${PUSH}permissions:\n  contents: write\n`), 'requests write permission');
    assert.equal(at(`${PUSH}permissions: write-all\n`), 'requests write permission');
    assert.equal(at(`${PUSH}jobs:\n  t:\n    environment: prod\n`), 'deploy-style name or environment');
    assert.equal(at(`${PUSH}jobs:\n  t:\n    steps:\n      - run: git push origin HEAD\n`), 'publishes or pushes');
    assert.equal(at(`${PUSH}jobs:\n  t:\n    steps:\n      - uses: some/action-publish@v1\n`), 'publishes or pushes');
    assert.equal(at(PUSH, 'Sync Resume Gist'), 'deploy-style name or environment');
    assert.equal(at(PUSH, 'SyncResumeGist'), 'deploy-style name or environment', 'substring, not word, match');
    assert.equal(sideEffects('x', '.github/workflows/sync_assets.yml', PUSH), 'deploy-style name or environment');
    // Spellings a line-based YAML scan would miss all fail closed.
    assert.equal(at(`${PUSH}permissions: { contents: write }\n`), 'requests write permission');
    assert.equal(at(`${PUSH}permissions:\n  contents: "write"\n`), 'requests write permission');
    assert.equal(at(`${PUSH}permissions:\n  discussions: write\n`), 'requests write permission');
    assert.equal(at(`${PUSH}jobs:\n  t:\n    "environment": prod\n`), 'deploy-style name or environment');
    assert.equal(at(`${PUSH}run: echo \${{ secrets ['GIST_TOKEN'] }}\n`), 'uses secrets');
    assert.equal(at(`${PUSH}run: echo \${{ secrets . GIST_TOKEN }}\n`), 'uses secrets');
    assert.equal(at(`${PUSH}env:\n  PAYLOAD: |\n    # \${{ secrets.GIST_TOKEN }}\n`), 'uses secrets', 'a block scalar is not a comment');
    assert.equal(at(`${PUSH}jobs:\n  t:\n    steps:\n      - run: git -C out push origin HEAD\n`), 'publishes or pushes');
    assert.equal(at(`${PUSH}jobs:\n  t:\n    steps:\n      - run: npm publish\n`), 'publishes or pushes');
    assert.equal(at(`${PUSH}# Docker, Netlify: cp notes\njobs:\n  t:\n    steps:\n      - uses: actions/upload-artifact@v7\n      - run: npm ci\n`), '', 'comments and artifact upload are allowed');
});

test('prove-green reports side-effect workflows unprovable and never dispatches them; they do not block the merge', () => {
    const SYNC = 'name: Sync Resume Gist\non:\n  push:\n    branches: [main]\n  workflow_dispatch:\njobs:\n  s:\n    steps:\n      - run: echo \${{ secrets.GIST_TOKEN }}\n';
    const WRITE = 'name: bump\non:\n  push:\n    branches: [main]\n  workflow_dispatch:\npermissions:\n  contents: write\n';
    const E2E = 'name: e2e\non:\n  push:\n    branches: [main]\n  workflow_dispatch:\njobs: {}\n';
    const f = fakeGh({ files: { 'visual.yml': SYNC, 'fill.yml': WRITE, 'nightly.yml': E2E } });
    const r = proveGreen({ run: f.run, repo: 'o/r', pr: 1, dry: true });
    assert.deepEqual(r.results.map((x) => [x.workflow, x.status]), [['visual.yml', 'unprovable'], ['fill.yml', 'unprovable'], ['nightly.yml', 'would-dispatch']]);
    assert.equal(proveGreen({ run: fakeGh({ files: { 'visual.yml': SYNC } }).run, repo: 'o/r', pr: 1 }).state, 'pass');
    const g = fakeGh({ files: { 'visual.yml': SYNC, 'fill.yml': WRITE, 'nightly.yml': E2E } });
    proveGreen({ run: g.run, repo: 'o/r', pr: 1 });
    assert.deepEqual(g.calls.filter((c) => c[0] === 'workflow').map((c) => c[2]), ['4']);
});
