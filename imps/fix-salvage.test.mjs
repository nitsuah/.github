import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { answeredOnly, feedbackLeft, freshGate, salvageDecisions, salvageOn, withoutEmptyFixes } from './fix-salvage.mjs';
import { promptNeedsStdin, PROMPT_ARG_MAX } from './runner.mjs';

const d = (id, kind, action = null) => ({ id, kind, action, reply: '', answered: action !== null });

test('a passing gate answers CI items; threads and comments stay open', () => {
    const out = salvageDecisions([d('ci:test', 'ci'), d('T1', 'thread'), d('T2', 'thread', 'pushback'), d('c1', 'comment')]);
    assert.deepEqual(out.map((x) => [x.id, x.action, x.answered]), [['ci:test', 'fix', true], ['T1', null, false], ['T2', 'pushback', true], ['c1', null, false]]);
    assert.deepEqual(answeredOnly(out).map((x) => x.id), ['ci:test', 'T2']);
    assert.equal(feedbackLeft(out), true);
    assert.equal(feedbackLeft([d('T2', 'thread', 'fix')]), false);
});

test('a claimed fix with no commit leaves the item open', () => {
    const claims = [d('ci:test', 'ci', 'fix'), d('T1', 'thread', 'fix'), d('T2', 'thread', 'pushback')];
    assert.deepEqual(withoutEmptyFixes(claims, false).map((x) => x.answered), [false, false, true]);
    assert.equal(withoutEmptyFixes(claims, true), claims);
});

test('a run that never started has nothing to salvage, and the kill switch works', () => {
    assert.equal(salvageOn({ end: 'killed-max-turns' }, [], {}), true);
    assert.equal(salvageOn({ end: 'spawn-failed' }, [], {}), false);
    assert.equal(salvageOn({ end: 'killed-max-turns' }, [], { IMPS_FIX_SALVAGE: '0' }), false);
});

test('a round an unapproved model worked on is never salvaged', () => {
    const ultra = 'nvidia/nemotron-3-ultra-550b-a55b';
    assert.equal(salvageOn({ end: 'killed-max-turns', served: [ultra] }, ['nemotron'], {}), true);
    assert.equal(salvageOn({ end: 'killed-max-turns', served: [ultra, 'x/unknown-model-7b'] }, ['nemotron'], {}), false);
    assert.equal(salvageOn({ end: 'model-switched', served: [ultra] }, ['nemotron'], {}), false);
});

test('only a gate result written now, for this commit, counts', () => {
    const at = '2026-12-02T22:00:00.000Z';
    const startedAt = Date.parse('2026-12-02T21:59:00Z');
    const gate = { pass: true, reasons: [], head: 'b', at };
    assert.equal(freshGate(gate, { head: 'b', startedAt }), gate);
    assert.equal(freshGate(gate, { head: 'c', startedAt }).pass, false, 'another commit');
    assert.equal(freshGate(gate, { head: 'b', startedAt: Date.parse(at) + 1 }).pass, false, 'left over from an earlier gate');
    assert.equal(freshGate(undefined, { head: 'b', startedAt }).pass, false);
});

test('a prompt too long for a command line goes through stdin', () => {
    assert.equal(promptNeedsStdin('x'.repeat(PROMPT_ARG_MAX)), false);
    assert.equal(promptNeedsStdin('x'.repeat(PROMPT_ARG_MAX + 1)), true);
    const src = readFileSync(new URL('./runner-claude.mjs', import.meta.url), 'utf8');
    assert.match(src, /if \(viaStdin\) child\.stdin\.end\(prompt\);/);
    assert.match(src, /if \(!viaStdin\) args\.splice\(1, 0, prompt\);/);
});

test('a fix round gets the configured turn cap of a first run, not a smaller fixed one', () => {
    const src = readFileSync(new URL('./fix.mjs', import.meta.url), 'utf8');
    assert.match(src, /maxTurns: resolveMaxTurns\(readHomeConfig\(\)\),/);
});

test('fix.mjs gates an incomplete round before it drops the work, and never replies for an unanswered item', () => {
    const src = readFileSync(new URL('./fix.mjs', import.meta.url), 'utf8').replace(/\r/g, '');
    assert.ok(src.indexOf('autoCommitScoped(r.worktree') < src.indexOf('if (incomplete && !salvaged)'));
    assert.match(src, /for \(const d of answeredOnly\(decisions\)\)/);
    assert.match(src, /if \(g\) update\(id, \{ gate: r\.gate \|\| null \}\);/);
});
