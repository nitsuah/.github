import test from 'node:test';
import assert from 'node:assert/strict';
import { taskKey } from './feed-tasks.mjs';
import { FEED_DEFAULTS, fedElsewhere, buildBrief, criticPrompt, draftPrompt, draftProblems, pickPrompt, testPrompt, feedHold, fedOutcome, parseVerdict, pauseReason, repoPaused, defines, testProblems, unusedAdditions, epicDone } from './feed-lib.mjs';

test('feedHold stops on a full queue, the cap, an open circuit or a failing router', () => {
    const now = Date.parse('2026-12-02T08:00:00Z');
    const rows = (infra, ok) => [...Array(infra).fill({ infra: 'model-switch' }), ...Array(ok).fill({})].map((r) => ({ ...r, startedAt: '2026-12-02T07:30:00Z' }));
    assert.equal(feedHold({ ready: 2, filedToday: 0, rows: rows(1, 4), now }), null);
    assert.match(feedHold({ ready: 6, filedToday: 0, now }), /queue has 6/);
    assert.match(feedHold({ ready: 0, filedToday: 16, now }), /daily cap/);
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
    assert.equal(fedOutcome({ state: 'OPEN', labels: ['imp:split'] }), 'failed', 'felguard gave up on it');
    assert.equal(fedOutcome({ state: 'CLOSED', stateReason: 'COMPLETED', labels: ['imp:split'] }), 'done');
});

test('parseVerdict fails closed', () => {
    assert.equal(parseVerdict('VERDICT: ok\nFine.').ok, true);
    assert.equal(parseVerdict('**VERDICT:** reject\nAlready done.').ok, false);
    assert.equal(parseVerdict('Looks ok to me').ok, false);
    assert.equal(parseVerdict('').ok, false);
});

test('draftProblems: an exact draft passes; each way a draft is loose is named', () => {
    const contents = { 'app/b.js': 'export function half(n) {\n    return n / 2;\n}\n' };
    const ok = { title: 'fix(math): half returns 0 for text input', why: '`half` returns NaN for text, and callers add that into a total.', edits: [{ file: 'app/b.js', find: '    return n / 2;', replace: '    return Number.isFinite(n) ? n / 2 : 0;' }], tests: ['- half(4) gives 2', "- half('x') gives 0"] };
    assert.deepEqual(draftProblems(ok, contents), []);
    const bad = (patch, re, testOnly = false) => assert.ok(draftProblems({ ...ok, ...patch }, contents, undefined, testOnly).some((p) => re.test(p)), String(re));
    bad({ title: 'Make half better' }, /conventional title/);
    bad({ why: 'short' }, /no reason/);
    bad({ edits: [] }, /no FIND\/REPLACE/);
    bad({ tests: ['- one'] }, /1 test cases/);
    bad({ edits: [{ ...ok.edits[0], find: 'nope' }] }, /matches app\/b\.js 0 times/);
    bad({ edits: [{ ...ok.edits[0], file: 'app/c.js' }] }, /was not picked/);
    bad({ edits: [{ ...ok.edits[0], replace: ok.edits[0].find }] }, /changes nothing/);
    bad({ why: `${ok.why} <!-- x -->` }, /fence or an HTML comment/);
    bad({ tests: [...ok.tests, '- or similar'] }, /hedges/);
});

test('draftProblems: a test-only brief has no edits and a test: title', () => {
    const src = { 'b.js': 'export function half(n) {\n    return n / 2;\n}\n' };
    const t = { title: 'test(math): half covers text and zero input', why: 'half has no tests; these pin its numeric and text behavior.', edits: [], tests: ['- half(4) gives 2', '- half(0) gives 0'] };
    assert.deepEqual(draftProblems(t, src, undefined, true), []);
    assert.deepEqual(draftProblems({ ...t, title: 'fix(math): half covers text and zero input' }, src, undefined, true), ['a test-only brief must have a test: title']);
    assert.ok(draftProblems({ ...t, edits: [{ file: 'a.js', find: 'a', replace: 'b' }] }, { 'a.js': 'a' }, undefined, true).includes('a test-only brief must not edit code'));
});

