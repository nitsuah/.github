import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STOP_TITLE, main, stopAuthors, stopFile, stopState } from './fleet-stop.mjs';
import { mergePr } from './merge.mjs';

const home = () => mkdtempSync(join(tmpdir(), 'imps-stop-'));
const issue = (over = {}) => ({ number: 9, title: STOP_TITLE, user: { login: 'nitsuah' }, ...over });
const gh = (list, calls = []) => (args) => { calls.push(args); return { code: 0, out: JSON.stringify(list), err: '' }; };
const down = () => ({ code: 1, out: '', err: 'HTTP 502' });
const state = (run, over = {}) => stopState({ run, env: { IMPS_HOME: home() }, config: {}, ...over });

test('only an open issue with the stop title by a trusted author stops the fleet', () => {
    assert.equal(state(gh([])).stopped, false);
    assert.deepEqual(state(gh([issue()])), { stopped: true, source: 'github', why: 'nitsuah/.github#9 is open' });
    assert.equal(state(gh([issue({ title: '  Imps  Fleet STOP ' })])).stopped, true);
    assert.equal(state(gh([issue({ user: { login: 'stranger' } })])).stopped, false);
    assert.equal(state(gh([issue({ title: 'why did the imps fleet stop?' })])).stopped, false);
    assert.equal(state(gh([issue({ pull_request: {} })])).stopped, false);
});

test('the lookup asks GitHub for the trusted author only, so other people\'s issues cannot bury the stop', () => {
    const calls = [];
    state(gh([], calls));
    assert.deepEqual(calls, [['api', 'repos/nitsuah/.github/issues?state=open&creator=nitsuah&per_page=100&page=1']]);
    assert.deepEqual(stopAuthors({ stopAuthors: ['Helper'] }), ['nitsuah', 'helper']);
    // Briefs may trust more logins (IMPS_BRIEF_AUTHORS); that does not let them stop or resume the fleet.
    assert.equal(state(gh([issue({ user: { login: 'brief-bot' } })]), { env: { IMPS_HOME: home(), IMPS_BRIEF_AUTHORS: 'brief-bot' } }).stopped, false);
});

test('GitHub that cannot be read counts as stopped', () => {
    assert.equal(state(down).source, 'unreadable');
    assert.equal(state(() => ({ code: 0, out: 'main', err: '' })).source, 'unreadable');
    assert.equal(state(() => ({ code: 0, out: '{"message":"Not Found"}', err: '' })).source, 'unreadable');
});

test('the local stop needs no GitHub', () => {
    const env = { IMPS_HOME: home() };
    const never = () => { throw new Error('asked GitHub'); };
    assert.equal(stopState({ run: never, env: { ...env, IMPS_STOP: '1' }, config: {} }).source, 'local');
    writeFileSync(stopFile(env), 'x');
    assert.equal(stopState({ run: never, env, config: {} }).source, 'local');
});

test('a recent "running" answer is reused by entry points only, and a fresh read sees the new stop', () => {
    const env = { IMPS_HOME: home() };
    const calls = [];
    const now = Date.now();
    assert.equal(stopState({ run: gh([], calls), env, config: {}, fresh: false, now }).stopped, false);
    assert.equal(stopState({ run: gh([issue()], calls), env, config: {}, fresh: false, now: now + 30_000 }).stopped, false);
    assert.equal(calls.length, 1);
    assert.equal(stopState({ run: gh([issue()], calls), env, config: {}, now: now + 30_000 }).stopped, true);
    assert.equal(stopState({ run: gh([issue()], calls), env, config: {}, fresh: false, now: now + 61_000 }).stopped, true);
});

test('a stop holds every merge, and so does an unreadable stop', () => {
    for (const answer of [{ code: 0, out: JSON.stringify([issue()]) }, { code: 1, out: '', err: 'down' }]) {
        const calls = [];
        const r = mergePr({ run: (a) => { calls.push(a); return answer; }, repo: 'o/r', pr: 1, headSha: 'a', body: 'b', config: {}, env: { IMPS_HOME: home() } });
        assert.equal(r.held, true);
        assert.match(r.err, /^fleet stopped/);
        assert.equal(calls.length, 1); // no label, no merge
    }
});

