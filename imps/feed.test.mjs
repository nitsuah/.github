import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBrief, briefProblem } from './lib.mjs';
import { lintBrief } from './brieflint.mjs';
import { promotionVerdict } from './groom-promote.mjs';
import { bestRecipe, buildBrief, draftProblems, fedOutcome, feedHold, moduleProblem, parseDraft, parsePick, parseTasks, parseVerdict, pickProblem, recipeFrom, repoPaused, taskKey, taskSkipReason, untestedModules } from './feed-lib.mjs';

const run = (cmd) => `docker run --rm -v "{wt}:/app" -v imp-nm-fire:/app/node_modules -w /app node:22 sh -c "npm ci && ${cmd}"`;
const merged = ['---', 'repo: fire', 'issue: 7', 'maxLines: 80', 'allow: app/a.js,tests/unit/a.test.mjs', `test: ${run('npx vitest run tests/unit/a.test.mjs')}`, `lint: ${run('npx eslint app/a.js tests/unit/a.test.mjs')}`, '---', 'Edit app/a.js'].join('\n');
const recipe = recipeFrom(merged, 'fire');
const tree = ['app/b.js', 'app/a.js', 'tests/unit/a.test.mjs', 'package.json', '.github/workflows/ci.yml'];
const contents = { 'app/b.js': 'export function half(n) {\n    return n / 2;\n}\n\nexport const ONE = 1;\n' };
const answer = ['TITLE: fix(math): half returns 0 for text input', 'WHY: `half` returns NaN for text, and callers add that into a total.', 'FILE: app/b.js', '<<<<<<< FIND', '    return n / 2;', '=======', '    return Number.isFinite(n) ? n / 2 : 0;', '>>>>>>> REPLACE', 'TESTS:', '- half(4) gives 2', "- half('x') gives 0"].join('\n');

test('parseTasks keeps open top-level items with their details and drops done ones', () => {
    const items = parseTasks('# T\n- [ ] **One** (#12)\n  - Priority: P1\n  - [x] done part\n  - [ ] open part\n- [x] Two\n  - detail\n\n## Next\n- [ ] Three\n');
    assert.deepEqual(items.map((i) => i.title), ['One (#12)', 'Three']);
    assert.match(items[0].text, /P1[\s\S]*open part/);
    assert.doesNotMatch(items[0].text, /done part/);
    assert.equal(taskKey('**One** (#12)'), taskKey('One (#99)'));
});

test('taskSkipReason holds work for people, screens and sensitive areas', () => {
    const why = (t) => taskSkipReason({ text: t });
    for (const t of ['Owner decision on hosting', '[2027-Q1] 3D map', 'Retake the screenshots', 'Blocked on upstream', 'Rotate the API keys', 'OAuth state check']) assert.ok(why(t), t);
    assert.equal(why('Add a CLI flag to pick the edge routing mode'), null);
});

