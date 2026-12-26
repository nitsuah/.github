import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { REVIEW_ATTEMPTS } from './review-attempts.mjs';
import { chat } from './runner.mjs';

const src = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');

test('the first attempt fits a long review, and the retry has more room and less thinking', () => {
    const [first, retry] = REVIEW_ATTEMPTS;
    assert.ok(first.maxTokens >= 16_000);
    assert.equal(first.effort, null);
    assert.ok(retry.maxTokens > first.maxTokens);
    assert.equal(retry.effort, 'low');
    assert.match(retry.extra, /ended without the `json` block/);
});

test('bugbot and the imp reviewer both use them, streamed: a long completion outlives the 300 s headers timeout', () => {
    for (const f of ['./bugbot-review.mjs', './review.mjs']) {
        assert.match(src(f), /of REVIEW_ATTEMPTS\)/, f);
        assert.match(src(f), /chat\(\{[^}]*\beffort\b[^}]*stream: true|chat\(\{[^}]*stream: true[^}]*\beffort\b/, f);
    }
});

test('chat sends reasoning_effort only when asked', async () => {
    const bodies = [];
    const real = globalThis.fetch;
    globalThis.fetch = async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }] }), { status: 200 }); };
    try {
        await chat({ prompt: 'p' });
        await chat({ prompt: 'p', effort: 'low' });
    } finally { globalThis.fetch = real; }
    assert.equal('reasoning_effort' in bodies[0], false);
    assert.equal(bodies[1].reasoning_effort, 'low');
});
