// node --test imps/*.test.mjs   (no deps)
// Tests for git-paths.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('strayUntracked lists only untracked paths outside allow', async () => {
    const { strayUntracked } = await import('./lib.mjs');
    // git quotes the mangled name vhs#169 left behind (U+F03A in place of the colon).
    const bs = String.fromCharCode(92);
    const quoted = `?? "C${bs}357${bs}200${bs}272Usersajhartest_full_output.txt"`;
    const porcelain = [' M public/js/a.js', '?? tests_playwright/new.spec.js', quoted, '?? notes.log'].join('\n');
    assert.deepEqual(strayUntracked(porcelain, ['public/', 'tests_playwright/']), [`C${String.fromCharCode(0xf03a)}Usersajhartest_full_output.txt`, 'notes.log']);
    assert.deepEqual(strayUntracked(porcelain, []), []);
});

test('outOfScopeTracked lists tracked edits outside allow, never untracked or with no allow list', async () => {
    const { outOfScopeTracked } = await import('./lib.mjs');
    const porcelain = [' M config/eslint.config.mjs', 'M  app/lib/stripe-status.js', '?? test-output.txt', 'R  old.js -> docs/new.js', ' D scripts/x.sh'].join(String.fromCharCode(10));
    assert.deepEqual(outOfScopeTracked(porcelain, ['app/lib/', 'tests/unit/']), ['config/eslint.config.mjs', 'old.js', 'docs/new.js', 'scripts/x.sh']);
    assert.deepEqual(outOfScopeTracked(porcelain, []), []);
});
