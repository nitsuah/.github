import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resumePrompt, runWithSwitchRecovery, servedLine, switchRecoverable, switchScoredInfra } from './switch-recover.mjs';

const NANO = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';
const ULTRA = 'nvidia/nemotron-3-ultra-550b-a55b';
const aborted = { end: 'model-switched', served: [NANO, ULTRA], modelSwitch: [NANO, ULTRA], toolTurns: 6, durationMs: 200_000 };
const fake = (...results) => {
    const calls = [];
    return { calls, run: async (prompt, n) => { calls.push({ prompt, n }); return results[n]; } };
};
const quiet = { log: () => {}, env: {} };

test('one switch: a second run on the served model resumes from the worktree and can produce', async () => {
    const f = fake(aborted, { end: 'success', served: [ULTRA], durationMs: 100_000, firstEditTurn: 2 });
    const m = await runWithSwitchRecovery(f.run, { ...quiet, prompt: 'BRIEF', diffStat: () => ' src/a.js | 4 ++--' });
    assert.equal(f.calls.length, 2);
    assert.match(f.calls[1].prompt, /^BRIEF\n[\s\S]*cut off because the model router switched models \(.*nano.* -> .*ultra.*\)[\s\S]*src\/a\.js \| 4[\s\S]*git diff/);
    assert.equal(m.end, 'success');
    assert.deepEqual(m.served, [ULTRA], 'the gate scores the resumed run by its own served list');
    assert.equal(m.durationMs, 300_000);
    assert.deepEqual(m.switchRecovery, { end: 'model-switched', models: [NANO, ULTRA], toolTurns: 6, durationMs: 200_000 });
});

test('two switches park as infra: the second abort is the run result; no third run', async () => {
    const f = fake(aborted, { ...aborted, modelSwitch: [ULTRA, NANO] });
    const m = await runWithSwitchRecovery(f.run, { ...quiet, prompt: 'B' });
    assert.equal(f.calls.length, 2);
    assert.equal(m.end, 'model-switched');
});

test('a switch before any edit that then stops is recoverable; a steady run and the kill switch are not', async () => {
    assert.equal(switchRecoverable({ end: 'success', continuedAfterSwitch: true, modelSwitch: [NANO, ULTRA], firstEditTurn: null }), true);
    assert.equal(switchRecoverable({ end: 'success', continuedAfterSwitch: true, modelSwitch: [NANO, ULTRA], firstEditTurn: 3 }), false);
    assert.equal(switchRecoverable({ end: 'success', served: [NANO] }), false);
    const f = fake(aborted);
    assert.equal((await runWithSwitchRecovery(f.run, { prompt: 'B', log: () => {}, env: { IMPS_SWITCH_RECOVER: '0' } })).end, 'model-switched');
    assert.equal(f.calls.length, 1);
    assert.match(resumePrompt('B', { models: [NANO, ULTRA] }), /made no edits/);
});

test('a failed gate on a switched run with no commits scores infra (kryptos#382), not gate-fail', () => {
    const kryptos = { metrics: { served: [NANO, ULTRA], continuedAfterSwitch: true, end: 'success' }, gate: { pass: false, reasons: ['no commits', 'tests not run'] } };
    assert.equal(switchScoredInfra(kryptos, {}), true);
    assert.equal(switchScoredInfra(kryptos, { IMPS_SWITCH_RECOVER: '0' }), false);
    assert.equal(switchScoredInfra({ metrics: { served: [NANO, ULTRA] }, gate: { reasons: ['tests failed'] } }, {}), true, 'an aborted switch is always infra');
    assert.equal(switchScoredInfra({ ...kryptos, gate: { reasons: ['tests failed'] } }, {}), false, 'committed work that fails its tests is the brief\'s');
    assert.equal(switchScoredInfra({ metrics: { served: [NANO] }, gate: { reasons: ['no commits'] } }, {}), false);
});

test('heartbeat shows what the router served on the newest run, and a recovered switch', () => {
    assert.equal(servedLine([]), 'none yet');
    const line = servedLine([{ model: 'MAX', startedAt: 't1', metrics: { served: [NANO] } }, { model: 'MAX', startedAt: 't2', metrics: { served: [ULTRA], switchRecovery: { models: [NANO, ULTRA] } } }, { metrics: {} }]);
    assert.equal(line, `\`${ULTRA}\` (requested \`MAX\`); switched ${NANO} → ${ULTRA}, recovered in-run at t2`);
    assert.match(servedLine([{ model: 'MAX', metrics: { served: [NANO, ULTRA] } }]), /switched .* → .*ultra.*at \?$/);
});

test('wiring: imp.mjs runs through the recovery, dispatch scores with it, the heartbeat shows it', () => {
    const src = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src('./imp.mjs'), /await runWithSwitchRecovery\(\(p, n\) => runClaude\(\{ cwd: wt, prompt: p,/);
    assert.match(src('./dispatch-work.mjs'), /if \(switched && switchScoredInfra\(row\)\)/);
    assert.match(src('./dispatch.mjs'), /await work\(i\);/);
    assert.match(src('./heartbeat.mjs'), /\| served \(last run\) \| \$\{servedLine\(rows\(\)\)\} \|/);
});

test('a recovered run is scored by its steady second run; the resume note says what happened', () => {
    const recovered = { metrics: { served: [ULTRA], switchRecovery: { models: [NANO, ULTRA] } }, gate: { pass: false, reasons: ['no commits'] } };
    assert.equal(switchScoredInfra(recovered, {}), false, 'a steady second run that commits nothing is the brief\'s failure');
    assert.equal(switchScoredInfra({ ...recovered, metrics: { ...recovered.metrics, served: [ULTRA, NANO] } }, {}), true, 'a second switch is infra');
    assert.match(resumePrompt('B', { models: [NANO, ULTRA], aborted: false }), /stopped without editing after the model router switched/);
    assert.match(resumePrompt('B', { models: [NANO, ULTRA] }), /was cut off/);
});

test('a throwing diffStat does not stop the recovery run', async () => {
    const f = fake(aborted, { end: 'success', served: [ULTRA] });
    const m = await runWithSwitchRecovery(f.run, { ...quiet, prompt: 'B', diffStat: () => { throw new Error('not a git repo'); } });
    assert.equal(m.end, 'success');
    assert.match(f.calls[1].prompt, /made no edits/);
});
