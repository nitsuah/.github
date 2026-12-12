import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failurePoint, failurePointBlock, isNpmEnotempty, exitHint, failureDiagnosticSummary, summarizeRun } from './lib.mjs';

const ultra = 'nvidia/nemotron-3-ultra-550b-a55b';
const asst = (name, input = {}) => ({ type: 'assistant', message: { model: ultra, content: [{ type: 'tool_use', name, input }] } });

test('summarizeRun keeps the last tool names, runtest calls and the last error kind', () => {
    const s = summarizeRun([
        asst('Read', { file_path: 'a.js' }), asst('Grep'), asst('Edit'),
        { type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'String to replace not found' }] } },
        asst('Bash', { command: 'node .github/imps/runtest.mjs' }), asst('Read'), asst('Read'), asst('Bash', { command: 'node ../imps/runtest.mjs' }),
    ]);
    assert.deepEqual(s.lastTools, ['Grep', 'Edit', 'Bash', 'Read', 'Read', 'Bash']);
    assert.equal(s.testRuns, 2);
    assert.equal(s.lastErrorKind, 'edit-miss');
    // tool inputs never reach the summary
    assert.ok(!JSON.stringify(s.lastTools).includes('a.js'));
});

test('failurePoint: a watchdog stop with no edit is the explore phase', () => {
    const fp = failurePoint({ metrics: { end: 'no-edit-timeout', noEditTurns: 20, firstEditTurn: null, served: [ultra], tools: { Read: 12, Grep: 6, Bash: 3 } }, gate: { reasons: ['no commits', 'tests not run'] } });
    assert.equal(fp.phase, 'explore');
    assert.match(fp.why, /no Edit\/Write in 20 tool turns/);
    assert.match(fp.why, /18 reads\/searches, 3 shell calls/);
});

test('failurePoint: edits made but never committed is the commit phase', () => {
    assert.equal(failurePoint({ metrics: { firstEditTurn: 5, served: [ultra], tools: { Edit: 3 } }, gate: { reasons: ['edits left uncommitted'] } }).phase, 'commit');
    assert.equal(failurePoint({ metrics: { firstEditTurn: 5, served: [ultra], tools: { Edit: 1 } }, gate: { reasons: ['no commits', 'tests not run'] } }).phase, 'commit');
});

test('failurePoint: committed work with failing tests is the test phase, and names exit 217', () => {
    const fp = failurePoint({ metrics: { firstEditTurn: 4, served: [ultra], tools: { Edit: 2 }, testRuns: 3 }, gate: { reasons: ['tests exit 217'], testExit: 217 } });
    assert.equal(fp.phase, 'test');
    assert.match(fp.why, /tests exit 217 after 3 runtest/);
    assert.match(fp.why, /npm ENOTEMPTY/);
});

test('failurePoint: a model switch does not hide a real gate reason', () => {
    const two = [ultra, 'nvidia/nemotron-3.5-lightning:free'];
    assert.equal(failurePoint({ metrics: { served: two, firstEditTurn: 3, tools: { Edit: 1 } }, gate: { reasons: ['outside scope CHANGELOG.md', 'outside scope package.json'] } }).phase, 'scope');
    assert.match(failurePoint({ metrics: { served: two, firstEditTurn: 3, tools: { Edit: 1 } }, gate: { reasons: ['outside scope CHANGELOG.md', 'outside scope package.json'] } }).why, /CHANGELOG\.md/);
    assert.equal(failurePoint({ metrics: { served: two, firstEditTurn: 4, tools: { Edit: 2 }, testRuns: 1 }, gate: { reasons: ['tests exit 1'], testExit: 1 } }).phase, 'test');
    assert.equal(failurePoint({ metrics: { served: two, tools: {} }, gate: { reasons: ['no commits', 'tests not run'] } }).phase, 'router');
    assert.equal(failurePoint({ metrics: { served: [ultra], firstEditTurn: 3, tools: { Edit: 1 } }, gate: { reasons: ['served model mismatch: wanted X'] } }).phase, 'router');
});

test('failurePoint: router, scope and lint phases', () => {
    assert.equal(failurePoint({ metrics: { served: [ultra, 'nvidia/nemotron-3.5-lightning:free'], tools: {} }, gate: { reasons: ['no commits'] } }).phase, 'router');
    assert.equal(failurePoint({ metrics: { served: ['<synthetic>'], tools: {} }, gate: { reasons: [] } }).phase, 'router');
    assert.equal(failurePoint({ metrics: { served: [ultra], firstEditTurn: 3, tools: { Edit: 1 } }, gate: { reasons: ['diff 205 lines > 180'] } }).phase, 'scope');
    assert.equal(failurePoint({ metrics: { served: [ultra], firstEditTurn: 3, tools: { Edit: 1 } }, gate: { reasons: ['lint exit 1'] } }).phase, 'lint');
    assert.equal(failurePoint({}).phase, 'explore');
    // committed through Bash (no Edit/Write recorded): the test result decides, not "explore"
    assert.equal(failurePoint({ metrics: { firstEditTurn: null, served: [ultra], tools: { Bash: 5 } }, gate: { reasons: ['tests exit 1'], testExit: 1 } }).phase, 'test');
});

