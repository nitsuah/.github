import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBrief, briefProblem } from './lib.mjs';
import { lintBrief } from './brieflint.mjs';
import { promotionVerdict } from './groom/groom-promote.mjs';
import { buildBrief, draftProblems, inPool } from './feed-lib.mjs';
import { parseDraft, parsePick, recipeFrom } from './feed-tasks.mjs';

const run = (cmd) => `docker run --rm -v "{wt}:/app" -v imp-nm-fire:/app/node_modules -w /app node:22 sh -c "npm ci && ${cmd}"`;
const merged = ['---', 'repo: fire', 'issue: 7', 'maxLines: 80', 'allow: app/a.js,tests/unit/a.test.mjs', `test: ${run('npx vitest run tests/unit/a.test.mjs')}`, `lint: ${run('npx eslint app/a.js tests/unit/a.test.mjs')}`, '---', 'Edit app/a.js'].join('\n');
const recipe = recipeFrom(merged, 'fire');
const tree = ['app/b.js', 'app/a.js', 'tests/unit/a.test.mjs', 'package.json', '.github/workflows/ci.yml'];
const contents = { 'app/b.js': 'export function half(n) {\n    return n / 2;\n}\n\nexport const ONE = 1;\n' };
const answer = ['TITLE: fix(math): half returns 0 for text input', 'WHY: `half` returns NaN for text, and callers add that into a total.', 'FILE: app/b.js', '<<<<<<< FIND', '    return n / 2;', '=======', '    return Number.isFinite(n) ? n / 2 : 0;', '>>>>>>> REPLACE', 'TESTS:', '- half(4) gives 2', "- half('x') gives 0"].join('\n');

test('a good draft passes every kit check and carries only recipe commands', () => {
    const draft = parseDraft(answer);
    assert.equal(draft.edits.length, 1);
    assert.deepEqual(draftProblems(draft, contents), []);
    const pick = { sources: ['app/b.js'], test: 'tests/unit/b.test.mjs' };
    const text = buildBrief({ repo: 'fire', issue: 9, draft, pick, recipe, testExists: false });
    assert.equal(briefProblem(text), null);
    assert.deepEqual(lintBrief(text).problems, []);
    const { meta } = parseBrief(text);
    assert.equal(meta.allow, 'app/b.js,tests/unit/b.test.mjs');
    assert.equal(meta.test, run('npx vitest run tests/unit/b.test.mjs'));
    assert.equal(meta.lint, run('npx eslint app/b.js tests/unit/b.test.mjs'));
    const v = promotionVerdict({ issue: { repo: 'fire', number: 9, title: draft.title, author: 'me' }, briefText: text, owner: 'me', poster: 'me', briefAuthors: ['me'], ownerKeywordHold: true, exists: (p) => tree.includes(p) });
    assert.deepEqual(v.reasons, []);
});

test('draftProblems refuses edits that would not apply exactly once, and vague drafts', () => {
    const has = (over, re) => assert.match(draftProblems({ ...parseDraft(answer), ...over }, contents).join('; '), re);
    const edit = parseDraft(answer).edits[0];
    has({ edits: [{ ...edit, find: 'return n/2;' }] }, /matches app\/b\.js 0 times/);
    has({ edits: [{ ...edit, find: 'export' }] }, /matches app\/b\.js 2 times/);
    has({ edits: [{ ...edit, file: 'app/z.js' }] }, /was not picked/);
    has({ edits: [{ ...edit, replace: edit.find }] }, /changes nothing/);
    has({ edits: [{ ...edit, replace: 'x\n'.repeat(80) }] }, /over 60 lines/);
    has({ edits: [] }, /no FIND/);
    has({ tests: ['- one'] }, /1 test cases/);
    has({ title: 'Improve stuff' }, /conventional title/);
    has({ tests: ['- a gives 1', '- handle the rest as needed'] }, /hedges/);
    has({ why: 'A reason that closes the fence early ``` and goes on.' }, /fence/);
});

