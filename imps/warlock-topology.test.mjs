import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { swarmChecks, workerChecks, SWARM_STALE_MS } from './warlock-topology.mjs';

const tmp = (t) => {
    const d = mkdtempSync(join(tmpdir(), 'imps-topology-'));
    t.after(() => rmSync(d, { recursive: true, force: true }));
    return d;
};
const failed = (rows) => rows.filter((r) => !r.ok).map((r) => r.name);

test('a machine without a swarm or a worker pipeline passes', (t) => {
    assert.deepEqual(failed(swarmChecks(tmp(t))), []);
    assert.deepEqual(failed(workerChecks(null)), []);
    assert.deepEqual(failed(workerChecks(tmp(t))), []);
});

test('swarm: missing briefs, a stale lock and a broken ledger line fail', (t) => {
    const home = tmp(t);
    mkdirSync(join(home, 'swarm'));
    writeFileSync(join(home, 'swarm.lock'), JSON.stringify({ pid: 1 }));
    writeFileSync(join(home, 'swarm', 'ledger.jsonl'), '{}\n{oops\n');
    assert.deepEqual(failed(swarmChecks(home, { pidAlive: () => false })), ['swarm lock', 'swarm LEAD.md', 'swarm QUEUE.md', 'swarm ledger readable']);
    writeFileSync(join(home, 'swarm', 'LEAD.md'), 'x');
    writeFileSync(join(home, 'swarm', 'QUEUE.md'), 'x');
    writeFileSync(join(home, 'swarm', 'ledger.jsonl'), '{}\n');
    assert.deepEqual(failed(swarmChecks(home, { pidAlive: () => true })), []);
    assert.deepEqual(failed(swarmChecks(home, { pidAlive: () => true, now: Date.now() + SWARM_STALE_MS + 60_000 })), ['swarm lock']);
});

test('worker files must parse when present', (t) => {
    const dir = tmp(t);
    mkdirSync(join(dir, 'runs'));
    writeFileSync(join(dir, 'runs', 'queue.json'), '[');
    writeFileSync(join(dir, 'runs', 'hints.json'), '{}');
    assert.deepEqual(failed(workerChecks(dir)), ['vuln queue.json']);
});

test('warlock runs both sets of checks', () => {
    const src = readFileSync(new URL('./warlock.mjs', import.meta.url), 'utf8');
    assert.match(src, /results\.push\(\.\.\.swarmChecks\(HOME\), \.\.\.workerChecks\(vulnDir\(\)\)\)/);
});
