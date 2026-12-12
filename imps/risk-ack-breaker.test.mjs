/**
 * Tests for risk-ack-breaker.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ackLoss, suspendedReasons, mayAck } from './risk-ack-breaker.mjs';

test('ackLoss', () => {
  const owner = 'owner';
  const ack = { sha: 'abc123', at: '2026-01-10T12:00:00Z', reasons: ['CI workflow or action'] };

  // owner removing the ack after 2 days is a loss
  const loss1 = ackLoss({
    ack,
    event: { type: 'ack-removed', at: '2026-01-12T12:00:00Z', actor: 'owner' },
    owner
  });
  assert.deepEqual(loss1, { reasons: ['CI workflow or action'], at: '2026-01-12T12:00:00Z', type: 'ack-removed' });

  // a non-owner removing it is null
  const loss2 = ackLoss({
    ack,
    event: { type: 'ack-removed', at: '2026-01-12T12:00:00Z', actor: 'not-owner' },
    owner
  });
  assert.equal(loss2, null);

  // a revert by anyone after 3 days is a loss
  const loss3 = ackLoss({
    ack,
    event: { type: 'reverted', at: '2026-01-13T12:00:00Z', actor: 'anyone' },
    owner
  });
  assert.deepEqual(loss3, { reasons: ['CI workflow or action'], at: '2026-01-13T12:00:00Z', type: 'reverted' });

  // an event 15 days later is null
  const loss4 = ackLoss({
    ack,
    event: { type: 'ack-removed', at: '2026-01-25T12:00:00Z', actor: 'owner' },
    owner
  });
  assert.equal(loss4, null);

  // an event before the ack is null
  const loss5 = ackLoss({
    ack,
    event: { type: 'ack-removed', at: '2026-01-09T12:00:00Z', actor: 'owner' },
    owner
  });
  assert.equal(loss5, null);

  // a bad date is null
  const loss6 = ackLoss({
    ack: { ...ack, at: 'not-a-date' },
    event: { type: 'ack-removed', at: '2026-01-12T12:00:00Z', actor: 'owner' },
    owner
  });
  assert.equal(loss6, null);

  const loss7 = ackLoss({
    ack,
    event: { type: 'ack-removed', at: 'not-a-date', actor: 'owner' },
    owner
  });
  assert.equal(loss7, null);

  // reasons: [] is null
  const loss8 = ackLoss({
    ack: { ...ack, reasons: [] },
    event: { type: 'ack-removed', at: '2026-01-12T12:00:00Z', actor: 'owner' },
    owner
  });
  assert.equal(loss8, null);

  // unknown type is null
  const loss9 = ackLoss({
    ack,
    event: { type: 'unknown', at: '2026-01-12T12:00:00Z', actor: 'owner' },
    owner
  });
  assert.equal(loss9, null);

  // event exactly 14 days after ack is a loss (boundary: check uses >)
  const loss14 = ackLoss({
    ack,
    event: { type: 'ack-removed', at: '2026-01-24T12:00:00Z', actor: 'owner' },
    owner
  });
  assert.deepEqual(loss14, { reasons: ['CI workflow or action'], at: '2026-01-24T12:00:00Z', type: 'ack-removed' });

  // missing ack or event returns null
  assert.equal(ackLoss({ ack, event: null, owner }), null);
  assert.equal(ackLoss({ ack: null, event: { type: 'ack-removed', at: '2026-01-12T12:00:00Z', actor: 'owner' }, owner }), null);

  // case-insensitive actor/owner comparison
  const lossCase1 = ackLoss({
    ack,
    event: { type: 'ack-removed', at: '2026-01-12T12:00:00Z', actor: 'OWNER' },
    owner: 'owner'
  });
  assert.deepEqual(lossCase1, { reasons: ['CI workflow or action'], at: '2026-01-12T12:00:00Z', type: 'ack-removed' });

  const lossCase2 = ackLoss({
    ack,
    event: { type: 'ack-removed', at: '2026-01-12T12:00:00Z', actor: 'Owner' },
    owner: 'owner'
  });
  assert.deepEqual(lossCase2, { reasons: ['CI workflow or action'], at: '2026-01-12T12:00:00Z', type: 'ack-removed' });

  const lossCase3 = ackLoss({
    ack,
    event: { type: 'ack-removed', at: '2026-01-12T12:00:00Z', actor: 'owner' },
    owner: 'OWNER'
  });
  assert.deepEqual(lossCase3, { reasons: ['CI workflow or action'], at: '2026-01-12T12:00:00Z', type: 'ack-removed' });
});

test('suspendedReasons', () => {
  const now = Date.parse('2026-02-10T12:00:00Z');

  // two losses on A within 30 days suspend A
  const losses1 = [
    { reasons: ['A'], at: '2026-01-20T12:00:00Z', type: 'ack-removed' },
    { reasons: ['A'], at: '2026-01-25T12:00:00Z', type: 'ack-removed' }
  ];
  assert.deepEqual(suspendedReasons(losses1, now), ['A']);

  // one loss on A and one on B suspend neither
  const losses2 = [
    { reasons: ['A'], at: '2026-01-20T12:00:00Z', type: 'ack-removed' },
    { reasons: ['B'], at: '2026-01-25T12:00:00Z', type: 'ack-removed' }
  ];
  assert.deepEqual(suspendedReasons(losses2, now), []);

  // two losses on A where one is 31 days old suspend nothing
  const losses3 = [
    { reasons: ['A'], at: '2025-12-20T12:00:00Z', type: 'ack-removed' }, // 31+ days before now
    { reasons: ['A'], at: '2026-01-25T12:00:00Z', type: 'ack-removed' }
  ];
  assert.deepEqual(suspendedReasons(losses3, now), []);

  // loss exactly 30 days old is included (boundary: check uses < cutoff)
  const losses3b = [
    { reasons: ['A'], at: '2026-01-11T12:00:00Z', type: 'ack-removed' }, // exactly 30 days before now
    { reasons: ['A'], at: '2026-01-25T12:00:00Z', type: 'ack-removed' }
  ];
  assert.deepEqual(suspendedReasons(losses3b, now), ['A']);

  // a loss carrying ['A', 'B'] plus one carrying ['A'] suspends only A
  const losses4 = [
    { reasons: ['A', 'B'], at: '2026-01-20T12:00:00Z', type: 'ack-removed' },
    { reasons: ['A'], at: '2026-01-25T12:00:00Z', type: 'ack-removed' }
  ];
  assert.deepEqual(suspendedReasons(losses4, now), ['A']);

  // the result is sorted (each reason appears in 2 losses, so all qualify with max=2)
  const losses5 = [
    { reasons: ['A', 'B'], at: '2026-01-20T12:00:00Z', type: 'ack-removed' },
    { reasons: ['A', 'C'], at: '2026-01-22T12:00:00Z', type: 'ack-removed' },
    { reasons: ['B', 'C'], at: '2026-01-25T12:00:00Z', type: 'ack-removed' }
  ];
  assert.deepEqual(suspendedReasons(losses5, now), ['A', 'B', 'C']);

  // empty losses returns empty
  assert.deepEqual(suspendedReasons([], now), []);

  // null losses returns empty
  assert.deepEqual(suspendedReasons(null, now), []);

  // custom max and days
  const losses6 = [
    { reasons: ['A'], at: '2026-01-20T12:00:00Z', type: 'ack-removed' },
    { reasons: ['A'], at: '2026-01-25T12:00:00Z', type: 'ack-removed' }
  ];
  assert.deepEqual(suspendedReasons(losses6, now, { max: 3 }), []); // need 3, have 2
  assert.deepEqual(suspendedReasons(losses6, now, { max: 2, days: 10 }), []); // only 5 days window
});

test('mayAck', () => {
  // blocked lists only the suspended reasons
  const result1 = mayAck({ reasons: ['A', 'B', 'C'], suspended: ['B'] });
  assert.deepEqual(result1, { ok: false, blocked: ['B'] });

  // reasons: [] is ok
  const result2 = mayAck({ reasons: [], suspended: ['A', 'B'] });
  assert.deepEqual(result2, { ok: true, blocked: [] });

  // all ok when none suspended
  const result3 = mayAck({ reasons: ['A', 'B'], suspended: ['C'] });
  assert.deepEqual(result3, { ok: true, blocked: [] });

  // all blocked
  const result4 = mayAck({ reasons: ['A', 'B'], suspended: ['A', 'B'] });
  assert.deepEqual(result4, { ok: false, blocked: ['A', 'B'] });

  // suspended empty or undefined
  const result5 = mayAck({ reasons: ['A', 'B'], suspended: [] });
  assert.deepEqual(result5, { ok: true, blocked: [] });

  const result6 = mayAck({ reasons: ['A', 'B'] });
  assert.deepEqual(result6, { ok: true, blocked: [] });
});
