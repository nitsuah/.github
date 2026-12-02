// git numstat quotes non-ASCII and special paths; the gate must judge the real path, not the quoted form.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gate } from './lib.mjs';

const ok = 'fix: x\n\nCo-Authored-By: 9router imp <noreply@anthropic.com>';
const run = (numstat, allow) => gate({ numstat, commits: [ok], testExit: 0, maxLines: 100, allow });

test('a quoted non-ASCII path under .github/workflows is still denied', () => {
    const g = run('1\t0\t".github/workflows/caf\\303\\251.yml"', ['src/']);
    assert.ok(g.reasons.some((r) => r === 'denied path .github/workflows/café.yml'), g.reasons.join('; '));
    assert.equal(g.pass, false);
});

test('a quoted non-ASCII path inside allow is in scope, and reported decoded', () => {
    const g = run('3\t1\t"src/caf\\303\\251.js"', ['src/']);
    assert.deepEqual(g.reasons, []);
    assert.deepEqual(g.files, ['src/café.js']);
    const out = run('3\t1\t"lib/caf\\303\\251.js"', ['src/']);
    assert.ok(out.reasons.includes('outside scope lib/café.js'), out.reasons.join('; '));
});

test('escaped quotes and tabs decode; plain and malformed paths are unchanged', () => {
    assert.deepEqual(run('1\t0\t"src/a\\"b\\tc.js"', ['src/']).files, ['src/a"b\tc.js']);
    assert.deepEqual(run('1\t0\tsrc/plain.js', ['src/']).files, ['src/plain.js']);
    const bad = run('1\t0\t"src/x\\', ['src/']);
    assert.deepEqual(bad.files, ['"src/x\\']);
    assert.ok(bad.reasons.some((r) => r.startsWith('outside scope')), 'malformed quoting fails closed on scope');
});

test('kill switch IMPS_GATE_DECODE_PATHS=0 keeps the raw numstat path', () => {
    const before = process.env.IMPS_GATE_DECODE_PATHS;
    process.env.IMPS_GATE_DECODE_PATHS = '0';
    try { assert.deepEqual(run('1\t0\t"src/caf\\303\\251.js"', ['src/']).files, ['"src/caf\\303\\251.js"']); } finally {
        if (before === undefined) delete process.env.IMPS_GATE_DECODE_PATHS; else process.env.IMPS_GATE_DECODE_PATHS = before;
    }
});
