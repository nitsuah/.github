import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLANNER_RUN, closeCheckout, evidence, openCheckout, plainAnswer, plannerAnswer, plannerOn, withEvidence } from './planner.mjs';

const git = (dir, ...args) => {
    const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', windowsHide: true });
    return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
};
const src = (f) => readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('plannerOn: on unless the config or the environment says no', () => {
    assert.equal(plannerOn({}, {}), true);
    assert.equal(plannerOn({ feedRunner: false }, {}), false);
    assert.equal(plannerOn({}, { IMPS_FEED_RUNNER: '0' }), false);
});

test('the planner can read and search, and nothing else', () => {
    assert.deepEqual(PLANNER_RUN.tools, ['Read', 'Glob', 'Grep']);
    assert.equal(PLANNER_RUN.permissionMode, 'default');
    for (const t of ['Edit', 'Write', 'Bash']) assert.ok(PLANNER_RUN.deny.includes(t), t);
});

test('plannerAnswer takes a finished run in a form the feeder reads, and nothing else', () => {
    const a = (finalText, end = 'success') => plannerAnswer({ end, finalText });
    for (const t of ['SLICE: x', '**ITEM:** 2', 'NONE: no', 'DONE: all there', 'VERDICT: ok', 'I looked.\n\nTITLE: feat: x']) assert.equal(a(t), t, t);
    assert.equal(a('I would start with the parser.'), null);
    assert.equal(a('SLICE: x', 'killed-max-turns'), null);
    assert.equal(a(''), null);
    assert.equal(plannerAnswer(), null);
});

test('evidence lists what the run read and found, without errors, and keeps the newest when it is too much', () => {
    const use = (id, name, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
    const res = (id, content, is_error) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });
    const root = 'C:\\plan\\fire';
    const t = [use('1', 'Read', { file_path: 'C:\\plan\\fire\\app\\a.js' }), res('1', [{ type: 'text', text: 'export const a = 1;' }]),
        use('2', 'Grep', { pattern: 'trend', path: 'C:\\plan\\fire\\app' }), res('2', 'C:\\plan\\fire\\app\\b.js:3: trend'),
        use('3', 'Read', { file_path: 'C:\\plan\\fire\\nope.js' }), res('3', 'File does not exist.', true), 'not json', '{"type":"result"}'].join('\n');
    assert.equal(evidence(t, root), '=== read app/a.js\nexport const a = 1;\n\n=== grep trend in app\napp\\b.js:3: trend');
    assert.equal(evidence(t, root, 60), '=== grep trend in app\napp\\b.js:3: trend');
    assert.equal(evidence('', root), '');
    assert.equal(withEvidence('p', ''), 'p');
    assert.match(withEvidence('p', '=== read a'), /^p\n\n# What a reader opened[\s\S]*=== read a$/);
});

test('plainAnswer asks again once, with settings that fit what went wrong, and then gives up', async () => {
    const run = async (answers, opts = {}) => {
        const calls = [];
        const chat = async (c) => { calls.push([c.maxTokens, c.effort, c.minutes]); return answers[calls.length - 1]; };
        try { return { text: await plainAnswer(chat, { prompt: 'p', maxTokens: 100, ...opts }), calls }; } catch (e) { return { error: e.message, calls }; }
    };
    const ok = { end: 'success', finalText: 'SLICE: x' }, empty = { end: 'success', finalText: '' }, cut = { end: 'length', finalText: 'SLI' };
    assert.deepEqual(await run([ok]), { text: 'SLICE: x', calls: [[100, null, 8]] });
    assert.deepEqual(await run([ok], { looked: true }), { text: 'SLICE: x', calls: [[100, 'low', 4]] });
    assert.deepEqual(await run([empty, ok], { looked: true }), { text: 'SLICE: x', calls: [[100, 'low', 4], [200, null, 8]] });
    assert.deepEqual(await run([cut, ok]), { text: 'SLICE: x', calls: [[100, null, 8], [200, 'low', 8]] });
    assert.deepEqual(await run([cut, empty]), { error: 'model call ended success with no text', calls: [[100, null, 8], [200, 'low', 8]] });
    assert.deepEqual(await run([empty, cut]), { error: 'model call ended length', calls: [[100, null, 8], [200, null, 8]] });
    assert.deepEqual(await run([{ end: 'chat-error', finalText: '' }]), { error: 'model call ended chat-error with no text', calls: [[100, null, 8]] });
});

