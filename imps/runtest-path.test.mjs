import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadBrief, RUNTEST } from './runner.mjs';
import { kitFiles } from './kit-files.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));

// The preamble named `node .github/imps/runtest.mjs`, which is in no target repo's worktree, and the limits below it named the
// real path: 31 of 241 runs in December tried the wrong one.
test('a prompt names one test command, and it is the real one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtest-path-'));
    try {
        const brief = join(dir, 'b.md');
        writeFileSync(brief, '---\nrepo: games\nissue: 1\ntest: node --test\nallow: a.js\n---\nDo it.\n');
        const { prompt } = loadBrief(brief, dir);
        const named = [...prompt.matchAll(/node \S*runtest\.mjs/g)].map((m) => m[0]);
        assert.ok(named.length >= 2);
        assert.deepEqual([...new Set(named)], [RUNTEST]);
        assert.ok(!prompt.includes('{runtest}'));
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('no worker-facing text hard-codes the path', () => {
    // The prompts wherever they live under imps/ (they may move into a subfolder); memory/ is skipped by kitFiles, so list it directly.
    const prompts = kitFiles({ ext: '.md' }).filter((f) => /(^|\/)(PREAMBLE|FIX)\.md$/.test(f));
    assert.ok(prompts.includes('PREAMBLE.md') && prompts.includes('FIX.md'), 'the root-level prompts are still scanned');
    const files = [...prompts, ...readdirSync(join(HERE, 'memory')).map((f) => join('memory', f))];
    for (const f of files) assert.doesNotMatch(readFileSync(join(HERE, f), 'utf8'), /runtest\.mjs/, f);
});
