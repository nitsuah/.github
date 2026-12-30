import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jobModel, machineConfig, machineContext, machineModel, maxOnlyRefusal, reviewModelFor, runModel, withFallback } from './job-model.mjs';
import { pinnedModelEnv } from './model-pin.mjs';
import { cliTransportEnv } from './router-config.mjs';

const src = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const answers = (byModel) => {
    const calls = [];
    const chat = withFallback(async (opts) => { calls.push(opts); return { attempts: 1, finalText: '', ...byModel[opts.model] }; }, { reviewModel: 'desk' });
    return { calls, chat };
};

test('a job asks for MAX unless config.json names a model', () => {
    assert.equal(jobModel('review', {}), 'MAX');
    assert.equal(jobModel('review', { briefModel: 'desktop/flint' }), 'MAX');
    assert.equal(jobModel('brief', { briefModel: 'desktop/flint-1.1:latest' }), 'desktop/flint-1.1:latest');
    for (const bad of ['', 'x; y', 7, null, ['a']]) assert.equal(jobModel('review', { reviewModel: bad }), 'MAX');
});

test('a private repo is reviewed on MAX whatever config.json names', () => {
    const config = { reviewModel: 'free/model' };
    assert.equal(reviewModelFor('nitsuah/security-program', config), 'MAX');
    assert.equal(reviewModelFor('nitsuah/fire', config), 'free/model');
    assert.equal(reviewModelFor('nitsuah/fire', {}), 'MAX');
});

test('MAX, and a model given by hand, are asked as before', async () => {
    for (const model of ['MAX', 'by-hand']) {
        const { calls, chat } = answers({ [model]: { end: 'http-502' } });
        assert.equal((await chat({ model, minutes: 8 })).end, 'http-502');
        assert.deepEqual(calls, [{ model, minutes: 8 }]);
    }
});

test('a desktop that answers is asked once, with half the time', async () => {
    const { calls, chat } = answers({ desk: { end: 'success', finalText: 'ok' } });
    assert.equal((await chat({ model: 'desk', minutes: 8 })).finalText, 'ok');
    assert.deepEqual(calls.map((c) => [c.model, c.tries, c.timeoutMs]), [['desk', 1, 240_000]]);
});

test('MAX answers when the desktop is down, times out or says nothing', async () => {
    for (const end of ['http-502', 'timeout', 'chat-error', 'success']) {
        const { calls, chat } = answers({ desk: { end }, MAX: { end: 'success', finalText: 'from MAX' } });
        const r = await chat({ model: 'desk', minutes: 8 });
        assert.deepEqual([r.finalText, r.fellBackFrom, r.attempts, calls.length], ['from MAX', 'desk', 2, 2], end);
        assert.equal(calls[1].tries, undefined);
    }
});

test('an answer cut off by the token limit goes back to the caller', async () => {
    const { calls, chat } = answers({ desk: { end: 'length', finalText: 'half' } });
    assert.equal((await chat({ model: 'desk' })).end, 'length');
    assert.equal(calls.length, 1);
});

