import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PLANNER_DEFAULTS, afterCall, askClaude, planEnv, plannerReady } from './planner.mjs';

const now = Date.parse('2026-12-03T20:00:00Z');
const on = { claudePlanner: true };

test('plannerReady: opt-in, capped per day, off for a while after a failure', () => {
    assert.equal(plannerReady({}, {}, now, {}), null);
    assert.deepEqual(plannerReady(on, {}, now, {}), PLANNER_DEFAULTS);
    assert.equal(plannerReady(on, {}, now, { IMPS_CLAUDE_PLANNER: '0' }), null);
    assert.equal(plannerReady({ claudePlanner: { callsPerDay: 2 } }, { day: '2026-12-03', calls: 2 }, now, {}), null);
    assert.equal(plannerReady({ claudePlanner: { callsPerDay: 2 } }, { day: '2026-12-02', calls: 2 }, now, {}).callsPerDay, 2, 'a new day');
    assert.equal(plannerReady(on, { offUntil: '2026-12-03T21:00:00Z' }, now, {}), null);
    assert.ok(plannerReady(on, { offUntil: '2026-12-03T19:00:00Z' }, now, {}));
    assert.equal(plannerReady({ claudePlanner: { model: 'claude-opus-5-5' } }, {}, now, {}).model, 'claude-opus-5-5');
});

test('afterCall counts the call, and a limit or login failure waits longer than a crash', () => {
    assert.deepEqual(afterCall({ day: '2026-12-03', calls: 3 }, { ok: true }, now), { day: '2026-12-03', calls: 4 });
    assert.deepEqual(afterCall({ day: '2026-12-02', calls: 9 }, { ok: true }, now), { day: '2026-12-03', calls: 1 });
    const off = (why) => (Date.parse(afterCall({}, { ok: false, why }, now).offUntil) - now) / 3600_000;
    for (const why of ['Failed to authenticate: OAuth session expired and could not be refreshed', "You've hit your weekly limit", 'Please run /login']) assert.equal(off(why), 3, why);
    assert.equal(off('no answer in 6 min'), 0.5);
});

test('planEnv removes only the router address and key', () => {
    assert.deepEqual(planEnv({ PATH: 'p', HOME: 'h', ANTHROPIC_BASE_URL: 'u', ANTHROPIC_API_KEY: 'k' }), { PATH: 'p', HOME: 'h' });
});

function fake({ out = '', err = '', code = 0, error = null, hang = false }) {
    const seen = {};
    const spawnFn = (bin, args, opts) => {
        const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: Object.assign(new EventEmitter(), { end: (t) => { seen.prompt = t; } }), kill: () => { seen.killed = true; } });
        Object.assign(seen, { args, opts });
        if (!hang) setImmediate(() => { if (error) c.emit('error', error); else { c.stdout.emit('data', out); c.stderr.emit('data', err); c.emit('close', code); } });
        return c;
    };
    return { seen, ask: (over = {}) => askClaude({ prompt: 'plan', model: 'm', bin: 'claude', env: { PATH: 'p', ANTHROPIC_API_KEY: 'k' }, cwd: '.', spawnFn, ...over }) };
}

test('askClaude returns the text, passes the prompt on stdin, and gives the model no tools', async () => {
    const f = fake({ out: JSON.stringify({ result: 'SLICE: x', is_error: false }) });
    assert.deepEqual(await f.ask(), { ok: true, text: 'SLICE: x' });
    assert.equal(f.seen.prompt, 'plan');
    assert.equal(f.seen.args[f.seen.args.indexOf('--tools') + 1], '');
    assert.equal(f.seen.args[f.seen.args.indexOf('--setting-sources') + 1], 'project');
    assert.deepEqual(f.seen.opts.env, { PATH: 'p' });
});

test('askClaude never rejects: every failure is an answer the caller falls back on', async () => {
    const why = async (o, over) => { const r = await fake(o).ask(over); assert.equal(r.ok, false); return r.why; };
    assert.match(await why({ code: 1, out: JSON.stringify({ is_error: true, result: 'OAuth session expired' }) }), /OAuth session expired/);
    assert.match(await why({ code: 0, out: 'not json' }), /not json/);
    assert.match(await why({ code: 0, out: JSON.stringify({ result: '' }) }), /result/);
    assert.match(await why({ code: 3 }), /exit 3/);
    assert.match(await why({ code: 1, err: 'error: unknown option' }), /unknown option/);
    assert.match(await why({ error: new Error('ENOENT') }), /ENOENT/);
    assert.match(await why({}, { bin: null }), /not found/);
    assert.match(await why({}, { spawnFn: () => { throw new Error('EPERM'); } }), /EPERM/);
    const hung = fake({ hang: true });
    assert.match((await hung.ask({ minutes: 0.0005 })).why, /no answer/);
    assert.equal(hung.seen.killed, true);
});

test('feed.mjs asks Claude first and goes on to 9router whenever there is no answer', () => {
    const src = readFileSync(new URL('./feed.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const ask = src.slice(src.indexOf('const ask = async'), src.indexOf('const setAside'));
    assert.ok(ask.indexOf('askClaude(') > 0 && ask.indexOf('askClaude(') < ask.indexOf('await chat('));
    assert.match(ask, /if \(r\.ok\) \{[^}]*return r\.text;/);
});