test('a test-only brief allows one new test file and refuses code edits', () => {
    const only = parseDraft(answer.replace('fix(math)', 'test(math)').replace(/FILE:[\s\S]*?REPLACE\n/, ''));
    assert.deepEqual(draftProblems(only, contents, undefined, true), []);
    assert.match(draftProblems(parseDraft(answer), contents, undefined, true).join(), /must not edit code/);
    const text = buildBrief({ repo: 'fire', issue: 9, draft: only, pick: { sources: ['app/b.js'], test: 'tests/unit/b.test.mjs' }, recipe, testExists: false });
    assert.equal(briefProblem(text), null);
    assert.deepEqual(lintBrief(text).problems, []);
    assert.equal(parseBrief(text).meta.allow, 'tests/unit/b.test.mjs');
    assert.match(text, /`app\/b\.js` must not change/);
});

test('feed.mjs: one run at a time, cap rechecked per repo, rolled-back filings can be fed again (CodeRabbit on #551)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./feed.mjs', import.meta.url), 'utf8');
    assert.match(src, /if \(!dry && !acquireLock\(LOCK, me, lockStale\)\) \{/);
    assert.ok(src.indexOf('acquireLock(LOCK') < src.indexOf('readJson(STATE'), 'the lock is taken before feed.json is read');
    assert.match(src, /async function feedOne\(repo\) \{\n    if \(filed >= limits\.perRun\) return;\n    if \(fedToday\(\) >= limits\.dailyCap\)/);
    // Repos are planned at once, so the cap is read again right before filing, with nothing awaited up to the record.
    const filing = src.slice(src.indexOf('daily cap reached while this was planned'), src.indexOf('state.fed.push(rec)'));
    assert.ok(filing.length > 0 && !filing.includes('await '), 'no await between the last cap check and the record');
    assert.equal((src.match(/&& !f\.rolledBack\)/g) || []).length, 2, 'both dedupe checks skip rolled-back filings');
    assert.match(src, /rolledBack: true, outcome: 'rolled-back'/);
    assert.match(src, /\.sort\(byChecked\)\.slice\(0, 20\)/);
});

test('feed.mjs frees its lock on SIGINT/SIGTERM and closes filings a dead run left half done (bugbot on #551)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./feed.mjs', import.meta.url), 'utf8');
    assert.match(src, /for \(const sig of \['SIGINT', 'SIGTERM'\]\) process\.on\(sig, \(\) => process\.exit\(130\)\);/);
    assert.ok(src.indexOf('state.fed.filter((x) => x.filing)') < src.indexOf('const byChecked'), 'half-done filings are closed before outcomes are read');
});

test('inPool runs every item, in order, and never more than its lanes at once', async () => {
    let busy = 0;
    let most = 0;
    const seen = [];
    const work = async (x) => { seen.push(x); most = Math.max(most, ++busy); await new Promise((r) => setTimeout(r, 2)); busy--; };
    await inPool([1, 2, 3, 4, 5], 2, work);
    assert.deepEqual([seen, most], [[1, 2, 3, 4, 5], 2]);
    await inPool([], 3, work);
    await inPool([6], 0, work);
    assert.deepEqual([seen.at(-1), seen.length], [6, 6]);
});

test('inPool lets running items finish before it throws, and starts no more', async () => {
    const done = [];
    const work = async (x) => {
        if (x === 1) throw new Error('disk full');
        await new Promise((r) => setTimeout(r, 5));
        done.push(x);
    };
    await assert.rejects(inPool([1, 2, 3], 2, work), /disk full/);
    assert.deepEqual(done, [2]);
});

test('a pass takes each repo once and asks for the date each time', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./feed.mjs', import.meta.url), 'utf8');
    assert.match(src, /const fair = \[\.\.\.new Set\(wanted\)\]\.filter/);
    assert.match(src, /const today = \(\) => new Date\(\)/);
});
