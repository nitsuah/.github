// node --test imps/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { tailSweepDue } from './lib.mjs';
import { prioritizeCandidates, answeredFirstOn, THREAD_MARK } from './bugbot-lib.mjs';

const now = Date.parse('2026-12-02T08:30:00Z');
const ago = (min) => now - min * 60000;

test('tail sweep: only after a first sweep at least minGapMin old; kill switches', () => {
    assert.equal(tailSweepDue({ env: {}, lastSweepAt: ago(25), now }).ok, true);
    assert.match(tailSweepDue({ env: {}, lastSweepAt: ago(4), now }).reason, /< 10/);
    assert.equal(tailSweepDue({ env: {}, lastSweepAt: 0, now }).ok, false);
    assert.equal(tailSweepDue({ env: { IMPS_BUGBOT_TAIL: '0' }, lastSweepAt: ago(25), now }).ok, false);
    assert.equal(tailSweepDue({ env: { IMPS_BUGBOT_TAIL: 'false' }, lastSweepAt: ago(25), now }).ok, false);
    assert.equal(tailSweepDue({ env: { IMPS_BUGBOT: '0' }, lastSweepAt: ago(25), now }).ok, false);
    assert.equal(tailSweepDue({ env: {}, lastSweepAt: ago(6), now, minGapMin: 5 }).ok, true);
});

const thread = (answered) => ({ isResolved: false, comments: [{ body: `${THREAD_MARK} finding` }, ...(answered ? [{ body: 'Fixed in abc.' }] : [])] });

test('answered threads first, then the usual order; switchable', async () => {
    const prs = [
        { number: 1, stalled: true, labels: [{ name: 'imp' }], checksGreen: true, headAt: '2026-12-02T07:00:00Z', threads: [] },
        { number: 2, stalled: false, labels: [], checksGreen: true, headAt: '2026-12-02T07:10:00Z', threads: [thread(true)] },
        { number: 3, stalled: true, labels: [], checksGreen: false, headAt: '2026-12-02T07:20:00Z', threads: [thread(false)] },
    ];
    assert.deepEqual((await prioritizeCandidates(prs, { answeredFirst: true })).map((p) => p.number), [2, 1, 3]);
    assert.deepEqual((await prioritizeCandidates(prs, { answeredFirst: false })).map((p) => p.number), [1, 3, 2]);
    assert.equal(answeredFirstOn({}), true);
    assert.equal(answeredFirstOn({ IMPS_BUGBOT_ANSWERED_FIRST: '0' }), false);
    const resolved = { ...prs[1], threads: [{ ...thread(true), isResolved: true }] };
    assert.deepEqual((await prioritizeCandidates([prs[0], resolved], { answeredFirst: true })).map((p) => p.number), [1, 2]);
});

test('dispatch runs the tail sweep under the sweep lock, main cycle only', () => {
    const d = readFileSync(new URL('./dispatch.mjs', import.meta.url), 'utf8');
    const tail = d.indexOf('tailSweepDue({ env: process.env, lastSweepAt: lastBugbotSweepAt })');
    assert.ok(tail > d.indexOf("if (overflow) process.exit(0);"), 'after the overflow exit');
    assert.ok(tail < d.indexOf('rsiDue({'), 'before RSI and the heartbeat');
    assert.match(d.slice(tail, tail + 600), /acquire\(SWEEP_LOCK[\s\S]*await bugbotSweep\(\);\s*releaseLock\(SWEEP_LOCK, lockInfo\)/);
    assert.match(d, /lastBugbotSweepAt = Date\.now\(\);/);
});