test('openCheckout gives the newest default branch, replaces a stale one, and leaves the owner\'s checkout alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'planner-'));
    try {
        const remote = join(root, 'remote'), mine = join(root, 'mine'), dest = join(root, 'plan', 'r');
        mkdirSync(remote);
        const commit = (t) => { writeFileSync(join(remote, 'a.txt'), t); git(remote, 'add', '-A'); assert.equal(git(remote, 'commit', '-qm', t).code, 0); };
        git(remote, 'init', '-q', '-b', 'main');
        commit('one');
        assert.equal(git(root, 'clone', '-q', remote, mine).code, 0);
        writeFileSync(join(mine, 'a.txt'), 'my unsaved work');
        commit('two');
        assert.equal(openCheckout(mine, dest, git), dest);
        assert.equal(readFileSync(join(dest, 'a.txt'), 'utf8'), 'two');
        assert.equal(readFileSync(join(mine, 'a.txt'), 'utf8'), 'my unsaved work');
        commit('three');
        assert.equal(openCheckout(mine, dest, git), dest, 'a leftover from a killed pass is replaced');
        assert.equal(readFileSync(join(dest, 'a.txt'), 'utf8'), 'three');
        closeCheckout(mine, dest, git);
        assert.equal(existsSync(dest), false);
        assert.equal(git(mine, 'worktree', 'list').out.split('\n').length, 1);
        assert.equal(openCheckout(join(root, 'nowhere'), dest, git), null);
        rmSync(remote, { recursive: true, force: true });
        assert.equal(openCheckout(mine, dest, git), null, 'no fetch, no checkout: stale code would be planned from');
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('feed.mjs asks the runner first, falls back to one plain call, and always removes the checkout', () => {
    const f = src('./feed.mjs');
    const ask = f.slice(f.indexOf('const ask = async'), f.indexOf('const setAside'));
    assert.ok(ask.indexOf('await runClaude(') > 0 && ask.indexOf('await runClaude(') < ask.indexOf('plainAnswer('));
    assert.match(f, /finally \{\n\s+if \(s\.checkout\) closeCheckout\(/);
    assert.doesNotMatch(f, /askClaude|claudePlanner/);
});

test('a read-only run never gets the "finish and commit" nudges', () => {
    assert.match(src('./runner-claude.mjs'), /if \(guardEnabled && guardSettings && process\.env\.IMPS_PROGRESS_NUDGE !== '0'/);
});

test('a patient caller waits out the router failover, asks again after a failed call, and reports the call (#1113)', async () => {
    const run = async (answers, opts = {}) => {
        const calls = [];
        const chat = async (c) => { calls.push([c.maxTokens, c.effort, c.minutes]); return answers[calls.length - 1]; };
        try { return { text: await plainAnswer(chat, { prompt: 'prompt', maxTokens: 100, patient: true, ...opts }), calls }; } catch (e) { return { error: e.message, call: e.call, calls }; }
    };
    const ok = { end: 'success', finalText: 'SLICE: x' }, cut = { end: 'length', finalText: '', tokens: { output: 200 }, served: ['m'] };
    for (const end of ['timeout', 'chat-error', 'http-502']) assert.deepEqual(await run([{ end, finalText: 'err' }, ok], { looked: true }), { text: 'SLICE: x', calls: [[100, 'low', 7], [100, 'low', 7]] });
    assert.deepEqual(await run([cut, cut, ok]), { text: 'SLICE: x', calls: [[100, null, 8], [200, 'low', 8], [200, 'none', 8]] });
    assert.equal((await run([{ end: 'http-400', finalText: 'bad request' }])).calls.length, 1);
    const failed = await run([{ end: 'timeout', finalText: 'AbortError' }, { end: 'chat-error', finalText: `E${'z'.repeat(500)}` }]);
    assert.equal(failed.error, 'model call ended chat-error', 'the message carries no router text: callers may post it');
    const { seconds, detail, ...call } = failed.call;
    assert.deepEqual(call, { end: 'chat-error', asks: 2, promptChars: 6, maxTokens: 100, effort: null, minutes: 8, outputTokens: undefined, served: undefined });
    assert.equal(detail.length, 200);
    assert.equal(seconds, 0);
});
