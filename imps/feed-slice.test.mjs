import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { briefProblem, parseBrief } from './lib.mjs';
import { lintBrief } from './brieflint.mjs';
import { promotionVerdict } from './groom/groom-promote.mjs';
import { buildBrief, draftProblems, draftPrompt } from './feed-lib.mjs';
import { parseDraft, recipeFrom } from './feed-tasks.mjs';
import { ownerNotes, doneSlices, folderList, parseSlice, tidySlice, sliceHold, slicePrompt, sliceProblem, splitItem } from './feed-slice.mjs';

const run = (cmd) => `docker run --rm -v "{wt}:/app" -v imp-nm-fire:/app/node_modules -w /app node:22 sh -c "npm ci && ${cmd}"`;
const recipe = recipeFrom(['---', 'repo: fire', 'issue: 7', 'maxLines: 80', 'allow: app/a.js,tests/unit/a.test.mjs', `test: ${run('npx vitest run tests/unit/a.test.mjs')}`, `lint: ${run('npx eslint app/a.js tests/unit/a.test.mjs')}`, '---', 'x'].join('\n'), 'fire');
const tree = ['app/a.js', 'app/b.js', 'tests/unit/a.test.mjs', 'package.json', '.github/workflows/ci.yml', 'docs/x.md'];
const answer = ['SLICE: Add `trend(rows)` that sums income and expenses per month.', 'SOURCE: none', 'NEW: app/trend.js', 'READ: `app/a.js`', 'TEST: tests/unit/trend.test.mjs'].join('\n');

test('splitItem takes only the owner\'s imp:split issues that no imp or person has', () => {
    const issue = (labels, login = 'Nitsuah') => ({ number: 4, title: 'Big one', body: 'Lots', author: { login }, labels: labels.map((name) => ({ name })) });
    assert.deepEqual(splitItem(issue(['imp:split', 'bug']), 'nitsuah'), { title: 'Big one', text: 'Big one\nLots', key: 'issue-4', parent: 4 });
    assert.equal(splitItem(issue(['bug']), 'nitsuah'), null);
    assert.equal(splitItem(issue(['imp:split'], 'stranger'), 'nitsuah'), null, 'the text goes into a prompt');
    assert.equal(splitItem({ ...issue(['imp:split']), body: 'Why.\r\n\r\nPart of #3.\r\n\r\nFiled by the imps feeder.' }, 'nitsuah'), null, 'a slice is never sliced again');
    for (const l of ['security', 'ux-review', 'parked', 'imp:working', 'imp:pr']) assert.equal(splitItem(issue(['imp:split', l]), 'nitsuah'), null, l);
    assert.ok(splitItem(issue(['imp:split', 'imp:ready']), 'nitsuah'), 'a leftover imp:ready must not stall the split');
});

test('ownerNotes keeps the owner\'s own words and nothing a bot or a stranger wrote', () => {
    const c = (body, login = 'nitsuah') => ({ body, author: { login } });
    const notes = ownerNotes([c('<!-- imp-claim --> x'), c('An imp opened a PR: y'), c('The imp didn\'t pass the gate'), c('Card hides the button: do not use it.'), c('Do it!', 'stranger')], 'Nitsuah');
    assert.equal(notes, 'Card hides the button: do not use it.');
    assert.equal(ownerNotes([], 'nitsuah'), '');
});

test('splitItem leaves a tastemaker plan with its own ## Slices to the splitter', () => {
    const plan = '<!-- imp-taste -->\n## Slices\n1. Add `a/b.js`.\n2. Wire it.';
    const issue = (labels, body) => ({ number: 5, title: 'Taste', body, author: { login: 'nitsuah' }, labels: labels.map((name) => ({ name })) });
    assert.equal(splitItem(issue(['imp:split', 'taste'], plan), 'nitsuah'), null);
    assert.equal(splitItem(issue(['imp:split', 'taste'], '<!-- imp-taste -->\nNo plan here.'), 'nitsuah').decided, true);
    assert.equal(splitItem(issue(['imp:split'], plan), 'nitsuah').key, 'issue-5');
});

