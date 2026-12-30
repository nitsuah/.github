// Backoffs and budgets for machines that share one router and one GitHub account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextCircuit, spreadOpen, CIRCUIT_BASE_MS } from './circuit.mjs';
import { parseRate } from './rate-gate.mjs';
import { pacedGh, SEARCH_WAIT_MS } from './search-pace.mjs';

test('backoffs are jittered so machines sharing a router or account do not retry together', () => {
    const rows = [1, 2, 3].map((n) => ({ id: `imp_${n}`, startedAt: `2026-12-30T09:0${n}:00Z`, endedAt: `2026-12-30T09:0${n}:30Z`, infra: 'api-error' }));
    const now = Date.parse('2026-12-30T10:00:00Z');
    assert.equal(Date.parse(nextCircuit({ rows, now }).openUntil), now + CIRCUIT_BASE_MS);
    const open = nextCircuit({ rows, now });
    assert.equal(Date.parse(spreadOpen(open, {}, { now, rand: () => 1 }).openUntil), now + CIRCUIT_BASE_MS * 1.25);
    assert.equal(spreadOpen(open, open, { now, rand: () => 1 }), open, 'a window already set is not moved');
    const pauses = [];
    const gh = pacedGh(() => (pauses.length ? { status: 0 } : { status: 1, stderr: 'secondary rate limit' }), { pause: (ms) => pauses.push(ms), env: {}, jitter: () => 1 });
    gh(['search', 'prs']);
    assert.equal(pauses[0], SEARCH_WAIT_MS * 1.5);
});

test('the GraphQL budget is read, since issue and PR views spend it', () => {
    const r = parseRate(JSON.stringify({ resources: { core: { remaining: 9, reset: 5 }, graphql: { remaining: 0, reset: 6 } } }));
    assert.deepEqual(r.graphql, { remaining: 0, reset: 6 });
});