test('draftProblems counts edit lines without the trailing newline', () => {
    const contents = { 'a.js': 'x\n' };
    const d = (replace) => ({ title: 'fix(a): make x into y and z for the reader', why: 'x is wrong for every caller of a.js, they need y and z.', edits: [{ file: 'a.js', find: 'x', replace }], tests: ['- one', '- two'] });
    const over = (r) => draftProblems(d(r), contents, { ...FEED_DEFAULTS, maxEditLines: 2 }).some((p) => /over 2 lines/.test(p));
    assert.equal(over('y\nz\n'), false);
    assert.equal(over('y\nz'), false);
    assert.equal(over('y\nz\nw'), true);
});

test('buildBrief writes the work order: front matter, the steps, the tests and the commands with files filled in', () => {
    const draft = { title: 'fix(math): half', why: 'half returns NaN for text.', edits: [{ file: 'app/b.js', find: 'return n / 2;', replace: 'return Number(n) / 2 || 0;' }], tests: ['- half(4) gives 2', "- half('x') gives 0"] };
    const recipe = { test: 'npx vitest run {tests}', lint: 'npx eslint {files}' };
    const b = buildBrief({ repo: 'fire', issue: 7, draft, pick: { test: 'tests/b.test.mjs', sources: ['app/b.js'] }, recipe, testExists: false });
    assert.match(b, /^---\nrepo: fire\nissue: 7\nmaxLines: 80\nallow: app\/b\.js,tests\/b\.test\.mjs\ntest: npx vitest run tests\/b\.test\.mjs\nlint: npx eslint app\/b\.js tests\/b\.test\.mjs\n---\n/);
    assert.match(b, /1\. In `app\/b\.js`, find:\n~~~\nreturn n \/ 2;\n~~~\nand replace it with:\n~~~\nreturn Number\(n\) \/ 2 \|\| 0;\n~~~/);
    assert.match(b, /Create `tests\/b\.test\.mjs`, in the style[\s\S]*- half\('x'\) gives 0/);
    const t = buildBrief({ repo: 'fire', issue: 8, draft: { ...draft, edits: [] }, pick: { test: 'tests/b.test.mjs', sources: ['app/b.js'] }, recipe: { test: 'npm test' }, testExists: true });
    assert.match(t, /Test only: `app\/b\.js` must not change/);
    assert.match(t, /Add to `tests\/b\.test\.mjs`, using its existing helpers/);
    assert.doesNotMatch(t, /^lint:/m);
});