test('sliceHold: one slice at a time, none after a failure, and a cap', () => {
    const f = (outcome, over) => ({ repo: 'fire', key: 'k', outcome, title: `t${outcome}`, ...over });
    assert.equal(sliceHold([], 'fire', 'k'), null);
    assert.equal(sliceHold([f('done')], 'fire', 'k'), null);
    assert.match(sliceHold([f('done'), f('')], 'fire', 'k'), /still open/);
    assert.match(sliceHold([f('done'), f('failed')], 'fire', 'k'), /last slice failed/);
    assert.equal(sliceHold([f('failed', { broken: true })], 'fire', 'k'), null, 'the command failed, not the slice');
    assert.match(sliceHold(Array(8).fill(f('done')), 'fire', 'k'), /8 slices/);
    assert.equal(sliceHold([f('', { repo: 'vhs' }), f('', { key: 'z' }), f('rolled-back', { rolledBack: true })], 'fire', 'k'), null);
    assert.deepEqual(doneSlices([f('done'), f('failed'), f('done', { title: undefined })], 'fire', 'k'), ['tdone']);
});

test('parseSlice reads a slice, and DONE and NONE as different answers', () => {
    assert.deepEqual(parseSlice(answer), { slice: 'Add trend(rows) that sums income and expenses per month.', sources: [], create: 'app/trend.js', read: ['app/a.js'], test: 'tests/unit/trend.test.mjs' });
    assert.deepEqual(parseSlice('DONE: every case is in app/b.js'), { done: 'every case is in app/b.js' });
    assert.deepEqual(parseSlice('**NONE:** needs a database'), { none: 'needs a database' });
    assert.deepEqual(parseSlice('I think we should'), { none: 'no slice given' });
});

