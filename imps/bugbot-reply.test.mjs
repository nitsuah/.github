import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DECLINED, askForFix, parseProblem, parseReply, saveRejected } from './bugbot-reply.mjs';
import { routerFailed } from './bugbot-fixrun.mjs';

const pr = { url: 'https://github.com/o/r/pull/7', slug: 'o/r', number: 7, headSha: 'abc' };
const reply = (finalText, end = 'success') => ({ end, finalText, served: ['m'], tokens: { input: 1, output: 2 } });
const GOOD = 'FILE: a.js\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE';
const temp = (t) => { const d = mkdtempSync(join(tmpdir(), 'bbr-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

test('a rejected reply is kept whole, readable only by its owner', (t) => {
    const home = temp(t);
    const text = `no block here\n${'z'.repeat(9000)}`;
    const path = saveRejected({ home, pr, reason: 'empty patch', metrics: reply(text) });
    const got = readFileSync(path, 'utf8');
    assert.ok(got.endsWith(text), 'not cut at 200 characters');
    assert.match(got, /^pr: https:\/\/github\.com\/o\/r\/pull\/7\nhead: abc\nreason: empty patch\nend: success\n/);
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('only the newest replies are kept, and a home that cannot be written never throws', (t) => {
    const home = temp(t);
    for (let n = 0; n < 4; n++) saveRejected({ home, pr, reason: 'r', metrics: reply(String(n)), now: new Date(2026, 0, 1, 0, 0, n), keep: 2 });
    const kept = readdirSync(join(home, 'bugbot-rejected')).sort();
    assert.deepEqual(kept.map((f) => readFileSync(join(home, 'bugbot-rejected', f), 'utf8').split('\n\n')[1]), ['2', '3']);
    const file = join(home, 'plain');
    writeFileSync(file, '');
    assert.equal(saveRejected({ home: file, pr, reason: 'r', metrics: reply('x') }), undefined);
});

test('each way a reply can hold no fix has its own reason, and none quotes the reply', () => {
    const why = (m) => parseProblem(m, parseReply(m, { useEdits: true }));
    assert.equal(why(reply(GOOD)), null);
    assert.equal(why(reply(GOOD, 'length')), 'the reply was cut off at the length limit');
    assert.match(why(reply('FILE: a.js\n<<<<<<< SEARCH\nx\n=======\ny')), /edit block could not be read/);
    assert.match(why(reply('<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE')), /no FILE line/);
    assert.equal(why(reply('```text\nnot safe\n```')), DECLINED);
    assert.equal(why(reply('Here is what I would change.')), 'the reply had no edit block or diff');
    for (const silent of [reply(''), reply('AbortError', 'timeout')]) assert.equal(why(silent), null);
});

const run = async (answers) => {
    const calls = [];
    const saved = [];
    const chat = async (a) => { calls.push(a); return answers[calls.length - 1]; };
    const got = await askForFix({ chat, ask: { prompt: 'P', maxTokens: 8000, minutes: 8 }, useEdits: true, onlyFile: '', failed: routerFailed, save: (reason) => { saved.push(reason); return `/kept/${saved.length}`; } });
    return { got, calls, saved };
};

test('a reply that does not parse is asked for once more, told why', async () => {
    const { got, calls, saved } = await run([reply('words only'), reply(GOOD)]);
    assert.equal(got.edits.length, 1);
    assert.equal(got.problem, null);
    assert.match(calls[1].prompt, /^P\n\n## Your last reply was not used\n\nReason: the reply had no edit block or diff\./);
    assert.equal(calls[1].maxTokens, 8000);
    assert.deepEqual([saved, got.retried], [['the reply had no edit block or diff'], { after: 'the reply had no edit block or diff', reply: '/kept/1' }]);
});

test('a cut-off reply gets more room, and a second bad reply ends it', async () => {
    const { got, calls } = await run([reply('half', 'length'), reply('still words')]);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].maxTokens, 16000);
    assert.equal(got.problem, 'the reply had no edit block or diff');
});

test('a fix, a refusal and a silent model are not asked again', async () => {
    for (const first of [reply(GOOD), reply('```text\nunsafe\n```'), reply('', 'success'), reply('x', 'http-503')]) assert.equal((await run([first])).calls.length, 1);
});

test('a second call that gets no answer leaves the first reply as the result', async () => {
    const { got, saved } = await run([reply('words only'), reply('AbortError', 'timeout')]);
    assert.equal(got.metrics.finalText, 'words only');
    assert.equal(got.problem, 'the reply had no edit block or diff');
    assert.deepEqual([saved, got.retried], [[], undefined]);
});
