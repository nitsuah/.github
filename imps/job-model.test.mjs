import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { jobModel, reviewModelFor, withFallback } from './job-model.mjs';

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
    assert.match(src('./bugbot-fixrun.mjs'), /chat\(\{ model: DEFAULT_MODEL,/);
    for (const f of ['./imp.mjs', './imp-gate.mjs', './fix.mjs']) assert.doesNotMatch(src(f), /jobModel/, f);
});
