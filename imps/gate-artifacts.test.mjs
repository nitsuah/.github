// node --test imps/*.test.mjs
// .github#500: osrs#86 committed its fix, passed tests and lint, and still failed "edits left uncommitted".
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirtyBreakdown, failurePointBlock, checkRewrites } from './lib.mjs';

test('dirtyBreakdown splits in-scope edits, tracked and untracked files outside allow, deduped', () => {
    const porcelain = [' M tests/test_checkpoint.py', '?? .ruff_cache/0.8/123', ' M bot/checkpoint.py', '?? tests/new_test.py', 'R  old.py -> tests/moved.py', '?? .ruff_cache/0.8/123'].join('\n');
    assert.deepEqual(dirtyBreakdown(porcelain, ['tests/']), {
        inScope: ['tests/test_checkpoint.py', 'tests/new_test.py', 'tests/moved.py'],
        trackedOutside: ['bot/checkpoint.py'],
        untrackedOutside: ['.ruff_cache/0.8/123'],
    });
    assert.deepEqual(dirtyBreakdown(' M a.js\n?? b.js', []), { inScope: ['a.js', 'b.js'], trackedOutside: [], untrackedOutside: [] });
    assert.deepEqual(dirtyBreakdown('', ['x/']), { inScope: [], trackedOutside: [], untrackedOutside: [] });
});

test('the imp-run record carries dirty counts (never paths)', () => {
    const block = failurePointBlock({ metrics: {}, gate: { reasons: ['edits left uncommitted'], dirtyKinds: { inScope: 0, trackedOutside: 0, untrackedOutside: 2 }, dirtyPaths: ['.ruff_cache/x'] } });
    assert.match(block, /"dirty":\{"inScope":0,"trackedOutside":0,"untrackedOutside":2\}/);
    assert.doesNotMatch(block, /ruff_cache/);
});

test('the gate cleans untracked test/lint artifacts outside allow in normal mode, behind a kill switch', () => {
    const src = readFileSync(new URL('./imp-gate.mjs', import.meta.url), 'utf8');
    assert.match(src, /IMPS_GATE_CLEAN_ARTIFACTS !== '0'/);
    const i = src.indexOf("IMPS_GATE_CLEAN_ARTIFACTS !== '0'");
    const j = src.indexOf('const dirtyAfterChecks', i);
    assert.ok(i > 0 && j > i, 'artifact cleanup runs before the final dirty check');
    assert.match(src.slice(i, j), /removeStrayUntracked\(r\.worktree, scope\)/);
});

test('checkRewrites: tracked files outside allow rewritten by the checks, only from a clean pre-check tree', () => {
    const after = [' M app/test-results/.last-run.json', ' M app/e2e/standalone-mobile.spec.js', '?? app/report/index.html'].join('\n');
    const allow = ['app/playwright.config.js', 'app/e2e/standalone-mobile.spec.js'];
    assert.deepEqual(checkRewrites('', after, allow), ['app/test-results/.last-run.json']);
    assert.deepEqual(checkRewrites(' M bot/x.py', after, allow), [], 'a dirty tree before the checks may be the imp\'s own edit');
    assert.deepEqual(checkRewrites('', after, []), [], 'no allow list, no scope to judge');
});

test('the gate restores check-rewritten tracked files before the final dirty check, behind a kill switch', () => {
    const src = readFileSync(new URL('./imp-gate.mjs', import.meta.url), 'utf8');
    const i = src.indexOf("IMPS_GATE_RESTORE_TRACKED === '0'");
    const j = src.indexOf('const dirtyAfterChecks', i);
    assert.ok(i > 0 && j > i, 'restore runs before the final dirty check');
    assert.match(src.slice(i, j), /checkRewrites\(dirtyBeforeChecks, porcelainStatus\(r\.worktree\)/);
});