test('the prompts carry the inputs they are built from', () => {
    const contents = { 'app/b.js': 'export const half = (n) => n / 2;' };
    const p = pickPrompt({ repo: 'fire', items: [{ text: 'Fix half for text' }], tree: 'app/b.js', recipe: { ext: '.mjs' } });
    assert.match(p, /fire's TASKS\.md[\s\S]*ending in \.mjs[\s\S]*1\. Fix half for text[\s\S]*# Files\napp\/b\.js$/);
    for (const q of [testPrompt({ repo: 'fire', pick: { sources: ['app/b.js'], test: 'tests/b.test.mjs' }, contents, example: '' }), draftPrompt({ repo: 'fire', item: { text: 'Fix half for text' }, pick: { sources: ['app/b.js'], test: 'tests/b.test.mjs' }, contents, testText: '' })]) {
        assert.match(q, /fire/);
        assert.match(q, /=== app\/b\.js\nexport const half/);
    }
    assert.match(criticPrompt({ item: { title: 'x', text: 'x' }, brief: 'BRIEF', contents, testOnly: true }), /a case calls something that is not exported[\s\S]*VERDICT: ok[\s\S]*# Work order\nBRIEF/);
    assert.match(criticPrompt({ item: { title: 'x', text: 'x' }, brief: 'BRIEF', contents }), /the change is already in the files/);
});

test('the repo pause runs from when the failures became known, not when the issues were filed (CodeRabbit on #551)', () => {
    const now = Date.parse('2026-12-06T08:00:00Z');
    const old = (outcomeAt) => ({ repo: 'fire', outcome: 'failed', at: '2026-12-02T00:00:00Z', outcomeAt });
    assert.equal(repoPaused([old('2026-12-06T07:00:00Z'), old('2026-12-06T07:00:00Z')], 'fire', now), true);
    assert.equal(repoPaused([old(undefined), old(undefined)], 'fire', now), false, 'without outcomeAt the filing time is used');
    assert.equal(repoPaused([old('2026-12-06T07:00:00Z'), { repo: 'fire', outcome: 'rolled-back', at: '2026-12-06T07:00:00Z' }], 'fire', now), false, 'a rolled-back filing is not a failure');
});

test('defines finds JS, TS and Python definitions, never a use, an import or an export list', () => {
    const yes = ['export function half(n) {', 'export async function half(n) {', 'def half(n):', 'class half {', 'const half = (n) => n / 2;', 'export const half = async (n) => n;', 'class A {\n  async half(n) {\n  }\n}', 'export default {\n  half: (n) => n,\n};', 'module.exports = { one: 1, half: (n) => n };', '    async def half(n):', 'export default async function half(n) {', 'export abstract class half {', 'const url = "http://x";\nfunction half(n) {'];
    const no = ['import { half } from "./b.js";', '__all__ = [\n    "half",\n]', 'const x = half(3);', 'if (half(3)) {\n}', 'a.half = (n) => n;', 'function halfway(n) {', 'return half(n);', '// function half(n) { return n; }', '/*\n * def half(n):\n */', '# def half(n):', 'const ready = true; // function half(n) {}', 'value = 1  # def half(n):', 'go(); // half = (n) => n'];
    for (const t of yes) assert.equal(defines(t, 'half'), true, t);
    for (const t of no) assert.equal(defines(t, 'half'), false, t);
    assert.equal(defines('const $x = () => 1;', '$x'), true);
});

test('testProblems: tests must call something that exists, and not the same call every time', () => {
    const src = ['def align(text):\n    return None\n'];
    assert.deepEqual(testProblems(['- align("A") gives 1', '- align("B") gives 2'], src), []);
    assert.deepEqual(testProblems(['- render(<Card />) gives a button', '- fireEvent.click(button) gives /solo', '- screen.getByText("Play") gives the link'], src), [], 'Testing Library');
    assert.deepEqual(testProblems(['- align("A") gives 1', '- mask("B") gives 2', '- mask("C") gives 2'], src), ['the tests call mask, which no file here defines']);
    assert.deepEqual(testProblems(['- align("A") gives "x"', '- align("A") starts with "x" gives true'], src), ['every test makes the same call']);
    assert.deepEqual(testProblems(['- api.mask(1) gives 1', '- api.mask(1) gives 1'], src), ['the tests call mask, which no file here defines', 'every test makes the same call']);
    assert.deepEqual(testProblems(['- align(a) with a mock returning [] gives 0', '- align(a) with a mock returning [1] gives 1'], src), []);
    assert.deepEqual(testProblems(['- Math.max(1, 2) gives 2', '- align("A") gives 1'], src), []);
    assert.deepEqual(testProblems(['- an empty list gives 0', '- one row gives 1'], src), [], 'prose cases are left to the reviewer');
    assert.deepEqual(testProblems(['- align(shuffle("A")) gives 1', '- align("B").length gives 2'], src), [], 'only the call under test counts');
});

test('epicDone returns gh calls to comment and close a finished epic', () => {
    const calls = epicDone({ parent: 583, slug: 'o/r', threshold: 400 });
    assert.equal(calls.length, 2);
    assert.equal(calls[0][0], 'issue');
    assert.equal(calls[0][1], 'comment');
    assert.equal(calls[0][2], '583');
    assert.equal(calls[0][3], '-R');
    assert.equal(calls[0][4], 'o/r');
    assert.equal(calls[0][5], '--body');
    assert.match(calls[0][6], /400 lines/);
    assert.deepEqual(calls[1], ['issue', 'close', '583', '-R', 'o/r', '--reason', 'completed']);
});

test('epicDone returns empty array when parent or slug is missing', () => {
    assert.deepEqual(epicDone({ parent: null, slug: 'o/r' }), []);
    assert.deepEqual(epicDone({ parent: 583, slug: null }), []);
    assert.deepEqual(epicDone({}), []);
});

test('unusedAdditions names what an edit adds to an existing file and nothing uses', () => {
    const before = { 'a.js': 'export function a() {\n    return 1;\n}\n' };
    const add = (tail, rest = {}) => unusedAdditions({ ...before, ...rest }, { 'a.js': `${before['a.js']}${tail}` });
    assert.deepEqual(add('export function b() {\n    return 2;\n}\n'), ['b']);
    assert.deepEqual(add('function b() {\n    return 2;\n}\nexport { a, b };\n'), ['b']);
    assert.deepEqual(add('const b = () => 2;\nexport const c = b();\n'), ['c']);
    assert.deepEqual(unusedAdditions(before, { 'a.js': 'export function a() {\n    return b();\n}\nfunction b() {\n    return 2;\n}\n' }), []);
    assert.deepEqual(unusedAdditions({ ...before, 'use.js': 'a();\n' }, { 'a.js': `${before['a.js']}export function b() {}\n`, 'use.js': "import { b } from './a.js';\nb();\n" }), []);
    const py = { 'm.py': '__all__ = [\n    "a",\n]\n\ndef a():\n    return 1\n' };
    assert.deepEqual(unusedAdditions(py, { 'm.py': '__all__ = [\n    "a",\n    "b",\n]\n\ndef a():\n    return 1\n\ndef b():\n    return 2\n' }), ['b']);
    assert.deepEqual(unusedAdditions({ 'new.js': null }, { 'new.js': 'export function b() {}\n' }), [], 'a new file is for a later slice to use');
    assert.deepEqual(unusedAdditions(before, {}), []);
    assert.deepEqual(add('export async function GET() {\n    return a();\n}\n'), [], 'the framework calls it');
    assert.deepEqual(unusedAdditions(py, { 'm.py': `${py['m.py']}\n@app.get("/b")\ndef b():\n    return a()\n` }), [], 'a decorator registers it');
});

test('a paused repo says which issues failed and what lifts the pause (#1113)', () => {
    const now = Date.parse('2026-12-10T00:00:00Z');
    const f = (issue, outcome, extra = {}) => ({ repo: 'fire', issue, outcome, at: '2026-12-09T08:00:00Z', ...extra });
    assert.equal(pauseReason([f(4, 'failed'), f(7, 'failed', { outcomeAt: '2026-12-09T12:30:00Z' })], 'fire', now), 'paused: 2 of its last 3 fed issues failed (#4, #7); lifts 2026-12-12T12:30Z');
    assert.equal(pauseReason([f(4, 'failed'), f(7, 'failed'), f(8, ''), f(9, '')], 'fire', now), 'paused: 2 of its last 3 fed issues failed (#4, #7); lifts 2026-12-12T08:00Z, or sooner if #8, #9 close as done');
    assert.doesNotMatch(pauseReason([f(4, 'failed'), f(7, 'failed'), f(8, '')], 'fire', now), /sooner/, 'one more done still leaves two failures in the last three');
});

test('fedElsewhere learns what another machine filed from the issues themselves, once', () => {
    const fed = (number, source, over = {}) => ({ number, title: `t${number}`, created_at: '2027-01-01T00:00:00Z', body: `Why.\n\n${source}\n\nFiled by the imps feeder.`, ...over });
    const issues = [fed(1, 'From TASKS.md: Add a **cache** (#9)'), fed(2, 'Part of #40.'), fed(3, 'Part of #41.'), fed(4, 'No test file covers `app/a.js`.'), fed(5, 'One slice of a TASKS.md item: Big thing'),
        fed(6, 'From TASKS.md: known already'), fed(7, 'From TASKS.md: a PR', { pull_request: {} }), { number: 8, title: 'by hand', body: 'From TASKS.md: x' }, { number: 9, title: 'no body', body: null }];
    const got = fedElsewhere(issues, 'fire', [{ repo: 'fire', issue: 6 }, { repo: 'vhs', issue: 1 }], new Set([41]));
    assert.deepEqual(got.map((f) => [f.issue, f.key]), [[1, taskKey('Add a cache')], [2, 'issue-40'], [3, 'epic-41'], [4, taskKey('app/a.js')], [5, taskKey('Big thing')]]);
    assert.ok(got.every((f) => f.repo === 'fire' && f.outcome === ''));
});
