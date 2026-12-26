import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { actNowBody, capFor, reasoningMeter, startThinkCap } from './think-cap.mjs';

const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const think = (n) => ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'x'.repeat(n) } });
const START = ev({ type: 'message_start', message: { id: 'm' } }) + ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } });
const ACT = (t) => ev({ type: 'content_block_start', index: 1, content_block: { type: 'text' } }) + ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: t } }) + ev({ type: 'message_stop' });

async function withRouter(handler, run, opts = {}) {
    const seen = [];
    const router = createServer(async (req, res) => {
        const chunks = []; for await (const c of req) chunks.push(c);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
        seen.push({ url: req.url, headers: req.headers, body });
        handler(res, body, seen.length);
    });
    await new Promise((ok) => router.listen(0, '127.0.0.1', ok));
    const cap = await startThinkCap({ upstream: `http://127.0.0.1:${router.address().port}/v1`, capTokens: 100, ...opts });
    const post = (body) => fetch(`${cap.url}/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'k' }, body: JSON.stringify(body) });
    try { await run({ post, cap, seen }); } finally { await cap.close(); router.closeAllConnections(); router.close(); }
}
const sse = (res, text) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(text); };
const ask = { model: 'MAX', stream: true, output_config: { effort: 'high' }, messages: [{ role: 'user', content: 'go' }] };

test('actNowBody turns reasoning off and nudges the last user turn, without touching the input', () => {
    const b = actNowBody(ask);
    assert.equal(b.output_config.effort, 'none');
    assert.equal(b.thinking.type, 'disabled');
    assert.equal(b.messages[0].content.length, 2);
    assert.equal(ask.messages[0].content, 'go');
    const tool = actNowBody({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'r' }] }] });
    assert.deepEqual(tool.messages[0].content.map((c) => c.type), ['tool_result', 'text']);
});

test('reasoningMeter: holds, then acts or goes over, also when an event is split across chunks', () => {
    const m = reasoningMeter(100), s = START + think(300);
    assert.equal(m.feed(s.slice(0, 40)), 'hold');
    assert.equal(m.feed(s.slice(40)), 'hold');
    assert.equal(m.feed(think(200)), 'over');
    assert.equal(reasoningMeter(100).feed(START + ACT('hi')), 'act');
});

test('a normal reply passes through byte for byte', async () => withRouter((res) => { sse(res, START + think(40)); res.end(ACT('ok')); }, async ({ post, cap, seen }) => {
    assert.equal(await (await post(ask)).text(), START + think(40) + ACT('ok'));
    assert.deepEqual(cap.stats, { requests: 1, capped: 0, retryFailed: 0 });
    assert.equal(seen[0].url, '/v1/messages');
    assert.equal(seen[0].headers['x-api-key'], 'k');
    assert.deepEqual(seen[0].body, ask);
}));

test('a runaway reply is dropped and asked once more with reasoning off', async () => withRouter((res, body, n) => {
    if (n === 1) sse(res, START + think(4000)); // never ends by itself
    else { sse(res, START); res.end(ACT('acted')); }
}, async ({ post, cap, seen }) => {
    const text = await (await post(ask)).text();
    assert.match(text, /acted/);
    assert.doesNotMatch(text, /xxxx/, 'nothing from the dropped reply reaches the CLI');
    assert.equal(seen[1].body.output_config.effort, 'none');
    assert.equal(cap.stats.capped, 1);
}));

test('a reply that ends with only reasoning is asked once more', async () => withRouter((res, body, n) => {
    sse(res, START);
    res.end(n === 1 ? think(40) + ev({ type: 'message_stop' }) : ACT('acted'));
}, async ({ post, cap, seen }) => {
    assert.match(await (await post(ask)).text(), /acted/);
    assert.equal(seen.length, 2);
    assert.equal(cap.stats.capped, 1);
}));

test('when the retry is refused, the first reply is delivered after all', async () => withRouter((res, body, n) => {
    if (n === 1) { sse(res, START + think(4000)); setTimeout(() => res.end(ACT('slow but fine')), 150); }
    else { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{}'); }
}, async ({ post, cap }) => {
    assert.match(await (await post(ask)).text(), /slow but fine/);
    assert.equal(cap.stats.retryFailed, 1);
}));

test('a retry that never answers gives way to the first reply', async () => withRouter((res, body, n) => {
    if (n === 1) { sse(res, START); res.end(think(40) + ev({ type: 'message_stop' })); } // the second ask gets no headers
}, async ({ post, cap }) => {
    assert.match(await (await post(ask)).text(), /xxxx/);
    assert.equal(cap.stats.retryFailed, 1);
}, { retryHeadersMs: 100 }));

test('errors and non-stream replies pass through; a dead router is a 502', async () => {
    await withRouter((res) => { res.writeHead(429, { 'content-type': 'application/json' }); res.end('{"e":1}'); }, async ({ post }) => {
        const r = await post(ask);
        assert.equal(r.status, 429);
        assert.equal(await r.text(), '{"e":1}');
    });
    const cap = await startThinkCap({ upstream: 'http://127.0.0.1:9/v1' });
    const r = await fetch(`${cap.url}/messages`, { method: 'POST', body: JSON.stringify(ask) });
    assert.equal(r.status, 502);
    await cap.close();
});

test('capFor points the run at the cap, and never blocks a run', async () => {
    const env = { ANTHROPIC_BASE_URL: 'http://r:9/v1', PATH: '/bin' };
    const on = await capFor(env, { src: {} });
    assert.match(on.env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.equal(on.env.PATH, '/bin');
    await on.close();
    assert.equal((await capFor(env, { src: { IMPS_THINK_CAP: '0' } })).env, env);
    assert.equal((await capFor(env, { src: {}, start: async () => { throw new Error('port'); } })).env, env);
});
