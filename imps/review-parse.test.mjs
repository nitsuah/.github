// node --test imps/*.test.mjs   (no deps)
// Tests for review-parse.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReview, renderReview } from './lib.mjs';

test('parseReview takes the last json block and recomputes the verdict from findings', () => {
    const text = 'thinking…\n```json\n{"verdict":"approve","findings":[]}\n```\nthen\n```json\n' +
        JSON.stringify({ verdict: 'approve', summary: 'Fixes it.', findings: [
            { severity: 'major', file: 'a.ts', line: 3, title: 'Breaks caller', detail: 'x' },
            { severity: 'weird', file: 'b.ts', title: 'Unknown severity becomes minor' },
            { severity: 'nit', title: 'spacing' },
            { detail: 'no title, dropped' },
        ] }) + '\n```';
    const rv = parseReview(text);
    assert.equal(rv.verdict, 'request_changes'); // model said approve; a major finding wins
    assert.equal(rv.modelVerdict, 'approve');
    assert.deepEqual(rv.counts, { blocker: 0, major: 1, minor: 1, nit: 1 });
    assert.equal(rv.findings[1].severity, 'minor');
    assert.equal(parseReview('```json\n{"findings":[{"severity":"nit","title":"n"}]}\n```').verdict, 'approve');
    assert.equal(parseReview('```json\n{"findings":[{"severity":"minor","title":"m"}]}\n```').verdict, 'comment');
    assert.match(parseReview('no block').error, /no json block/);
    assert.match(parseReview('```json\n{oops\n```').error, /unparseable/);
});

test('renderReview has the marker, a findings table, and escapes pipes', () => {
    const rv = parseReview('```json\n{"summary":"S","findings":[{"severity":"major","file":"x.js","line":9,"title":"a|b","detail":"d"}]}\n```');
    const md = renderReview(rv, { runId: 'imp_1', model: 'MAX', served: ['m'], turns: 4, minutes: '1.0' });
    assert.match(md, /^<!-- imp-review -->/);
    assert.match(md, /Changes needed/);
    assert.match(md, /\| \*\*major\*\* \| a\\\|b \| `x\.js:9` \|/);
    assert.match(md, /never approves or merges/);
});

test('parseReview: an unfenced object or a plain ``` fence is read; lastJsonObject skips braces in strings', async () => {
    const { lastJsonObject } = await import('./lib.mjs');
    assert.equal(lastJsonObject('a {"x":"}{"} b {"y":{"z":1}}', 'y'), '{"y":{"z":1}}');
    assert.equal(lastJsonObject('{"x":1}', 'nope'), null);
    assert.equal(lastJsonObject('{"reply":"the \"decision\" was made"}', 'decision'), null, 'the key as text in a value is not a match');
    const bare = parseReview('Here it is:\n{"verdict":"approve","summary":"Fine.","findings":[]}');
    assert.equal(bare.error, undefined);
    const plain = parseReview('```\n{"verdict":"approve","summary":"Fine.","findings":[]}\n```');
    assert.equal(plain.error, undefined);
    const major = '{"verdict":"request_changes","findings":[{"severity":"major","title":"Breaks caller"}]}';
    assert.equal(parseReview('```json\n' + major + '\n```\nexample:\n```\n{}\n```').verdict, 'request_changes', 'a trailing plain fence without review fields never replaces the review');
    assert.equal(parseReview('```\n' + major + '\n```\n```\nconst x = {};\n```').verdict, 'request_changes', 'plain fences count only with review fields');
    assert.equal(parseReview('```\n' + major + '\n```\n```\n{"example":{"findings":[]}}\n```').verdict, 'request_changes', 'a review key nested below the root does not make a plain fence a review');
    assert.equal(parseReview('{"verdict":"approve","findings":[]} then {"findings":[{"severity":"major","title":"Breaks caller"}]}').verdict, 'request_changes', 'the last object with either key wins');
});
