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

async function run(bin, watchdog) {
    const prev = process.env.IMPS_CLAUDE_BIN;
    process.env.IMPS_CLAUDE_BIN = bin;
    try {
        return await runClaude({ cwd: tempHome, prompt: 'p', model: 'MAX', tools: [], minutes: 0.5, budget: 0.1, transcript: join(tempHome, `${Date.now()}.jsonl`), watchdog });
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

test('a reply then silence: the idle limit stops the run and records time to first reply', { skip }, async () => {
    const bin = fake('idle', [
        "emit({ type: 'assistant', message: { model: 'm', content: [{ type: 'tool_use', name: 'Read', input: {} }] } });",
        'setInterval(() => {}, 1000);',
    ].join('\n'));
    const m = await run(bin, { firstReplySec: 30, idleSec: 1 });
    assert.equal(m.end, 'router-stall');
    assert.equal(m.watchdog.kind, 'idle');
    assert.ok(m.firstReplyMs >= 0 && m.firstReplyMs < 5_000);
    assert.equal(m.toolTurns, 1);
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