test('recipeFrom takes commands only from a sandboxed brief that ran named test files', () => {
    assert.match(recipe.test, /vitest run \{tests\}"$/);
    assert.match(recipe.lint, /eslint \{files\}"$/);
    assert.equal(recipe.ext, '.mjs');
    assert.equal(recipeFrom(merged.replaceAll('docker run --rm', 'docker run --rm --privileged'), 'fire'), null);
    assert.equal(recipeFrom(merged.replace('vitest run tests/unit/a.test.mjs', 'vitest run'), 'fire'), null);
    assert.equal(bestRecipe(['junk', merged], 'fire').test, recipe.test);
    assert.equal(bestRecipe([], 'fire'), null);
});

test('parsePick and pickProblem accept only real, editable files', () => {
    const pick = parsePick('**ITEM:** 2\nREASON: small\nSOURCE: `app/b.js`\nTEST: tests/unit/b.test.mjs', 3);
    assert.deepEqual(pick, { item: 1, sources: ['app/b.js'], test: 'tests/unit/b.test.mjs' });
    assert.equal(pickProblem(pick, tree, recipe), null);
    assert.equal(parsePick('ITEM: 0\nREASON: none fit', 3).none, 'none fit');
    assert.ok(parsePick('ITEM: 9', 3).none);
    const bad = (over) => pickProblem({ ...pick, ...over }, tree, recipe);
    assert.match(bad({ sources: [] }), /0 source files/);
    assert.match(bad({ sources: ['app/nope.js'] }), /does not exist/);
    assert.match(bad({ sources: ['package.json'] }), /not an editable/);
    assert.match(bad({ sources: ['.github/workflows/ci.yml'] }), /not an editable/);
    assert.match(bad({ test: 'spec/b.test.mjs' }), /no tests live/);
    assert.match(bad({ test: 'tests/unit/b.test.mjs; rm -rf x.test.mjs' }), /not a test file/);
    assert.match(bad({ test: 'tests/unit/b.test.ts' }), /does not match/);
});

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

test('feedHold stops on a full queue, the cap, an open circuit or a failing router', () => {
    const now = Date.parse('2026-12-02T08:00:00Z');
    const rows = (infra, ok) => [...Array(infra).fill({ infra: 'model-switch' }), ...Array(ok).fill({})].map((r) => ({ ...r, startedAt: '2026-12-02T07:30:00Z' }));
    assert.equal(feedHold({ ready: 2, filedToday: 0, rows: rows(1, 4), now }), null);
    assert.match(feedHold({ ready: 6, filedToday: 0, now }), /queue has 6/);
    assert.match(feedHold({ ready: 0, filedToday: 8, now }), /daily cap/);
    assert.match(feedHold({ ready: 0, filedToday: 0, now, circuitOpen: true }), /circuit/);
    assert.match(feedHold({ ready: 0, filedToday: 0, rows: rows(3, 1), now }), /router unhealthy/);
});

test('a repo pauses after 2 of its last 3 fed issues fail, and outcomes come from the issue', () => {
    const at = '2026-12-02T00:00:00Z';
    const now = Date.parse('2026-12-02T08:00:00Z');
    const fed = (...o) => o.map((outcome) => ({ repo: 'fire', outcome, at }));
    assert.equal(repoPaused(fed('failed', 'done', 'failed'), 'fire', now), true);
    assert.equal(repoPaused(fed('failed', 'done', 'done', ''), 'fire', now), false);
    assert.equal(repoPaused(fed('failed', 'failed'), 'fire', now + 4 * 86400_000), false);
    assert.equal(fedOutcome({ state: 'OPEN', labels: ['imp:failed'] }), 'failed');
    assert.equal(fedOutcome({ state: 'CLOSED', stateReason: 'COMPLETED' }), 'done');
    assert.equal(fedOutcome({ state: 'CLOSED', stateReason: 'NOT_PLANNED' }), 'failed');
    assert.equal(fedOutcome({ state: 'OPEN', labels: ['imp:ready'] }), '');
});

test('parseVerdict fails closed', () => {
    assert.equal(parseVerdict('VERDICT: ok\nFine.').ok, true);
    assert.equal(parseVerdict('**VERDICT:** reject\nAlready done.').ok, false);
    assert.equal(parseVerdict('Looks ok to me').ok, false);
    assert.equal(parseVerdict('').ok, false);
});

test('untestedModules offers plain modules with no test of their own, and never sensitive or generated ones', () => {
    const files = ['lib/cash-flow.js', 'lib/a.js', 'lib/auth-token.js', 'lib/sessionStore.js', 'lib/types.js', 'scripts/x.js', 'lib/ui.tsx', 'lib/cov.js', 'tests/unit/a.test.mjs', 'tests/unit/cov-edge.test.mjs'];
    assert.deepEqual(untestedModules(files, recipe), [{ path: 'lib/cash-flow.js', test: 'tests/unit/cash-flow.test.mjs' }]);
    assert.deepEqual(untestedModules(['lib/a.js'], recipe), []);
    assert.deepEqual(untestedModules(['agent/link-up.py', 'agent/test_b.py', 'agent/b.py'], { ext: '.py' }), [{ path: 'agent/link-up.py', test: 'agent/test_link_up.py' }]);
});

test('moduleProblem wants a small module that runs without a browser', () => {
    const pad = '\n// x'.repeat(30);
    assert.equal(moduleProblem(`export function f() {}${pad}`), null);
    assert.match(moduleProblem('export function f() {}'), /lines/);
    assert.match(moduleProblem(`const a = 1;${pad}`), /exports nothing/);
    assert.match(moduleProblem(`export const f = () => document.title;${pad}`), /browser/);
    assert.match(moduleProblem(`export const f = (password) => password;${pad}`), /sensitive/);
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
