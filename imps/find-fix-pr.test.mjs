import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findAttempts, findOpenFixPrs, main } from './find-fix-pr.mjs';

const NOW = Date.parse('2026-12-25T12:00:00Z');
const HOUR = 3600_000;
const WF = '.github/workflows/visual-docs.yml';
const REPO = 'nitsuah/kryptos';
const ago = (h) => new Date(NOW - h * HOUR).toISOString();
const pr = (number, path, over = {}) => ({
    number, url: `u${number}`, headRefName: `fix/${number}`, title: `fix ${number}`, state: 'OPEN',
    createdAt: ago(1), isCrossRepository: false, files: [{ path }], author: { login: 'nitsuah', is_bot: false }, ...over,
});
const ok = (v) => ({ code: 0, out: JSON.stringify(v), err: '' });
const fail = (err = 'boom') => ({ code: 1, out: '', err });

/** Fake gh keyed by "pr list open", "pr view", "pr close", ... A key with no answer is a gh error. Records every call. */
function fakeGh(answers) {
    const calls = [];
    const run = (args) => {
        calls.push(args);
        const key = args[0] === 'pr' && args[1] === 'list' ? `pr list ${args[args.indexOf('--state') + 1]}` : args.slice(0, 2).join(' ');
        const a = answers[key];
        if (!a) return fail(`no answer for ${key}`);
        return typeof a === 'function' ? a(args) : a;
    };
    return { run, calls, closes: () => calls.filter((a) => a[1] === 'close') };
}

function cli(argv, run, now = NOW) {
    const lines = [];
    const code = main(argv, { run, print: (l) => lines.push(l), now });
    return { code, lines };
}

test('finds same-repository PRs that change the workflow, newest first', () => {
    const prs = [pr(1, WF), pr(2, 'src/a.js'), pr(3, WF), pr(4, WF, { isCrossRepository: true }), pr(5, 'docs/visual-docs.yml')];
    assert.deepEqual(findOpenFixPrs(prs, 'visual-docs.yml').map((p) => p.number), [3, 1]);
    assert.deepEqual(findOpenFixPrs(prs, WF).map((p) => p.number), [3, 1]);
    assert.deepEqual(findOpenFixPrs(prs, 'ci.yml'), []);
});

test('attempts: fix-titled or fix-branched, same repository, touching the workflow, last 24 h, any state', () => {
    const prs = [
        pr(1, WF, { state: 'CLOSED' }),
        pr(2, WF, { state: 'MERGED', title: 'Fix visual docs', headRefName: 'docs/x' }),
        pr(3, WF, { title: 'docs: tidy', headRefName: 'worktree-fix+x' }),
        pr(4, WF, { title: 'add fix later', headRefName: 'docs/y' }),
        pr(5, WF, { isCrossRepository: true }),
        pr(6, WF, { createdAt: ago(25) }),
        pr(7, 'src/a.js'),
    ];
    assert.deepEqual(findAttempts(prs, 'visual-docs.yml', NOW).map((p) => p.number), [3, 2, 1]);
});

test('a human PR that touches the workflow is not a push target', () => {
    const open = [pr(2, WF, { title: 'Tidy the visual docs job', headRefName: 'tidy' })];
    const g = fakeGh({ 'pr list open': ok(open), 'pr list all': ok([]) });
    assert.deepEqual(cli([REPO, 'visual-docs.yml'], g.run), { code: 3, lines: [] });
});

test('exit 0 lists what to push to and does not count attempts', () => {
    const open = [pr(1, WF), pr(2, 'src/a.js'), pr(3, WF)];
    const g = fakeGh({ 'pr list open': ok(open) });
    assert.deepEqual(cli([REPO, 'visual-docs.yml'], g.run), { code: 0, lines: ['#3 fix/3 u3', '#1 fix/1 u1'] });
    assert.equal(g.calls.length, 1);
});

test('exit 3 with exactly 2 attempts in 24 h and none open: open one', () => {
    const all = [pr(1, WF, { state: 'CLOSED', createdAt: ago(1) }), pr(2, WF, { state: 'MERGED', createdAt: ago(23) })];
    const g = fakeGh({ 'pr list open': ok([]), 'pr list all': ok(all) });
    assert.deepEqual(cli([REPO, 'visual-docs.yml'], g.run), { code: 3, lines: [] });
});