test('sliceProblem: a new file sits beside source files, and existing paths must exist', () => {
    const s = parseSlice(answer);
    const why = (over) => sliceProblem({ ...s, ...over }, tree, recipe);
    assert.equal(why({}), null);
    assert.equal(why({ create: null, sources: ['app/a.js'] }), null);
    assert.equal(sliceProblem({ ...s, create: 'app/[name]/new.js' }, [...tree, 'app/[name]/old.js'], recipe), null, 'a Next.js route folder');
    assert.match(why({ create: 'app/b.js' }), /exists already/);
    assert.match(why({ create: 'lib/new.js' }), /no source files live in lib\//);
    assert.match(why({ create: 'new.js' }), /repo root/);
    for (const p of ['.github/x.js', 'app/../x.js', 'app/x.md', 'app/x.test.js']) assert.match(why({ create: p }), /not a source file path/, p);
    assert.match(why({ create: null }), /no file to change/);
    assert.match(why({ sources: ['app/a.js', 'app/b.js'] }), /only one existing file/);
    assert.match(why({ sources: ['app/zzz.js'] }), /does not exist/);
    assert.match(why({ read: ['.github/workflows/ci.yml'] }), /cannot be read/);
    assert.match(why({ test: 'elsewhere/trend.test.mjs' }), /no tests live in/);
});

const code = 'export function trend(rows) {\n    return rows.length;\n}';
const draftText = (find = '') => ['TITLE: feat(trend): sum income and expenses per month', 'WHY: The 12-month view needs monthly sums, and nothing computes them today.', 'FILE: app/trend.js', `<<<<<<< FIND${find}`, '=======', code, '>>>>>>> REPLACE', 'TESTS:', '- trend([]) gives 0', '- trend([1]) gives 1'].join('\n');

test('a new-file draft becomes a brief that passes every kit check', () => {
    for (const find of ['', '\n']) {
        const draft = parseDraft(draftText(find));
        const contents = { 'app/a.js': 'export const a = 1;', 'app/trend.js': null };
        assert.deepEqual(draftProblems(draft, contents), []);
        const pick = { sources: [], create: 'app/trend.js', test: 'tests/unit/trend.test.mjs' };
        const text = buildBrief({ repo: 'fire', issue: 9, draft, pick, recipe, testExists: false });
        assert.equal(briefProblem(text), null);
        assert.deepEqual(lintBrief(text).problems, []);
        assert.equal(parseBrief(text).meta.allow, 'app/trend.js,tests/unit/trend.test.mjs');
        assert.ok(text.includes(`Create \`app/trend.js\` with exactly this content:\n~~~\n${code}\n~~~`));
        const exists = (p) => p === pick.create || tree.includes(p);
        const v = promotionVerdict({ issue: { repo: 'fire', number: 9, title: draft.title, author: 'me' }, briefText: text, owner: 'me', poster: 'me', briefAuthors: ['me'], ownerKeywordHold: true, exists });
        assert.deepEqual(v.reasons, []);
    }
});

test('a new-file draft must create the file, whole, within its own size limit', () => {
    const draft = parseDraft(draftText());
    const why = (edits, contents = { 'app/trend.js': null }) => draftProblems({ ...draft, edits }, contents).join('; ');
    assert.match(why([{ file: 'app/a.js', find: 'x', replace: 'y' }], { 'app/a.js': 'x', 'app/trend.js': null }), /does not create app\/trend\.js/);
    assert.match(why([{ ...draft.edits[0], find: 'old' }]), /FIND must be empty/);
    assert.match(why([{ ...draft.edits[0], replace: 'x\n'.repeat(121) }]), /new file is over 120 lines/);
    assert.equal(why([{ ...draft.edits[0], replace: `${code}\n${'x\n'.repeat(90)}` }]), '');
    assert.match(why([{ file: 'app/a.js', find: '', replace: 'y' }], { 'app/a.js': 'x' }), /matches app\/a\.js 0 times/, 'an empty FIND is only for a new file');
});

test('the prompts say what is new and what is done', () => {
    const p = slicePrompt({ repo: 'fire', item: { text: 'Big' }, tree: 'app/a.js', recipe, done: ['feat: one'] });
    assert.match(p, /Already merged, so do not repeat them:\n- feat: one\n/);
    assert.doesNotMatch(slicePrompt({ repo: 'fire', item: { text: 'Big' }, tree: '', recipe }), /Already merged/);
    const d = draftPrompt({ repo: 'fire', item: { text: 'Big' }, pick: { sources: [], create: 'app/trend.js', test: 't.test.mjs' }, contents: { 'app/trend.js': null }, testText: '' });
    assert.match(d, /edit only app\/trend\.js\. Create app\/trend\.js with one FILE block: the FIND marker line, the ======= line/);
    assert.match(d, /=== app\/trend\.js\n\(does not exist yet\)/);
});

test('feed.mjs: split issues come first, and a slice that fails is set aside under its own key', () => {
    const src = readFileSync(new URL('./feed.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const at = (s) => { const i = src.indexOf(s); assert.ok(i > 0, s); return i; };
    assert.ok(at('item: split, why') < at('work = await fromTask(') && at('work = await fromTask(') < at('item: big, why') && at('item: big, why') < at('work = await fromModule('));
    assert.ok(src.includes('slice ? `slice:${item.key}` : item.key'));
});

test('tidySlice drops what is said twice or cannot be read, and keeps what sliceProblem must judge', () => {
    const s = { ...parseSlice(answer), sources: ['app/a.js', 'tests/unit/trend.test.mjs'], read: ['app/a.js', 'app/gone.js', 'package.json'] };
    assert.deepEqual(tidySlice(s, tree), { ...s, sources: ['app/a.js'], read: ['app/a.js'] });
    assert.equal(tidySlice({ ...s, create: s.test }, tree).create, null);
    assert.equal(sliceProblem(tidySlice(s, tree), tree, recipe), null);
    assert.match(sliceProblem(tidySlice({ ...s, sources: ['app/a.js', 'app/b.js'] }, tree), tree, recipe), /only one existing file/);
    assert.deepEqual(tidySlice({ done: 'x' }, tree), { done: 'x' });
});

test('the slice prompt names the folders sliceProblem accepts, even past the cut file list', () => {
    const list = folderList(tree, recipe);
    assert.match(list, /TEST goes in one of these\): tests\/unit\/\n/);
    assert.match(list, /NEW file may go in: app\/$/);
    const p = slicePrompt({ repo: 'fire', item: { text: 'Big' }, tree: 'app/a.js', recipe, folders: list });
    assert.ok(p.includes(list) && /SOURCE names at most one file/.test(p));
});
