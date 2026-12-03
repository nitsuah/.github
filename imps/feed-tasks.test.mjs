import test from 'node:test';
import assert from 'node:assert/strict';
import { moduleProblem, parseDraft, parsePick, parseTasks, pickProblem, recipeFrom, taskKey, taskSkipReason, untestedModules, bestRecipe } from './feed-tasks.mjs';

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
    assert.match(why('Wire `model-manifest.json` into model loading or retire it'), /offers a choice/);
    assert.match(why('Wire `model-manifest.json` into model loading or add a loader'), /offers a choice/);
    assert.match(why('Either cache the list or fetch it each time'), /offers a choice/);
    assert.equal(why('Let `parseTags` add or remove one tag'), null);
    assert.equal(why('Return null for an empty or missing name'), null);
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
    assert.equal(bestRecipe([merged], 'fire', [recipe.test]), null, 'a command the gate found broken is never copied again');
    for (const filter of ['-k bearing', '--grep half', '--testNamePattern=half', '-t half', '-t=half']) assert.equal(recipeFrom(merged.replace(/(npx vitest run [^"]*)"/, `$1 ${filter}"`), 'fire'), null, filter);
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

test('parseDraft reads the title, reason, every FIND/REPLACE edit and the test list', () => {
    const d = parseDraft(answer);
    assert.equal(d.title, 'fix(math): half returns 0 for text input');
    assert.match(d.why, /returns NaN for text/);
    assert.deepEqual(d.edits, [{ file: 'app/b.js', find: '    return n / 2;', replace: '    return Number.isFinite(n) ? n / 2 : 0;' }]);
    assert.deepEqual(d.tests, ['- half(4) gives 2', "- half('x') gives 0"]);
    assert.equal(contents['app/b.js'].split(d.edits[0].find).length - 1, 1, 'the FIND matches the picked source once');
    // CRLF, a fenced block, a second edit and `*` bullets all parse.
    const two = `${answer.replace('TESTS:', 'FILE: `app/a.js`\n```js\n<<<<<<< FIND\nx\n=======\ny\n>>>>>>> REPLACE\nTESTS:').replace('- half(4)', '* half(4)')}`.replace(/\n/g, '\r\n');
    const t = parseDraft(two);
    assert.deepEqual(t.edits.map((e) => [e.file, e.find, e.replace]), [['app/b.js', '    return n / 2;', '    return Number.isFinite(n) ? n / 2 : 0;'], ['app/a.js', 'x', 'y']]);
    assert.equal(t.tests[0], '- half(4) gives 2');
    // Missing sections and broken markers give empty parts, not a throw.
    assert.deepEqual(parseDraft('TITLE: x'), { title: 'x', why: '', edits: [], tests: [] });
    assert.deepEqual(parseDraft(answer.replace('=======', '==')).edits, []);
    assert.deepEqual(parseDraft().edits, []);
});

test('a done subtask hides its own details, not the open sibling after it (CodeRabbit on #541)', () => {
    const [item] = parseTasks('- [ ] Fix parser\n  - [x] Previous check\n    - manual verification completed\n  - [ ] Add regression\n    - for the empty input\n');
    assert.equal(item.text, 'Fix parser\n- [ ] Add regression\n- for the empty input');
    assert.equal(taskSkipReason(item), null);
});

test('a malformed edit block is dropped without swallowing the valid one after it (CodeRabbit on #541)', () => {
    const bad = ['FILE: app/a.js', '<<<<<<< FIND', 'x', '==', 'y', '>>>>>>> REPLACE'];
    const good = ['FILE: app/b.js', '<<<<<<< FIND', '    return n / 2;', '=======', '    return 0;', '>>>>>>> REPLACE'];
    assert.deepEqual(parseDraft(['TITLE: t', ...bad, ...good, 'TESTS:', '- a'].join('\n')).edits, [{ file: 'app/b.js', find: '    return n / 2;', replace: '    return 0;' }]);
});

test('pickProblem takes a .tsx test on a .ts command only where the repo has .tsx tests', () => {
    const ts = { ext: '.ts' };
    const files = ['lib/a.ts', 'tests/a.test.ts', 'tests/b.test.tsx'];
    const why = (test, tree = files, recipe = ts) => pickProblem({ sources: ['lib/a.ts'], test }, tree, recipe);
    assert.equal(why('tests/theme.test.tsx'), null);
    assert.equal(why('tests/theme.test.ts'), null);
    assert.match(why('tests/theme.test.tsx', files.slice(0, 2)), /does not match the repo's \.ts test command/);
    assert.match(why('tests/theme.test.js'), /does not match/);
    assert.match(why('tests/theme.test.ts', files, { ext: '.tsx' }), /does not match/);
});