test('exit 4 with exactly 3 attempts in 24 h and none open: stop, print the attempts', () => {
    const all = [pr(1, WF, { state: 'CLOSED', createdAt: ago(1) }), pr(2, WF, { state: 'MERGED', createdAt: ago(2) }), pr(3, WF, { state: 'CLOSED', createdAt: ago(3) }), pr(4, WF, { createdAt: ago(25) })];
    const g = fakeGh({ 'pr list open': ok([]), 'pr list all': ok(all) });
    const r = cli([REPO, 'visual-docs.yml'], g.run);
    assert.equal(r.code, 4);
    assert.deepEqual(r.lines, [
        '3 fix attempts in the last 24 h and none open: stop',
        '#3 CLOSED fix/3 u3', '#2 MERGED fix/2 u2', '#1 CLOSED fix/1 u1',
    ]);
});

test('the attempt query asks for every state, 100 PRs', () => {
    const g = fakeGh({ 'pr list open': ok([]), 'pr list all': ok([]) });
    cli([REPO, 'visual-docs.yml'], g.run);
    assert.deepEqual(g.calls[1].slice(0, 8), ['pr', 'list', '-R', REPO, '--state', 'all', '--limit', '100']);
});

test('gh error listing open PRs: exit 1, nothing opened', () => {
    const r = cli([REPO, 'visual-docs.yml'], fakeGh({ 'pr list open': fail('rate limited') }).run);
    assert.equal(r.code, 1);
    assert.match(r.lines[0], /could not list open PRs: rate limited/);
});