test('reviews and briefs use their setting; anything that writes code stays on MAX', () => {
    for (const f of ['./review.mjs', './bugbot-review.mjs']) assert.match(src(f), /reviewModelFor\((pr\.)?slug\)/, f);
    assert.doesNotMatch(src('./imp.mjs'), /'review\.mjs'\), id, '--model'/); // MAX passed by hand would hide the setting
    for (const f of ['./bugbot.mjs', './bugbot-threads.mjs', './risk-ack.mjs']) { assert.match(src(f), /DEFAULT_MODEL/, f); assert.doesNotMatch(src(f), /jobModel|reviewModelFor/, f); }
    for (const f of ['./feed.mjs', './groom/groom-lib.mjs']) assert.match(src(f), /jobModel\('brief'/, f);
    assert.match(src('./bugbot-fixrun.mjs'), /const ask = \{ model: DEFAULT_MODEL,/);
    for (const f of ['./imp.mjs', './imp-gate.mjs', './fix.mjs']) assert.doesNotMatch(src(f), /jobModel/, f);
});

test('the machine model is IMPS_MODEL, else config.json "model", else MAX', () => {
    assert.equal(machineModel({}, {}), 'MAX');
    assert.equal(machineModel({ model: 'qwen3-coder:30b' }, {}), 'qwen3-coder:30b');
    assert.equal(machineModel({ model: 'a' }, { IMPS_MODEL: 'b' }), 'b');
    for (const bad of ['', 'x; y', 7, null]) assert.equal(machineModel({ model: bad }, { IMPS_MODEL: bad }), 'MAX');
    assert.equal(jobModel('review', { model: 'local' }, {}), 'local');
    assert.equal(jobModel('review', { model: 'local', reviewModel: 'desk' }, {}), 'desk');
});

test('a machine whose model is not MAX refuses security-program', () => {
    const local = { model: 'qwen3:32b' };
    for (const repo of ['security-program', 'nitsuah/security-program', 'nitsuah/Security-Program']) {
        assert.match(maxOnlyRefusal(repo, local, {}), /MAX-only.*qwen3:32b/);
        assert.equal(maxOnlyRefusal(repo, {}, {}), null);
        assert.equal(maxOnlyRefusal(repo, { model: 'MAX' }, {}), null);
    }
    assert.equal(maxOnlyRefusal('nitsuah/fire', local, {}), null);
});

test('pick, run, fix, review, bugbot, risk-ack, follow-up, feed and groom ask before touching a repo', () => {
    for (const f of ['dispatch-pick', 'imp-support', 'fix', 'review', 'bugbot', 'risk-ack', 'followup', 'feed', 'groom/groom'])
        assert.match(src(`./${f}.mjs`), /maxOnlyRefusal\([\w.]+\)/, f);
});

test('a run for security-program stops on a local-model machine', () => {
    const run = (env) => spawnSync(process.execPath, ['--input-type=module', '-e',
        `import { validateBrief } from ${JSON.stringify(new URL('./imp-support.mjs', import.meta.url).href)}; validateBrief({ repo: 'security-program', issue: 1 });`],
    { encoding: 'utf8', env: { ...process.env, IMPS_HOME: mkdtempSync(join(tmpdir(), 'imps-')), ...env } });
    assert.match(run({ IMPS_MODEL: 'local' }).stderr, /MAX-only/);
    assert.equal(run({ IMPS_MODEL: '' }).status, 0);
});

test('a local-model machine asks for its own model and no other', () => {
    const local = { model: 'qwen3:32b' };
    assert.equal(runModel('MAX', local, {}), 'qwen3:32b');
    assert.equal(runModel('vendor/x', {}, {}), 'vendor/x');
    assert.equal(runModel(undefined, {}, {}), 'MAX');
    assert.equal(machineConfig(local, {}).pinModels, false);
    assert.deepEqual(machineConfig({ a: 1 }, {}), { a: 1 });
    assert.equal(pinnedModelEnv({}, 'qwen3:32b', true).ANTHROPIC_DEFAULT_HAIKU_MODEL, 'qwen3:32b');
    assert.deepEqual(pinnedModelEnv({}, 'MAX', false), {});
    assert.equal(machineContext({ modelContext: 32768 }), 32768);
    for (const bad of [0, -1, 1.5, '32768', undefined]) assert.equal(machineContext({ modelContext: bad }), null);
    assert.equal(cliTransportEnv({}, 32768).CLAUDE_CODE_MAX_CONTEXT_TOKENS, '32768');
    assert.equal(cliTransportEnv({ IMPS_CLI_CONTEXT_TOKENS: '9000' }, 32768).CLAUDE_CODE_MAX_CONTEXT_TOKENS, '9000');
    assert.equal(cliTransportEnv({}).CLAUDE_CODE_MAX_CONTEXT_TOKENS, '120000');
});

test('with a model in config.json every entry point asks for it: args, pool, chat, probes, CLI env', async () => {
    const home = mkdtempSync(join(tmpdir(), 'imps-'));
    writeFileSync(join(home, 'config.json'), JSON.stringify({ model: 'local-m', modelContext: 32768 }));
    const url = (f) => JSON.stringify(new URL(f, import.meta.url).href);
    const code = `
        const asked = [];
        const fetchImpl = async (u, init) => { if (init?.body) asked.push(JSON.parse(init.body).model); return new Response('{}', { status: 500 }); };
        const { chat } = await import(${url('./chat.mjs')});
        const { routerHealth } = await import(${url('./circuit.mjs')});
        const { probeServedModel } = await import(${url('./served-model.mjs')});
        const { DEFAULT_MODEL } = await import(${url('./job-model.mjs')});
        const { MODEL_POOL } = await import(${url('./runner.mjs')});
        const { cleanEnv } = await import(${url('./runner-claude.mjs')});
        const { o } = await import(${url('./imp-args.mjs')});
        const { buildBugbotReview } = await import(${url('./bugbot-lib.mjs')});
        await chat({ prompt: 'x', fetchImpl, tries: 1, baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k' });
        await routerHealth({ baseUrl: 'http://127.0.0.1:1/v1', key: 'k', fetchImpl });
        await probeServedModel({ baseUrl: 'http://127.0.0.1:1/v1', key: 'k', fetchImpl });
        const review = JSON.stringify(buildBugbotReview({ verdict: 'approve', findings: [] }, { headSha: 'abc' }));
        console.log(JSON.stringify({ fallback: DEFAULT_MODEL, asked, pool: MODEL_POOL.fallback, arg: o.model, window: cleanEnv({}, {}).CLAUDE_CODE_MAX_CONTEXT_TOKENS, max: /\\bMAX\\b/.test(review) }));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: { ...process.env, IMPS_HOME: home, IMPS_MODEL: '' } });
    const got = JSON.parse(r.stdout.trim().split('\n').pop() || 'null');
    assert.deepEqual(got, { fallback: 'local-m', asked: ['local-m', 'local-m', 'local-m'], pool: ['local-m'], arg: 'local-m', window: '32768', max: false }, r.stderr);
});
