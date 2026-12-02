// node --test imps/*.test.mjs
// runClaude's router-stall watchdog and stderr capture, against a fake CLI (.github#499/#500).
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempHome = mkdtempSync(join(tmpdir(), 'imps-watchdog-'));
const previousHome = process.env.IMPS_HOME;
process.env.IMPS_HOME = tempHome;
const { runClaude, watchPollMs } = await import('./runner.mjs');
const { failurePointBlock } = await import('./lib.mjs');

after(() => {
    if (previousHome === undefined) delete process.env.IMPS_HOME;
    else process.env.IMPS_HOME = previousHome;
    rmSync(tempHome, { recursive: true, force: true });
});

function fake(name, body) {
    const script = join(tempHome, `${name}.mjs`);
    writeFileSync(script, ['#!/usr/bin/env node', "const emit = (e) => process.stdout.write(JSON.stringify(e) + '\\n');", body].join('\n'));
    chmodSync(script, 0o755);
    return script;
}

async function run(bin, watchdog, extra = {}) {
    const prev = process.env.IMPS_CLAUDE_BIN;
    process.env.IMPS_CLAUDE_BIN = bin;
    try {
        return await runClaude({ cwd: tempHome, prompt: 'p', model: 'MAX', tools: [], minutes: 0.5, budget: 0.1, transcript: join(tempHome, `${Date.now()}.jsonl`), watchdog, ...extra });
    } finally {
        if (prev === undefined) delete process.env.IMPS_CLAUDE_BIN;
        else process.env.IMPS_CLAUDE_BIN = prev;
    }
}

const skip = process.platform === 'win32';

test('no model reply: the watchdog stops the run as router-stall and keeps the redacted stderr', { skip }, async () => {
    const bin = fake('silent', [
        "emit({ type: 'system', subtype: 'init', tools: [] });",
        "process.stderr.write('API Error: 429 Too Many Requests, retrying in 8s ANTHROPIC_API_KEY=sk-abcdefghijklmnopqrstuv\\n');",
        'setInterval(() => {}, 1000);',
    ].join('\n'));
    const t0 = Date.now();
    const m = await run(bin, { firstReplySec: 1, idleSec: 1 });
    assert.ok(Date.now() - t0 < 10_000, 'stopped well before the wall clock');
    assert.equal(m.end, 'router-stall');
    assert.deepEqual(m.watchdog, { kind: 'first-reply', sec: 1 });
    assert.equal(m.firstReplyMs, null);
    assert.match(m.finalText, /^Router stall: no model reply within 1s/);
    assert.match(m.stderrTail, /429 Too Many Requests/);
    assert.doesNotMatch(m.stderrTail, /sk-abc/);
    const block = failurePointBlock({ metrics: m });
    assert.match(block, /"watchdog":"first-reply"/);
});

test('a tool round-trip then router silence: the idle limit stops the run and records time to first reply', { skip }, async () => {
    const bin = fake('idle', [
        "emit({ type: 'assistant', message: { model: 'm', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: {} }] } });",
        "emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'file' }] } });",
        'setInterval(() => {}, 1000);',
    ].join('\n'));
    const m = await run(bin, { firstReplySec: 30, idleSec: 1 });
    assert.equal(m.end, 'router-stall');
    assert.equal(m.watchdog.kind, 'idle');
    assert.ok(m.firstReplyMs >= 0 && m.firstReplyMs < 5_000);
    assert.equal(m.toolTurns, 1);
});

test('a long tool call (tool_use with no result yet) does not trip the idle limit', { skip }, async () => {
    const bin = fake('longtool', [
        "emit({ type: 'assistant', message: { model: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } });",
        "setTimeout(() => { emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });",
        "  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 2 }) + '\\n', () => process.exit(0)); }, 2500);",
    ].join('\n'));
    const m = await run(bin, { firstReplySec: 30, idleSec: 1 });
    assert.equal(m.end, 'success');
});

