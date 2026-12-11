// node --test imps/*.test.mjs   (no deps)
// Tests for run-summary.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRun, errorKind, repeatFailureGuard, writeStreamJsonMessage } from './lib.mjs';

test('summarizeRun counts turns, tool errors, denials, tokens and model switches', () => {
    const ev = [
        { type: 'assistant', _ts: 1000, message: { model: 'a', content: [{ type: 'tool_use', name: 'Edit' }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: '<tool_use_error>String to replace not found in file.' }] } },
        { type: 'system', subtype: 'permission_denied' },
        { type: 'assistant', _ts: 4000, message: { model: 'b', content: [{ type: 'tool_use', name: 'Read' }] } },
        { type: 'assistant', _ts: 5000, message: { model: 'a', content: [] } },
        { type: 'result', subtype: 'error_max_budget_usd', is_error: true, num_turns: 3, duration_ms: 9000, total_cost_usd: 3.1,
            result: 'gave up', usage: { input_tokens: 700, output_tokens: 5, cache_read_input_tokens: 0 } },
    ];
    const s = summarizeRun(ev);
    assert.equal(s.turns, 3);
    assert.equal(s.toolErrors, 1);
    assert.deepEqual(s.errorKinds, { 'edit-miss': 1 });
    assert.equal(s.denials, 1);
    assert.deepEqual(s.served, ['a', 'b']);
    assert.equal(s.modelSwitches, 2);
    assert.deepEqual(s.tools, { Edit: 1, Read: 1 });
    assert.equal(s.tokens.input, 700);
    assert.equal(s.end, 'error_max_budget_usd');
    assert.deepEqual(s.turnMs, { max: 3000, median: 3000 });
});

test('errorKind buckets common tool failures', () => {
    assert.equal(errorKind('pre-commit hook failed\nFatalError: git failed'), 'hook-fail');
    assert.equal(errorKind('husky - pre-commit script failed (code 1)'), 'hook-fail');
    assert.equal(errorKind('String to replace not found in file.'), 'edit-miss');
    assert.equal(errorKind('File has not been read yet. Read it first'), 'edit-unread');
    assert.equal(errorKind('Exit code 1\nnpm ERR!'), 'command-failed');
    assert.equal(errorKind('Permission to use Bash has been denied'), 'denied');
    assert.equal(errorKind('This command requires approval'), 'denied');
    assert.equal(errorKind('InputValidationError: Edit failed: The required parameter `new_string` is missing'), 'bad-tool-call');
    assert.equal(errorKind('Exit code 2 grep: C:Usersajharcode: No such file or directory'), 'missing-path');
    assert.equal(errorKind('something odd'), 'other');
});

test('summarizeRun records context size, first edit and whether tokens were metered', () => {
    const asst = (name) => ({ type: 'assistant', message: { model: 'm', content: [{ type: 'tool_use', name, input: {} }] } });
    const killed = summarizeRun([{ type: 'system', subtype: 'init', tools: [1, 2], slash_commands: [], skills: [] }, asst('Read'), asst('Edit')]);
    assert.deepEqual(killed.init, { tools: 2, slashCommands: 0, skills: 0 });
    assert.equal(killed.firstEditTurn, 2);
    assert.equal(killed.unmetered, true); // no result event: no usage numbers
    const done = summarizeRun([asst('Read'), { type: 'result', subtype: 'success', num_turns: 1, usage: { input_tokens: 5 } }]);
    assert.equal(done.unmetered, false);
    assert.equal(done.firstEditTurn, null);
});

// repeatFailureGuard tests
test('repeatFailureGuard: disabled mode (no state passed) is a no-op', () => {
    assert.equal(repeatFailureGuard('edit-miss'), null);
    assert.equal(repeatFailureGuard('command-failed'), null);
    assert.equal(repeatFailureGuard('unknown-kind'), null);
});

test('repeatFailureGuard: third same-kind failure produces exactly one nudge', () => {
    const state = { counts: new Map(), nudged: new Set() };
    assert.equal(repeatFailureGuard('edit-miss', state), null, '1st: no nudge');
    assert.equal(repeatFailureGuard('edit-miss', state), null, '2nd: no nudge');
    const nudge3 = repeatFailureGuard('edit-miss', state);
    assert.ok(nudge3 && nudge3.includes('edit-miss'), '3rd: nudge with kind');
    assert.equal(repeatFailureGuard('edit-miss', state), null, '4th: no repeat nudge');
    assert.equal(repeatFailureGuard('edit-miss', state), null, '5th: no repeat nudge');
});

test('repeatFailureGuard: two allowed kinds tracked independently', () => {
    const state = { counts: new Map(), nudged: new Set() };
    repeatFailureGuard('edit-miss', state);
    repeatFailureGuard('edit-miss', state);
    repeatFailureGuard('command-failed', state);
    repeatFailureGuard('command-failed', state);
    const nudge1 = repeatFailureGuard('edit-miss', state);
    const nudge2 = repeatFailureGuard('command-failed', state);
    assert.ok(nudge1 && nudge1.includes('edit-miss'));
    assert.ok(nudge2 && nudge2.includes('command-failed'));
    assert.notEqual(nudge1, nudge2);
});

