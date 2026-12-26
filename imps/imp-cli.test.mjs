// Characterization of imp.mjs end to end, for the code that lives in imp-support.mjs and imp-worktree.mjs. The
// expected values were recorded from the unsplit imp.mjs. gh and docker are fakes on PATH and every repo, ledger
// and home directory is a temp dir, so nothing real is read, written or called and no model runs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acceptScope } from './scope.mjs';

const IMP = fileURLToPath(new URL('./imp.mjs', import.meta.url));
const posix = { skip: process.platform === 'win32' ? 'the fake gh and docker are shebang scripts' : false };
const TRAILER = 'Co-Authored-By: 9router imp <noreply@anthropic.com>';
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (process.argv[1].endsWith('gh')) {
    fs.appendFileSync(process.env.GH_LOG, JSON.stringify(args) + '\\n');
    if (process.env.GH_FAIL) { process.stderr.write(process.env.GH_FAIL); process.exit(1); }
    process.stdout.write(process.env.GH_OUT || '');
}
`;

function sandbox() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'imp-cli-')));
    for (const d of ['bin', 'imps', 'code']) mkdirSync(join(dir, d));
    for (const b of ['gh', 'docker', 'claude']) {
        writeFileSync(join(dir, 'bin', b), FAKE);
        chmodSync(join(dir, 'bin', b), 0o755);
    }
    const env = { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, IMPS_HOME: join(dir, 'imps'), IMPS_CODE: join(dir, 'code'),
        IMPS_MACHINE: 'box', NINEROUTER_URL: 'http://127.0.0.1:1', NINEROUTER_KEY: 'test', GH_LOG: join(dir, 'gh.log') };
    const git = (cwd, ...args) => {
        const r = spawnSync('git', ['-c', 'user.name=dev', '-c', 'user.email=d@d', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', env });
        assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
        return r.stdout.trim();
    };
    const imp = (args, extra = {}) => {
        const r = spawnSync(process.execPath, [IMP, ...args], { encoding: 'utf8', env: { ...env, ...extra } });
        // Temp paths, run ids, commit hashes and timings differ between runs.
        const clean = (s) => String(s).replaceAll(dir, '<dir>').replace(/imp_\d{10}_/g, 'imp_<t>_').replace(/\b[0-9a-f]{40}\b/g, '<sha>').replace(/in \d+s\b/g, 'in <n>s').trim();
        return { code: r.status, out: clean(r.stdout).split('\n'), err: clean(r.stderr).split('\n').filter((l) => !/^\s+at |^Node\.js|^$/.test(l)) };
    };
    const jsonl = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    return { dir, env, git, imp, ledger: () => jsonl(join(dir, 'imps', 'runs.jsonl')), gh: () => jsonl(join(dir, 'gh.log')), done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A repo with one base commit, one imp commit, and a ledger row pointing at it. */
function gateRun(s, brief) {
    const wt = join(s.dir, 'code', 'r');
    mkdirSync(join(wt, 'src'), { recursive: true });
    s.git(wt, 'init', '-q');
    writeFileSync(join(wt, 'src', 'a.js'), 'one\n');
    writeFileSync(join(wt, 'other.txt'), 'keep\n');
    s.git(wt, 'add', '-A');
    s.git(wt, 'commit', '-qm', 'base');
    const baseSha = s.git(wt, 'rev-parse', 'HEAD');
    writeFileSync(join(wt, 'src', 'a.js'), 'one\ntwo\n');
    s.git(wt, 'add', '-A');
    s.git(wt, '-c', 'user.name=9router imp', 'commit', '-qm', `imp: work\n\n${TRAILER}`);
    const briefPath = join(s.dir, 'brief.md');
    writeFileSync(briefPath, brief);
    writeFileSync(join(s.dir, 'imps', 'runs.jsonl'), `${JSON.stringify({ id: 'run1', repo: 'r', issue: 5, base: 'main', baseSha, branch: 'imp/5-x', worktree: wt, brief: briefPath, model: 'MAX', scope: acceptScope('src/', briefPath) })}\n`);
    return wt;
}

const BRIEF = '---\nrepo: r\nissue: 5\ntest: true\nlint: true\nallow: src/\n---\nDo it.\n';
const pick = (row) => {
    const { gate: g, commitRecovery, strayRemoved, outOfScopeReverted, outcome, risk } = row;
    const { head, at, ...gate } = g || {};
    // Through JSON, as the fixture is: keys the row does not have are dropped.
    return JSON.parse(JSON.stringify({ gate: g ? gate : g, commitRecovery, strayRemoved, outOfScopeReverted, outcome, risk }));
};
const EXPECT = () => JSON.parse(readFileSync(new URL('./fixtures/imp-cli.json', import.meta.url), 'utf8'));

test('help prints the header comment of imp.mjs, and outcome records what GitHub says', posix, () => {
    const s = sandbox();
    try {
        const help = s.imp([]);
        writeFileSync(join(s.dir, 'imps', 'runs.jsonl'), `${JSON.stringify({ id: 'run1', pr: 'https://github.com/o/r/pull/7' })}\n`);
        const outcome = s.imp(['outcome', 'run1'], { GH_OUT: '{"state":"MERGED","mergedAt":"2026-01-01","reviews":2,"comments":1}' });
        const got = { help, outcome, row: s.ledger()[0], gh: s.gh() };
        assert.deepEqual(got, EXPECT().help);
    } finally { s.done(); }
});

test('gate: strays outside allow are deleted and tracked edits there restored', posix, () => {
    const s = sandbox();
    try {
        const wt = gateRun(s, BRIEF);
        writeFileSync(join(wt, 'junk.txt'), 'x\n');
        writeFileSync(join(wt, 'other.txt'), 'changed\n');
        const run = s.imp(['gate', 'run1']);
        const got = { run, row: pick(s.ledger()[0]), junk: existsSync(join(wt, 'junk.txt')), other: readFileSync(join(wt, 'other.txt'), 'utf8') };
        assert.deepEqual(got, EXPECT().gate);
    } finally { s.done(); }
});

// A run started before scope records, or gated by a kit that reads the contract differently (.github#829).
for (const [name, change, why] of [
    ['no recorded scope', () => undefined, /no accepted scope is recorded/],
    ['another contract version', (scope) => ({ ...scope, version: 99 }), /contract version 99/],
    ['another recorded allow list', (scope) => ({ ...scope, paths: ['lib/'] }), /different allow list/],
]) {
    test(`gate: ${name} stops before touching the worktree`, posix, () => {
        const s = sandbox();
        try {
            const wt = gateRun(s, BRIEF);
            const ledger = join(s.dir, 'imps', 'runs.jsonl');
            const [row] = s.ledger();
            writeFileSync(ledger, `${JSON.stringify({ ...row, scope: change(row.scope) })}\n`);
            writeFileSync(join(wt, 'junk.txt'), 'x\n');
            writeFileSync(join(wt, 'other.txt'), 'changed\n');
            const head = s.git(wt, 'rev-parse', 'HEAD');
            assert.equal(s.imp(['gate', 'run1']).code, 0);
            const { gate } = s.ledger()[0];
            assert.equal(gate.pass, false);
            assert.equal(gate.scopeHeld, true);
            assert.match(gate.reasons.join(), why);
            assert.equal(gate.scopeMissing, name === 'no recorded scope' ? true : undefined);
            assert.equal(s.git(wt, 'rev-parse', 'HEAD'), head);
            assert.equal(readFileSync(join(wt, 'junk.txt'), 'utf8'), 'x\n');
            assert.equal(readFileSync(join(wt, 'other.txt'), 'utf8'), 'changed\n');
        } finally { s.done(); }
    });
}

test('gate: a recovery note that cannot be posted releases the claim', posix, () => {
    const s = sandbox();
    try {
        const wt = gateRun(s, BRIEF);
        writeFileSync(join(wt, 'src', 'a.js'), 'one\ntwo\nthree\n');
        const run = s.imp(['gate', 'run1'], { IMPS_RUNNER_COMMIT: '0', GH_FAIL: 'boom' });
        const stable = (x) => x.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<at>').replace(/("pid":)\d+/g, '$1<pid>');
        const got = { run, row: pick(s.ledger()[0]), gh: s.gh().map((a) => a.map(stable)) };
        assert.deepEqual(got, EXPECT().recovery);
    } finally { s.done(); }
});

test('run in script mode: brief checks, the runner-as-base refusal, then one scripted commit', posix, () => {
    const s = sandbox();
    try {
        const origin = join(s.dir, 'origin.git');
        const seed = join(s.dir, 'seed');
        mkdirSync(join(seed, 'src'), { recursive: true });
        s.git(seed, 'init', '-q');
        writeFileSync(join(seed, 'src', 'a.js'), 'one\n');
        writeFileSync(join(seed, 'other.txt'), 'keep\n');
        s.git(seed, 'add', '-A');
        s.git(seed, 'commit', '-qm', 'base');
        s.git(s.dir, 'clone', '-q', '--bare', seed, origin);
        const repo = join(s.dir, 'code', 'r');
        s.git(s.dir, 'clone', '-q', origin, repo);
        writeFileSync(join(s.dir, 'imps', 'config.json'), JSON.stringify({ expectedModelFamilies: ['nemotron'] }));
        const brief = join(s.dir, 'brief.md');
        writeFileSync(brief, '---\nrepo: r\n---\nx\n');
        const noIssue = s.imp(['run', '--brief', brief]);
        writeFileSync(brief, '---\nrepo: r\nissue: 5\nmode: script\ntest: echo two >> src/a.js; echo j > junk.txt; echo k > other.txt; echo done\nallow: src/\ncommit: chore - regen\n---\nRegenerate.\n');
        const runner = s.imp(['run', '--brief', brief], { IMPS_RUNNER: repo });
        const run = s.imp(['run', '--brief', brief]);
        const row = s.ledger().at(-1);
        const { durationMs, ...metrics } = row.metrics;
        const got = {
            noIssue: { code: noIssue.code, message: noIssue.err.find((l) => l.startsWith('Error')) },
            runner: { code: runner.code, message: runner.err.find((l) => l.startsWith('Error')).replaceAll(s.dir, '<dir>') },
            run, metrics, servedCheck: row.servedCheck,
            log: s.git(row.worktree, 'log', '-1', '--format=%an%n%B'), files: s.git(row.worktree, 'show', '--name-only', '--format=', 'HEAD'), status: s.git(row.worktree, 'status', '--porcelain'),
        };
        assert.deepEqual(got, EXPECT().script);
        assert.deepEqual([row.scope.version, row.scope.paths], [1, ['src/']]);
    } finally { s.done(); }
});

// waitForChecks runs in a child with the fake gh on PATH; the 30 s poll sleep is stubbed and counted.
const WAIT_SCRIPT = `
let waits = [];
Atomics.wait = (a, i, v, ms) => { waits.push(ms); return 'timed-out'; };
const { waitForChecks } = await import(process.env.WAIT_FROM);
const cases = [
    ['unreadable', { GH_FAIL: 'nope' }, 3],
    ['not-json', { GH_OUT: 'soon' }, 3],
    ['none', { GH_OUT: '[]' }, 1],
    ['pending', { GH_OUT: '[{"name":"ci","state":"PENDING"}]' }, 2],
    ['red', { GH_OUT: '[{"name":"ci","state":"FAILURE"}]' }, 1],
    ['green', { GH_OUT: '[{"name":"ci","state":"SUCCESS"}]' }, undefined],
    ['green-once', { GH_OUT: '[{"name":"ci","state":"SUCCESS"}]' }, 1],
];
const out = {};
for (const [name, env, tries] of cases) {
    delete process.env.GH_FAIL;
    delete process.env.GH_OUT;
    Object.assign(process.env, env);
    waits = [];
    out[name] = { result: waitForChecks('https://github.com/o/r/pull/7', tries), waits };
}
console.log(JSON.stringify(out));
`;

test('waitForChecks: never green on unreadable, empty, pending or red; green needs two identical polls', posix, () => {
    const s = sandbox();
    try {
        const from = new URL('./imp-support.mjs', import.meta.url).href;
        const r = spawnSync(process.execPath, ['--input-type=module', '-e', WAIT_SCRIPT], { encoding: 'utf8', env: { ...s.env, WAIT_FROM: from } });
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(JSON.parse(r.stdout), {
            unreadable: { result: { green: false, reason: 'unreadable (nope)' }, waits: [] },
            'not-json': { result: { green: false, reason: 'unreadable' }, waits: [] },
            none: { result: { green: false, reason: 'has no checks yet' }, waits: [] },
            pending: { result: { green: false, reason: 'still running (ci)' }, waits: [30000] },
            red: { result: { green: false, reason: 'not green (ci:FAILURE)' }, waits: [] },
            green: { result: { green: true }, waits: [30000] },
            'green-once': { result: { green: false, reason: 'timed out' }, waits: [30000] },
        });
    } finally { s.done(); }
});
