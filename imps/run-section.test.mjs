import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSection } from './run-section.mjs';

test('a run finished by code reports no model and does not need token counts', () => {
    const body = runSection({ id: 'imp_1', model: 'MAX', metrics: { end: 'script', turns: 0, served: [], durationMs: 121000, unmetered: true } }).join('\n');
    assert.match(body, /by code from the brief; no model wrote the change\. Run `imp_1`, 2\.0 minutes/);
    assert.doesNotMatch(body, /Authored by model/);
    assert.doesNotThrow(() => runSection({ id: 'imp_2' }));
});

test('a model run keeps its cost row and authorship line', () => {
    const body = runSection({ id: 'imp_3', model: 'MAX', metrics: { served: ['a/b'], turns: 7, durationMs: 60000, toolErrors: 1, tokens: { input: 1, cacheRead: 2, output: 3 } } }).join('\n');
    assert.match(body, /\| `imp_3` \| MAX \| a\/b \| 7 \| 1\.0 \| 1 \| 1 \/ 2 \/ 3 \|/);
    assert.match(body, /Authored by model: `a\/b` \(requested `MAX`\)/);
});

test('openPr builds its body through runSection', () => {
    const src = readFileSync(new URL('./imp.mjs', import.meta.url), 'utf8');
    assert.match(src, /\.\.\.runSection\(r\)/);
    assert.doesNotMatch(src, /m\.tokens\.input/);
});
