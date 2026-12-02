import test from 'node:test';
import assert from 'node:assert/strict';
import { FEED_DEFAULTS, draftProblems, feedHold, fedOutcome, parseVerdict, repoPaused } from './feed-lib.mjs';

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
    const t = { title: 'test(math): half covers text and zero input', why: 'half has no tests; these pin its numeric and text behavior.', edits: [], tests: ['- half(4) gives 2', '- half(0) gives 0'] };
    assert.deepEqual(draftProblems(t, {}, undefined, true), []);
    assert.deepEqual(draftProblems({ ...t, title: 'fix(math): half covers text and zero input' }, {}, undefined, true), ['a test-only brief must have a test: title']);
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
