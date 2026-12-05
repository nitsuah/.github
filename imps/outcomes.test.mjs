// node --test imps/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { outcomeWindow, isStalled, noticeOwed, lastNotice, circuitLine, STALLED_MARK, RECOVERED_MARK } from './outcomes.mjs';

const now = Date.parse('2026-12-01T20:00:00Z');
const at = (h) => new Date(now - h * 3600_000).toISOString();

test('outcomeWindow counts tried, produced and infra runs in the window; retried rows count once', () => {
    const rows = [
        { startedAt: at(10), endedAt: at(9.9), gate: { pass: true } },
        { startedAt: at(5), gate: { pass: false } },
        { startedAt: at(4), infra: 'router-stall' },
        { startedAt: at(3), retriedBy: 'x', gate: { pass: false } },
        { startedAt: at(1), pr: 'https://github.com/o/r/pull/1', endedAt: at(0.9) },
    ];
    assert.deepEqual(outcomeWindow(rows, now, 6), { hours: 6, attempted: 3, succeeded: 1, infra: 1, lastSuccessAt: at(0.9) });
});

test('isStalled: runs tried and none produced; idle is not stalled', () => {
    assert.equal(isStalled({ attempted: 5, succeeded: 0 }), true);
    assert.equal(isStalled({ attempted: 5, succeeded: 1 }), false);
    assert.equal(isStalled({ attempted: 1, succeeded: 0 }), false);
    assert.equal(isStalled({ attempted: 0, succeeded: 0 }), false);
});

test('one notice per stall and one per recovery', () => {
    assert.equal(noticeOwed('none', true), 'stalled');
    assert.equal(noticeOwed('stalled', true), null);
    assert.equal(noticeOwed('stalled', false), 'recovered');
    assert.equal(noticeOwed('recovered', false), null);
    assert.equal(noticeOwed('recovered', true), 'stalled');
    assert.equal(lastNotice(['hi', `${STALLED_MARK} x`, `${RECOVERED_MARK} y`]), 'recovered');
    assert.equal(lastNotice([`${RECOVERED_MARK}`, `${STALLED_MARK}`]), 'stalled');
});

test('circuitLine', () => {
    assert.equal(circuitLine({}), 'closed');
    assert.match(circuitLine({ open: true, openUntil: 'T', reason: '3 stalls' }), /open\*\* until T \(3 stalls\)/);
});

test('heartbeat --dry-run shows outcomes and the circuit', () => {
    const home = mkdtempSync(join(tmpdir(), 'imps-hb-'));
    try {
        const t = Date.now();
        const rows = [0.5, 1, 2].map((h, i) => ({ id: `r${i}`, startedAt: new Date(t - h * 3600_000).toISOString(), infra: 'silent-timeout', endedAt: new Date(t - h * 3600_000 + 60_000).toISOString() }));
        writeFileSync(join(home, 'runs.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
        writeFileSync(join(home, 'circuit.json'), JSON.stringify({ open: true, openUntil: '2099-01-01T00:00:00.000Z', reason: '3 consecutive router stalls' }));
        const out = execFileSync(process.execPath, [fileURLToPath(new URL('./heartbeat.mjs', import.meta.url)), '--dry-run'], { env: { ...process.env, IMPS_HOME: home, IMPS_HEARTBEAT: '1', IMPS_MACHINE: 'TEST' }, encoding: 'utf8' });
        assert.match(out, /\| runs \(last 6 h\) \| 3 tried, 0 produced, 3 infra \|/);
        assert.match(out, /\| outcome \| \*\*stalled\*\* \|/);
        assert.match(out, /\| circuit \| \*\*open\*\* until 2099/);
        assert.match(out, /\| reported at \| /, 'the watchdog still finds its timestamp row');
    } finally { rmSync(home, { recursive: true, force: true }); }
});