test('a result written while handling the watchdog SIGTERM (even success) keeps router-stall', { skip }, async () => {
    const bin = fake('termresult', [
        "emit({ type: 'system', subtype: 'init', tools: [] });",
        "process.on('SIGTERM', () => { process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'bye', num_turns: 0 }) + '\\n', () => process.exit(0)); });",
        'setInterval(() => {}, 1000);',
    ].join('\n'));
    const m = await run(bin, { firstReplySec: 1, idleSec: 1 });
    assert.equal(m.end, 'router-stall');
    assert.deepEqual(m.watchdog, { kind: 'first-reply', sec: 1 });
});

test('a result that arrived first keeps its end even if the CLI then lingers past the idle limit', { skip }, async () => {
    const bin = fake('linger', [
        "process.on('SIGTERM', () => {});",
        "emit({ type: 'assistant', message: { model: 'm', content: [{ type: 'text', text: 'hi' }] } });",
        "emit({ type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 1 });",
        "setTimeout(() => process.exit(0), 2500);",
    ].join('\n'));
    const m = await run(bin, { firstReplySec: 1, idleSec: 1 });
    assert.equal(m.end, 'success');
    assert.equal(m.watchdog, undefined);
});

test('a tool event buffered after the watchdog fired does not replace the stall with a turn cap', { skip }, async () => {
    const bin = fake('stallthencap', [
        "emit({ type: 'assistant', message: { model: 'm', content: [{ type: 'tool_use', id: 'a1', name: 'Read', input: {} }] } });",
        "emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'x' }] } });",
        "process.on('SIGTERM', () => { emit({ type: 'assistant', message: { model: 'm', content: [{ type: 'tool_use', id: 'a2', name: 'Read', input: {} }] } }); setTimeout(() => process.exit(0), 50); });",
        'setInterval(() => {}, 1000);',
    ].join('\n'));
    const m = await run(bin, { firstReplySec: 30, idleSec: 1 }, { maxTurns: 1 });
    assert.equal(m.end, 'router-stall');
    assert.deepEqual(m.watchdog, { kind: 'idle', sec: 1 });
});

test('stderr keeps a multibyte character split across chunks', { skip }, async () => {
    const bin = fake('splitutf8', [
        "const b = Buffer.from('caf\u00e9 boom');",
        "process.stderr.write(b.subarray(0, 4), () => setTimeout(() => process.stderr.write(b.subarray(4), () => setTimeout(() => process.exit(3), 50)), 100));",
    ].join('\n'));
    const m = await run(bin, { firstReplySec: 30, idleSec: 30 });
    assert.match(m.stderrTail, /caf\u00e9 boom/);
});

test('a model-switch stop keeps model-switched even if the watchdog fires while the child lingers', { skip }, async () => {
    const bin = fake('switchstall', [
        "process.on('SIGTERM', () => {});",
        "emit({ type: 'assistant', message: { model: 'vendor/model-a', content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: {} }] } });",
        "emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] } });",
        "emit({ type: 'assistant', message: { model: 'vendor/model-b', content: [{ type: 'text', text: 'x' }] } });",
        "setTimeout(() => process.exit(0), 2500);",
    ].join('\n'));
    const m = await run(bin, { firstReplySec: 30, idleSec: 1 });
    assert.equal(m.end, 'model-switched');
    assert.equal(m.watchdog, undefined);
});

test('a normal run is untouched by the watchdog', { skip }, async () => {
    const bin = fake('ok', [
        "emit({ type: 'assistant', message: { model: 'm', content: [{ type: 'text', text: 'hi' }] } });",
        "process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 1 }) + '\\n', () => process.exit(0));",
    ].join('\n'));
    const m = await run(bin, { firstReplySec: 5, idleSec: 5 });
    assert.equal(m.end, 'success');
    assert.equal(m.watchdog, undefined);
    assert.equal(m.stderrTail, undefined);
});

test('watchPollMs scales with the shortest active limit, bounded 250 ms .. 5 s', () => {
    assert.equal(watchPollMs({ firstReplySec: 1, idleSec: 0 }), 250);
    assert.equal(watchPollMs({ firstReplySec: 360, idleSec: 480 }), 5_000);
    assert.equal(watchPollMs({ firstReplySec: 0, idleSec: 0 }), 5_000);
    assert.equal(watchPollMs({ firstReplySec: 8, idleSec: 0 }), 2_000);
});