test('CLI: status, on, off and the local switch', () => {
    const env = { IMPS_HOME: home() };
    const lines = [];
    const calls = [];
    let open = [];
    const run = (a) => {
        calls.push(a);
        if (a[1] === 'user') return { code: 0, out: 'nitsuah\n' };
        if (a[1] === 'create') { open = [issue()]; return { code: 0, out: 'https://github.com/nitsuah/.github/issues/9' }; }
        if (a[1] === 'close') { open = []; return { code: 0, out: '' }; }
        return { code: 0, out: JSON.stringify(open) };
    };
    const cli = (...argv) => main(argv, { run, env, config: {}, print: (l) => lines.push(l) });
    assert.equal(cli('status'), 0);
    assert.equal(cli('on', 'bad', 'release'), 0);
    assert.deepEqual(calls.find((c) => c[1] === 'create'), ['issue', 'create', '-R', 'nitsuah/.github', '--title', STOP_TITLE, '--body', 'bad release']);
    assert.equal(cli('status'), 3);
    assert.equal(cli('off'), 0);
    assert.equal(cli('status'), 0);
    assert.equal(cli('local', 'on'), 0);
    assert.ok(existsSync(stopFile(env)));
    assert.equal(cli('status'), 3);
    assert.equal(cli('local', 'off'), 0);
    assert.equal(cli('nonsense'), 2);
});

test('CLI: a login that cannot stop the fleet is told so instead of opening an issue that does nothing', () => {
    const calls = [];
    const run = (a) => { calls.push(a); return { code: 0, out: 'stranger\n' }; };
    assert.equal(main(['on'], { run, env: { IMPS_HOME: home() }, config: {}, print: () => {} }), 1);
    assert.equal(calls.length, 1);
});

test('`imps stop: NAME` stops that machine only, and the fleet stop still wins', () => {
    const list = [{ number: 5, title: 'Imps stop:  desk-1', user: { login: 'nitsuah' } }];
    const ask = (machine, issues = list) => stopState({ run: () => ({ code: 0, out: JSON.stringify(issues) }), env: { IMPS_HOME: mkdtempSync(join(tmpdir(), 'imps-stop-')) }, config: { machine } });
    assert.deepEqual([ask('desk-1').stopped, ask('desk-1').source], [true, 'machine']);
    assert.equal(ask('desk-2').stopped, false);
    assert.equal(ask('desk-1', [...list, { number: 6, title: STOP_TITLE, user: { login: 'nitsuah' } }]).source, 'github');
    assert.equal(ask('desk-1', [{ ...list[0], user: { login: 'stranger' } }]).stopped, false);
});

test('on and off with --machine open and close only that machine\'s issue', () => {
    const calls = [];
    const open = [{ number: 5, title: 'imps stop: desk-1', user: { login: 'nitsuah' } }, { number: 6, title: STOP_TITLE, user: { login: 'nitsuah' } }];
    const run = (args) => { calls.push(args); return { code: 0, out: args[1] === 'user' ? 'nitsuah' : args[0] === 'api' ? JSON.stringify(open) : 'url' }; };
    const cli = (...argv) => main(argv, { run, env: { IMPS_HOME: mkdtempSync(join(tmpdir(), 'imps-stop-')) }, config: {}, print: () => {} });
    assert.equal(cli('on', '--machine', 'desk-1', 'need', 'the', 'PC'), 0);
    assert.deepEqual(calls.at(-1).slice(-4), ['--title', 'imps stop: desk-1', '--body', 'need the PC']);
    assert.equal(cli('off', '--machine', 'DESK-1'), 0);
    assert.deepEqual(calls.filter((c) => c[1] === 'close').map((c) => c[2]), ['5']);
    assert.equal(cli('on', '--machine'), 2);
});
