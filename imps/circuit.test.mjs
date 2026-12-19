// node --test imps/*.test.mjs
import { PROBE_MAX_TOKENS } from './router-config.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeReason, routerHealth, trailingStalls, nextCircuit, readCircuit, writeCircuit, requeueCap, CIRCUIT_BASE_MS } from './circuit.mjs';

test('probeReason names the failure without any body or key', () => {
    assert.equal(probeReason({ status: 200 }), 'ok');
    assert.equal(probeReason({ status: 429 }), 'rate-limited');
    assert.equal(probeReason({ status: 503 }), 'upstream-503');
    assert.equal(probeReason({ status: 401 }), 'auth');
    assert.equal(probeReason({ status: 400 }), 'http-400');
    assert.equal(probeReason({ error: Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }) }), 'timeout');
    assert.equal(probeReason({ error: Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) }), 'refused');
    assert.equal(probeReason({ error: new Error('fetch failed') }), 'network');
});

test('routerHealth: reason, status, health endpoint; keyless never probes', async () => {
    const calls = [];
    const fake = (map) => async (url, opts) => {
        calls.push(url);
        const r = map(url);
        if (r instanceof Error) throw r;
        return { ok: r >= 200 && r < 300, status: r };
    };
    assert.deepEqual(await routerHealth({ baseUrl: 'http://x/v1', key: '', fetchImpl: fake(() => 200) }), { ok: false, reason: 'no-key', status: null, latencyMs: 0, health: 'skipped' });
    assert.equal(calls.length, 0);
    const ok = await routerHealth({ baseUrl: 'http://x/v1', key: 'k', fetchImpl: fake(() => 200) });
    assert.equal(ok.ok, true);
    assert.equal(ok.health, 'ok');
    assert.deepEqual(calls, ['http://x/api/health', 'http://x/v1/messages']);
    const limited = await routerHealth({ baseUrl: 'http://x/v1', key: 'k', fetchImpl: fake((u) => (u.endsWith('/api/health') ? 200 : 429)) });
    assert.equal(limited.ok, false);
    assert.equal(limited.reason, 'rate-limited');
    assert.equal(limited.status, 429);
    const down = await routerHealth({ baseUrl: 'http://x/v1', key: 'k', fetchImpl: fake(() => Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })) });
    assert.equal(down.reason, 'refused');
    assert.equal(down.health, 'down');
    assert.doesNotMatch(JSON.stringify(down), /"k"/);
});

const row = (i, infra = null, machine = 'YOKAI') => ({ id: `r${i}`, startedAt: new Date(1_000_000 + i * 60_000).toISOString(), endedAt: 'x', machine, ...(infra ? { infra } : {}) });

test('trailingStalls counts only the newest consecutive stall rows on this machine', () => {
    const rows = [row(1, 'router-stall'), row(2), row(3, 'silent-timeout'), row(4, 'transport'), row(5, 'router-stall', 'OTHER')];
    assert.deepEqual(trailingStalls(rows, 'YOKAI').map((r) => r.id), ['r4', 'r3']);
    assert.equal(trailingStalls([row(1, 'model-switch')], 'YOKAI').length, 0);
});

test('nextCircuit opens at 3 stalls, backs off 15 → 30 min on a re-trip, and closes on a good run', () => {
    const now = Date.parse(row(10).startedAt);
    const three = [row(1), row(2, 'router-stall'), row(3, 'silent-timeout'), row(4, 'api-error')];
    const a = nextCircuit({ rows: three, now, machine: 'YOKAI' });
    assert.equal(a.open, true);
    assert.equal(a.level, 0);
    assert.equal(Date.parse(a.openUntil) - now, CIRCUIT_BASE_MS);
    // Same rows again while open: unchanged, no re-trip.
    const a2 = nextCircuit({ rows: three, prev: a, now: now + 60_000, machine: 'YOKAI' });
    assert.equal(a2.open, true);
    assert.equal(a2.openUntil, a.openUntil);
    // Window elapsed, same rows: closes (nothing new to count) but remembers the level.
    const later = Date.parse(a.openUntil) + 1;
    const a3 = nextCircuit({ rows: three, prev: a, now: later, machine: 'YOKAI' });
    assert.equal(a3.open, false);
    // A fresh stall right after: level 1, 30 min.
    const four = [...three, row(30, 'router-stall')];
    const b = nextCircuit({ rows: four, prev: a3, now: later + 1, machine: 'YOKAI' });
    assert.equal(b.open, true);
    assert.equal(b.level, 1);
    assert.equal(Date.parse(b.openUntil) - (later + 1), 2 * CIRCUIT_BASE_MS);
    // A good run resets everything.
    const c = nextCircuit({ rows: [...four, row(40)], prev: b, now: later + 2, machine: 'YOKAI' });
    assert.equal(c.open, false);
    assert.equal(c.level, 0);
});

test('readCircuit/writeCircuit round-trip; missing file is {}', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imps-circuit-'));
    try {
        assert.deepEqual(readCircuit(dir), {});
        writeCircuit(dir, { open: true, level: 1 });
        assert.deepEqual(readCircuit(dir), { open: true, level: 1 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('requeueCap: default 2, env beats config, 0 allowed, junk falls back', () => {
    assert.equal(requeueCap({}, {}), 2);
    assert.equal(requeueCap({ IMPS_REQUEUE_CAP: '5' }, { requeueCap: 1 }), 5);
    assert.equal(requeueCap({}, { requeueCap: 0 }), 0);
    assert.equal(requeueCap({ IMPS_REQUEUE_CAP: 'lots' }), 2);
});

test('routerHealth probes with room to answer (a tiny cap ends reasoning models empty and 9router falls through)', async () => {
    let body = null;
    const fake = async (url, opts) => { if (url.endsWith('/messages')) body = JSON.parse(opts.body); return { ok: true, status: 200 }; };
    await routerHealth({ baseUrl: 'http://x/v1', key: 'k', fetchImpl: fake });
    assert.equal(body.max_tokens, PROBE_MAX_TOKENS);
    assert.ok(PROBE_MAX_TOKENS >= 256);
});