test('repeatFailureGuard: counter saturates at 5, signatures capped to allowlist size, other/unknown kinds ignored', () => {
    const state = { counts: new Map(), nudged: new Set() };
    for (let i = 0; i < 10; i++) repeatFailureGuard('edit-miss', state);
    assert.equal(state.counts.get('edit-miss'), 5, 'counter saturated at 5');
    assert.equal(state.counts.size, 1, 'only tracked kinds counted');
    assert.equal(repeatFailureGuard('other', state), null, 'unknown kind ignored');
    assert.equal(repeatFailureGuard('denied', state), null, 'non-allowlist kind ignored');
    assert.equal(state.counts.size, 1, 'non-allowlist kinds do not add signatures');
});

test('repeatFailureGuard: nudge text contains only normalized kind, never raw text or secrets', () => {
    const state = { counts: new Map(), nudged: new Set() };
    repeatFailureGuard('timeout', state);
    repeatFailureGuard('timeout', state);
    const nudge = repeatFailureGuard('timeout', state);
    assert.ok(nudge && nudge.includes('timeout'));
    assert.ok(!nudge.includes('secret'));
    assert.ok(!nudge.includes('password'));
    assert.ok(!nudge.includes('token'));
    assert.ok(!nudge.includes('/path/'));
    assert.ok(!nudge.includes('raw error'));
});

test('writeStreamJsonMessage writes one JSONL message when the stream accepts it', () => {
    const state = { disabled: false, closed: false };
    const writes = [];
    const message = { type: 'user', message: { role: 'user', content: 'hello' } };
    const stream = { writable: true, write: (line) => { writes.push(line); return true; } };
    assert.equal(writeStreamJsonMessage(stream, message, state), true);
    assert.deepEqual(writes, [JSON.stringify(message) + '\n']);
    assert.equal(state.disabled, false);
});

test('writeStreamJsonMessage disables further writes on backpressure without throwing', () => {
    const state = { disabled: false, closed: false };
    let writes = 0;
    const stream = { writable: true, write: () => { writes++; return false; } };
    const message = { type: 'user', message: { role: 'user', content: 'nudge' } };
    assert.equal(writeStreamJsonMessage(stream, message, state), false);
    assert.equal(state.disabled, true);
    assert.equal(writeStreamJsonMessage(stream, message, state), false);
    assert.equal(writes, 1);
});

test('writeStreamJsonMessage disables further writes when the writer throws', () => {
    const state = { disabled: false, closed: false };
    const stream = { writable: true, write: () => { throw new Error('pipe broken'); } };
    const message = { type: 'user', message: { role: 'user', content: 'nudge' } };
    assert.equal(writeStreamJsonMessage(stream, message, state), false);
    assert.equal(state.disabled, true);
    assert.doesNotThrow(() => writeStreamJsonMessage(stream, message, state));
});

test('writeStreamJsonMessage ignores a closed stream', () => {
    const state = { disabled: false, closed: true };
    let writes = 0;
    const stream = { writable: true, write: () => { writes++; return true; } };
    assert.equal(writeStreamJsonMessage(stream, {}, state), false);
    assert.equal(writes, 0);
});

test('summarizeRun retains streamed assistant notes when no result event arrives', () => {
    const summary = summarizeRun([
        { type: 'assistant', message: { model: 'model-a', content: [{ type: 'text', text: 'Initial analysis' }] } },
        { type: 'assistant', message: { model: 'model-a', content: [{ type: 'text', text: 'Final findings at the end' }] } },
    ]);
    assert.equal(summary.end, 'no-result');
    assert.match(summary.finalText, /Initial analysis/);
    assert.match(summary.finalText, /Final findings at the end/);
});

test('agentNotes prefers the full result event, then streamed assistant text, keeping the last 6000 chars', async () => {
    const { agentNotes } = await import('./lib.mjs');
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'imps-notes-'));
    const nl = String.fromCharCode(10);
    const long = 'x'.repeat(5000) + 'TAIL';
    const withResult = join(dir, 'a.jsonl');
    writeFileSync(withResult, [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'thinking' }] } }), JSON.stringify({ type: 'result', result: long })].join(nl));
    assert.ok(agentNotes(withResult).endsWith('TAIL'));
    assert.equal(agentNotes(withResult).length, 5004);
    const noResult = join(dir, 'b.jsonl');
    writeFileSync(noResult, [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'finding one' }] } }), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'finding two' }] } })].join(nl));
    assert.equal(agentNotes(noResult), 'finding one' + nl + 'finding two');
    assert.equal(agentNotes(join(dir, 'missing.jsonl'), 'fallback'), 'fallback');
});

test('foldChatStream accumulates deltas across chunk boundaries and keeps usage and model', async () => {
    const { foldChatStream } = await import('./lib.mjs');
    const ev = (o) => `data: ${JSON.stringify(o)}\n`;
    const all = ev({ model: 'm1', choices: [{ delta: { content: 'Hel' } }] }) + ev({ choices: [{ delta: { content: 'lo' } }] })
        + ev({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + ev({ usage: { prompt_tokens: 5, completion_tokens: 2 }, choices: [] }) + 'data: [DONE]\n';
    // split mid-line to prove partial lines are carried over
    let state = {};
    let rest = '';
    for (const piece of [all.slice(0, 17), all.slice(17, 60), all.slice(60)]) {
        ({ state, rest } = foldChatStream(state, rest + piece));
    }
    assert.equal(state.content, 'Hello');
    assert.equal(state.finish, 'stop');
    assert.equal(state.model, 'm1');
    assert.deepEqual(state.usage, { prompt_tokens: 5, completion_tokens: 2 });
    assert.equal(rest, '');
});