test('failurePointBlock: readable line plus a parseable imp-run record with no inputs and no comment terminator', () => {
    const row = {
        metrics: { end: 'no-edit-timeout', noEditTurns: 20, turns: 21, toolTurns: 21, toolErrors: 2, errorKinds: { 'missing-path': 2 }, lastErrorKind: 'missing-path', lastTools: ['Read', 'Grep', 'Read'], testRuns: 0, served: [ultra], tools: { Read: 14, Grep: 7 }, durationMs: 300000 },
        gate: { reasons: ['no commits', 'tests not run'], lines: 0, files: [] },
    };
    const md = failurePointBlock(row);
    assert.match(md, /\*\*Failure point:\*\* explore/);
    assert.match(md, /last tools: Read → Grep → Read/);
    const json = md.match(/<!-- imp-run (\{.*\}) -->/)[1];
    assert.ok(!json.includes('--'));
    const rec = JSON.parse(json);
    assert.equal(rec.v, 1);
    assert.equal(rec.phase, 'explore');
    assert.equal(rec.firstEditTurn, null);
    const withNull = JSON.parse(failurePointBlock({ metrics: { firstEditTurn: null, noEditTurns: null, testRuns: 0, served: [ultra], tools: {} }, gate: {} }).match(/<!-- imp-run (\{.*\}) -->/)[1]);
    assert.equal(withNull.firstEditTurn, null);
    assert.equal(withNull.noEditTurns, null);
    assert.equal(withNull.testRuns, 0);
    assert.equal(rec.diffLines, 0);
    assert.equal(rec.minutes, 5);
    const odd = failurePointBlock({ metrics: { end: 'a--b', served: [ultra], tools: {} }, gate: {} });
    assert.equal(JSON.parse(odd.match(/<!-- imp-run (\{.*\}) -->/)[1]).end, 'a--b');
    assert.ok(!odd.match(/<!-- imp-run (\{.*\}) -->/)[1].includes('--'));
});

test('isNpmEnotempty and exitHint name npm ENOTEMPTY (exit 217)', () => {
    assert.equal(isNpmEnotempty(217), true);
    assert.equal(isNpmEnotempty(1, 'npm ERR! code ENOTEMPTY'), true);
    assert.equal(isNpmEnotempty(0, 'ENOTEMPTY'), false);
    assert.equal(isNpmEnotempty(1, 'AssertionError'), false);
    assert.match(exitHint(217), /npm ENOTEMPTY/);
});

test('failureDiagnosticSummary falls back to the exit-code hint when no diagnostic was parsed', () => {
    const s = failureDiagnosticSummary({ testExit: 217, testEnd: { exitCode: 217, diagnostic: { kind: 'unknown' } } });
    assert.match(s, /Diagnostic summary/);
    assert.match(s, /test: exit 217 = npm ENOTEMPTY/);
    assert.match(failureDiagnosticSummary({ testExit: 1, testEnd: { exitCode: 1 } }), /unavailable/);
});

test('nmVolumes finds the shared node_modules volumes a brief command mounts', async () => {
    const { nmVolumes } = await import('./lib.mjs');
    assert.deepEqual(nmVolumes('docker run --rm -v "{wt}:/app" -v imp-nm-vigil:/app/node_modules -w /app node:22 sh -c "npm ci"'), ['imp-nm-vigil']);
    assert.deepEqual(nmVolumes('docker run --mount type=volume,source=imp-nm-a.b,target=/x z'), ['imp-nm-a.b']);
    assert.deepEqual(nmVolumes('docker run --rm -v "{wt}:/app" node:22 npm test'), []);
});

test('waitForFreeVolumes waits while a container holds the volume, bounded and fail-open', async () => {
    const { waitForFreeVolumes } = await import('./runner.mjs');
    const cmd = 'docker run -v imp-nm-vigil:/app/node_modules x';
    let busy = 2;
    const slept = [];
    const waited = waitForFreeVolumes(cmd, { ps: () => busy--, sleep: (ms) => slept.push(ms), pollMs: 10, log: () => {} });
    assert.equal(waited, 20);
    assert.deepEqual(slept, [10, 10]);
    assert.equal(waitForFreeVolumes(cmd, { ps: () => 1, sleep: () => {}, pollMs: 10, maxMs: 30, log: () => {} }), 30);
    assert.equal(waitForFreeVolumes('npm test', { ps: () => { throw new Error('not called'); }, log: () => {} }), 0);
});
