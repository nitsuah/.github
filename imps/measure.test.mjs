import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measure, readTranscript, render, sinceMs } from './measure.mjs';
import { summarizeRun } from './run-summary.mjs';

let id = 0;
const call = (name, input, out, { error = false, at = 0, ms = 0 } = {}) => {
    const use = `t${++id}`;
    return [
        { type: 'assistant', _ts: at, message: { content: [{ type: 'tool_use', id: use, name, input }] } },
        { type: 'user', _ts: at + ms, message: { content: [{ type: 'tool_result', tool_use_id: use, is_error: error, content: out }] } },
    ];
};
const runtest = { command: 'node /kit/runtest.mjs' };
const EVENTS = [
    ...call('Edit', {}, 'String to replace not found in file.', { error: true }),
    ...call('Edit', {}, 'No changes to make: old_string and new_string are exactly the same.', { error: true }),
    ...call('Edit', {}, 'ok'),
    ...call('Bash', runtest, '── test exit 1', { error: true, ms: 4000 }),
    ...call('Bash', runtest, 'runtest: no file changed since the last run\n── test exit 1', { error: true }),
    ...call('Write', {}, [{ type: 'text', text: 'This Write would replace all 500 lines of a.mjs' }], { error: true, ms: 1000 }),
    ...call('Bash', { command: 'npm test' }, 'Denied, and it will be denied every time: tests run only through runtest', { error: true }),
    { type: 'system', subtype: 'permission_denied' },
];

test('a transcript yields failed Edits by kind, repeated tests, refusals and the last test result', () => {
    const t = readTranscript(EVENTS);
    assert.deepEqual(t.editFails, { 'text not found': 1, 'no change': 1 });
    assert.deepEqual([t.edits, t.testRepeats, t.writeRefused, t.commandsRefused, t.lastTest, t.testMs, t.toolMs], [3, 1, 1, 2, 'red', 4000, 1000]);
});

const row = (over) => ({ startedAt: '2026-12-27T10:00:00Z', metrics: { end: 'success', durationMs: 10000, toolTurns: 4, thinkCap: { requests: 10, capped: 1 } }, gate: { pass: true }, ...over });
const ROWS = [
    row({}),
    row({ transcript: 'x', metrics: { end: 'killed-timeout', durationMs: 900000, toolTurns: 18, thinkCap: { requests: 20, capped: 8 } }, gate: { pass: false, reasons: ['tests exit 1', 'outside scope a/b.js'] } }),
    row({ metrics: { end: 'brief-broken' } }),
    row({ startedAt: '2026-11-01T00:00:00Z' }),
    { startedAt: '2026-12-27T10:00:00Z' },
];

test('the tables count finished model runs since the date, with or without their transcripts', () => {
    const s = measure(ROWS, { from: sinceMs('2026-12-24'), read: (p) => (p === 'x' ? EVENTS : null) });
    assert.deepEqual([s.runs, s.passed, s.timedOut, s.transcripts], [2, 1, 1, 1]);
    assert.deepEqual(s.timedOutLastTest, { red: 1 });
    assert.deepEqual(s.gateFailures, { 'tests exit N': 1, 'outside scope': 1 });
    assert.deepEqual([s.thinkCap.requests, s.thinkCap.capped, s.thinkCap.atLeast7], [30, 9, { runs: 1, passed: 0 }]);
    const out = render(s);
    assert.match(out, /Passed the gate \| 1 \(50%\)/);
    assert.match(out, /1 of 2 transcripts/);
    assert.match(out, /Tokens in \/ out \| the router reported none/);
});

test('sinceMs takes spans, dates and all, and refuses anything else', () => {
    assert.equal(sinceMs('all'), 0);
    assert.equal(sinceMs('2h', 10 * 3600e3), 8 * 3600e3);
    assert.throws(() => sinceMs('yesterday'), /use 24h/);
});

test('one command prints the tables from a home directory ledger and its transcripts', (t) => {
    const home = mkdtempSync(join(tmpdir(), 'measure-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, 'a.jsonl'), EVENTS.slice(0, 2).map((e) => JSON.stringify(e)).join('\n'));
    writeFileSync(join(home, 'a.resume1.jsonl'), EVENTS.slice(2, 4).map((e) => JSON.stringify(e)).join('\n'));
    writeFileSync(join(home, 'runs.jsonl'), JSON.stringify(row({ transcript: join(home, 'a.jsonl') })) + '\n');
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('./measure.mjs', import.meta.url)), '--json'], { encoding: 'utf8', env: { ...process.env, IMPS_HOME: home } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).editFails, { 'text not found': 1, 'no change': 1 });
});

test('tokens come from the replies when the result event reports none', () => {
    const reply = { type: 'assistant', message: { id: 'm1', usage: { input_tokens: 100, output_tokens: 7 }, content: [] } };
    const s = summarizeRun([reply, reply, { type: 'result', subtype: 'success', usage: { input_tokens: 0, output_tokens: 0 } }]);
    assert.deepEqual([s.tokens.input, s.tokens.output, s.unmetered], [100, 7, false]);
});
