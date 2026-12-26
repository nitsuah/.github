import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hiddenTestError } from './failure-excerpt.mjs';

// The runner itself writes the output, so a changed format shows up here.
function run(source, reporter) {
    const dir = mkdtempSync(join(tmpdir(), 'imps-hidden-'));
    try {
        const file = join(dir, 'x.test.mjs');
        writeFileSync(file, source);
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        return spawnSync(process.execPath, ['--test', `--test-reporter=${reporter}`, file], { encoding: 'utf8', env });
    } finally { rmSync(dir, { recursive: true, force: true }); }
}

for (const reporter of ['tap', 'spec']) {
    test(`${reporter}: a describe block that throws while loading counts as a failure`, () => {
        const p = run("import { describe } from 'node:test';\ndescribe('broken', () => { missing(); });\n", reporter);
        assert.ok(p.status !== 0 || hiddenTestError(p.stdout), p.stdout);
    });
    test(`${reporter}: a passing file, a failing todo and look-alike output do not`, () => {
        const p = run("import { it } from 'node:test';\nit('later', { todo: true }, () => { missing(); });\nit('good', () => { console.log('not ok 1 is what the app says'); });\n", reporter);
        assert.equal(p.status, 0);
        assert.equal(hiddenTestError(p.stdout), false, p.stdout);
    });
}

test('output of other runners is left to their exit code', () => {
    assert.equal(hiddenTestError(' ✓ a.test.ts (3 tests) 5ms\n Tests  3 passed (3)'), false);
    assert.equal(hiddenTestError(''), false);
});