test('gh error or unreadable data listing attempts: exit 1, never 3 or 4', () => {
    assert.equal(cli([REPO, 'visual-docs.yml'], fakeGh({ 'pr list open': ok([]), 'pr list all': fail('timeout') }).run).code, 1);
    assert.equal(cli([REPO, 'visual-docs.yml'], fakeGh({ 'pr list open': ok([]), 'pr list all': { code: 0, out: 'x', err: '' } }).run).code, 1);
    const noDate = [pr(1, WF, { createdAt: undefined })];
    const r = cli([REPO, 'visual-docs.yml'], fakeGh({ 'pr list open': ok([]), 'pr list all': ok(noDate) }).run);
    assert.equal(r.code, 1);
    assert.match(r.lines[0], /no createdAt on #1/);
});

test('usage: exit 2', () => {
    const g = fakeGh({});
    assert.equal(cli([REPO], g.run).code, 2);
    assert.equal(cli([REPO, 'ci.txt'], g.run).code, 2);
    assert.equal(cli(['nope', 'visual-docs.yml'], g.run).code, 2);
    assert.equal(g.calls.length, 0);
});

// Superseded: merged PR 10, default branch main, its workflow run green after the merge.
const MERGED_AT = '2026-12-25T11:00:00Z';
const baseAnswers = (over = {}) => ({
    'pr view': ok({ number: 10, state: 'MERGED', mergedAt: MERGED_AT, url: 'm10' }),
    'repo view': ok({ defaultBranchRef: { name: 'main' } }),
    'run list': ok([{ conclusion: 'success', createdAt: '2026-12-25T11:30:00Z', url: 'r' }]),
    'pr list open': ok([
        pr(4, WF, { files: [{ path: WF }, { path: 'src/x.js' }] }),
        pr(5, WF),
        pr(6, WF, { title: 'docs: tidy', headRefName: 'docs/tidy' }),
        pr(7, WF, { files: [{ path: WF }, { path: 'docs/readme.md' }] }),
        pr(8, WF, { author: { login: 'github-actions', is_bot: true } }),
        pr(9, WF, { author: { login: 'renovate[bot]', is_bot: false } }),
        pr(12, WF),
    ]),
    ...over,
});
const LISTING = ['keep #9: bot author', 'keep #8: bot author', 'close #7 u7', 'close #5 u5', 'keep #4: changes src/x.js'];

test('superseded listing: lists candidates older than the merged PR and closes nothing', () => {
    const g = fakeGh(baseAnswers());
    assert.deepEqual(cli([REPO, 'visual-docs.yml', '--superseded', '10'], g.run), { code: 0, lines: LISTING });
    assert.equal(g.closes().length, 0);
});

test('superseded --close: closes only the eligible PRs, with a comment naming the merged PR, no branch deletion', () => {
    const g = fakeGh(baseAnswers({ 'pr close': ok({}) }));
    const r = cli([REPO, 'visual-docs.yml', '--superseded', '10', '--close'], g.run);
    assert.deepEqual(r, { code: 0, lines: [...LISTING, 'closed #7', 'closed #5'] });
    const closes = g.closes();
    assert.deepEqual(closes.map((a) => a[2]), ['7', '5']);
    for (const a of closes) {
        assert.equal(a[a.indexOf('--comment') + 1].includes('#10'), true);
        assert.equal(a.includes('--delete-branch'), false);
    }
});

test('superseded: each gate failing closes nothing and exits 1', () => {
    const gates = {
        'merged PR is still open': baseAnswers({ 'pr view': ok({ number: 10, state: 'OPEN', mergedAt: null, url: 'm10' }) }),
        'PR view error': baseAnswers({ 'pr view': fail('not found') }),
        'latest run failed': baseAnswers({ 'run list': ok([{ conclusion: 'failure', createdAt: '2026-12-25T11:30:00Z', url: 'r' }]) }),
        'green run before the merge': baseAnswers({ 'run list': ok([{ conclusion: 'success', createdAt: '2026-12-25T10:30:00Z', url: 'r' }]) }),
        'no completed run': baseAnswers({ 'run list': ok([]) }),
        'run list error': baseAnswers({ 'run list': fail('rate limited') }),
        'default branch error': baseAnswers({ 'repo view': fail('nope') }),
    };
    for (const [name, answers] of Object.entries(gates)) {
        const g = fakeGh(answers);
        const r = cli([REPO, 'visual-docs.yml', '--superseded', '10', '--close'], g.run);
        assert.equal(r.code, 1, name);
        assert.equal(g.closes().length, 0, name);
    }
});

test('superseded --close: an unreadable candidate blocks every close', () => {
    const noAuthor = baseAnswers({ 'pr close': ok({}), 'pr list open': ok([pr(5, WF), pr(7, WF, { author: undefined })]) });
    const g = fakeGh(noAuthor);
    const r = cli([REPO, 'visual-docs.yml', '--superseded', '10', '--close'], g.run);
    assert.equal(r.code, 1);
    assert.match(r.lines[0], /closed nothing: cannot read author of #7/);
    assert.equal(g.closes().length, 0);

    const noFiles = baseAnswers({ 'pr close': ok({}), 'pr list open': ok([pr(5, WF), pr(7, WF, { files: [{}] })]) });
    const g2 = fakeGh(noFiles);
    assert.equal(cli([REPO, 'visual-docs.yml', '--superseded', '10', '--close'], g2.run).code, 1);
    assert.equal(g2.closes().length, 0);
});

test('superseded --close: a failed close stops and exits 1', () => {
    const g = fakeGh(baseAnswers({ 'pr close': fail('forbidden') }));
    const r = cli([REPO, 'visual-docs.yml', '--superseded', '10', '--close'], g.run);
    assert.equal(r.code, 1);
    assert.equal(g.closes().length, 1);
    assert.match(r.lines.at(-1), /could not close #7: forbidden/);
});

test('superseded usage: exit 2 and no gh calls', () => {
    const bad = [['--superseded'], ['--superseded', '0'], ['--superseded', 'abc'], ['--superseded', '10', '--close', 'x'], ['--close'], ['--superseded', '10', '--force']];
    for (const rest of bad) {
        const g = fakeGh({});
        assert.equal(cli([REPO, 'visual-docs.yml', ...rest], g.run).code, 2, rest.join(' '));
        assert.equal(g.calls.length, 0, rest.join(' '));
    }
});

test('the imp skill tells agents to look before opening a fix PR, what exit 4 means, and when to supersede', () => {
    const skill = readFileSync(new URL('../skills/imp/SKILL.md', import.meta.url), 'utf8');
    assert.match(skill, /find-fix-pr\.mjs <owner\/repo> <workflow\.yml>/);
    assert.match(skill, /Exit 4: open none; label the tracking issue `imp:needs-brief`/);
    assert.match(skill, /^- .*--superseded <merged PR number>.*--close.*$/m);
});
