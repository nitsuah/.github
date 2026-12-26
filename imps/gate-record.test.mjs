// node --test imps/gate-record.test.mjs. Every run without a PR must leave a reason behind.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const src = readFileSync(new URL('./dispatch-work.mjs', import.meta.url), 'utf8');

test('a gate with no verdict is recorded in the ledger with its exit code and output', () => {
    assert.match(src, /if \(!row\.gate\) updateRun\(id, \{ gateError: \{ code: gateRun\.code, tail:/);
});

test('the salvage comment carries the run record, so felguard does not read an older run', () => {
    assert.match(src, /failurePointBlock\(row\) \+ "\\n\\nKept the committed work as draft PR/);
});
