import { test } from 'node:test';
import { strictEqual, deepEqual, ok } from 'node:assert/strict';
import { decisionRecord } from './felguard-decide.mjs';
import {
  VETO_DAYS,
  SUSPEND,
  parseDecisionRecord,
  detectVeto,
  pendingDecisions,
  suspendedKinds,
  mayDecide
} from './felguard-veto.mjs';

test('parseDecisionRecord', () => {
  // Round-trip a decisionRecord output including ref with '>'
  const rec = decisionRecord({ ref: 'owner/repo#1>2', decision: 'park', why: 'test', at: '2026-12-13T10:00:00.000Z' });
  const parsed = parseDecisionRecord(rec);
  ok(parsed, 'should parse valid record');
  strictEqual(parsed.ref, 'owner/repo#1>2');
  strictEqual(parsed.decision, 'park');
  strictEqual(parsed.at, '2026-12-13T10:00:00.000Z');

  // No marker
  strictEqual(parseDecisionRecord('just text'), null);

  // Bad JSON
  strictEqual(parseDecisionRecord('<!-- felguard-decision {not json} -->'), null);

  // Invalid decision
  const badRec = '<!-- felguard-decision {"ref":"x","decision":"delete","at":"2026-12-13T10:00:00.000Z"} -->';
  strictEqual(parseDecisionRecord(badRec), null);
});

test('detectVeto', () => {
  const now = Date.parse('2026-12-15T10:00:00.000Z');
  const recordAt = '2026-12-13T10:00:00.000Z';
  const record = { decision: 'close', at: recordAt };
  const owner = 'owner';

  // Owner veto comment after record
  const issue1 = {
    state: 'CLOSED',
    labels: ['felguard:decided'],
    comments: [
      { body: '  veto  ', author: 'owner', createdAt: '2026-12-14T10:00:00.000Z' }
    ]
  };
  deepEqual(detectVeto({ record, issue: issue1, now, owner }), { vetoed: true, how: 'comment', at: '2026-12-14T10:00:00.000Z' });

  // Same comment by another login
  const issue2 = {
    state: 'CLOSED',
    labels: ['felguard:decided'],
    comments: [
      { body: 'veto', author: 'other', createdAt: '2026-12-14T10:00:00.000Z' }
    ]
  };
  deepEqual(detectVeto({ record, issue: issue2, now, owner }), { vetoed: false });

  // Comment before record.at
  const issue3 = {
    state: 'CLOSED',
    labels: ['felguard:decided'],
    comments: [
      { body: 'veto', author: 'owner', createdAt: '2026-12-12T10:00:00.000Z' }
    ]
  };
  deepEqual(detectVeto({ record, issue: issue3, now, owner }), { vetoed: false });

  // Close decision with state OPEN -> reopened
  const issue4 = {
    state: 'OPEN',
    labels: ['felguard:decided'],
    comments: []
  };
  deepEqual(detectVeto({ record, issue: issue4, now, owner }), { vetoed: true, how: 'reopened', at: new Date(now).toISOString() });

  // Close decision with state CLOSED + label -> not vetoed
  const issue5 = {
    state: 'CLOSED',
    labels: ['felguard:decided'],
    comments: []
  };
  deepEqual(detectVeto({ record, issue: issue5, now, owner }), { vetoed: false });

  // Park decision with no parked label -> label-removed
  const recordPark = { decision: 'park', at: recordAt };
  const issue6 = {
    state: 'CLOSED',
    labels: ['felguard:decided'],
    comments: []
  };
  deepEqual(detectVeto({ record: recordPark, issue: issue6, now, owner }), { vetoed: true, how: 'label-removed', at: new Date(now).toISOString() });

  // Missing felguard:decided -> label-removed
  const issue7 = {
    state: 'CLOSED',
    labels: ['other'],
    comments: []
  };
  deepEqual(detectVeto({ record, issue: issue7, now, owner }), { vetoed: true, how: 'label-removed', at: new Date(now).toISOString() });

  // Record 8 days old -> never vetoed even with veto comment
  const oldRecord = { decision: 'close', at: '2026-12-05T10:00:00.000Z' };
  const issue8 = {
    state: 'CLOSED',
    labels: ['felguard:decided'],
    comments: [
      { body: 'veto', author: 'owner', createdAt: '2026-12-14T10:00:00.000Z' }
    ]
  };
  deepEqual(detectVeto({ record: oldRecord, issue: issue8, now, owner }), { vetoed: false });

  // Unparseable record.at
  const badRecord = { decision: 'close', at: 'not-a-date' };
  const issue9 = {
    state: 'OPEN',
    labels: ['felguard:decided'],
    comments: [
      { body: 'veto', author: 'owner', createdAt: '2026-12-14T10:00:00.000Z' }
    ]
  };
  deepEqual(detectVeto({ record: badRecord, issue: issue9, now, owner }), { vetoed: false });
});

test('pendingDecisions', () => {
  const now = Date.parse('2026-12-15T10:00:00.000Z');
  const threeDaysAgo = '2026-12-12T10:00:00.000Z';
  const eightDaysAgo = '2026-12-07T10:00:00.000Z';

  // 3-day-old decision is listed
  const log1 = [
    { event: 'decision', ref: 'a#1', decision: 'park', at: threeDaysAgo }
  ];
  const pd1 = pendingDecisions(log1, now);
  strictEqual(pd1.length, 1);
  strictEqual(pd1[0].decision, 'park');

  // 8-day-old is not
  const log2 = [
    { event: 'decision', ref: 'a#1', decision: 'park', at: eightDaysAgo }
  ];
  const pd2 = pendingDecisions(log2, now);
  strictEqual(pd2.length, 0);

  // Decision followed by veto for same ref is not listed
  const log3 = [
    { event: 'decision', ref: 'a#1', decision: 'park', at: threeDaysAgo },
    { event: 'veto', ref: 'a#1', decision: 'park', at: '2026-12-13T12:00:00.000Z' }
  ];
  const pd3 = pendingDecisions(log3, now);
  strictEqual(pd3.length, 0);

  // Later decision on same ref replaces earlier
  const log4 = [
    { event: 'decision', ref: 'a#1', decision: 'park', at: '2026-12-10T10:00:00.000Z' },
    { event: 'decision', ref: 'a#1', decision: 'close', at: threeDaysAgo }
  ];
  const pd4 = pendingDecisions(log4, now);
  strictEqual(pd4.length, 1);
  strictEqual(pd4[0].decision, 'close');

  // Output oldest first
  const log5 = [
    { event: 'decision', ref: 'b#1', decision: 'park', at: threeDaysAgo }, // 2026-12-12
    { event: 'decision', ref: 'a#1', decision: 'close', at: '2026-12-13T10:00:00.000Z' } // 2026-12-13
  ];
  const pd5 = pendingDecisions(log5, now);
  strictEqual(pd5.length, 2);
  strictEqual(pd5[0].ref, 'b#1');
  strictEqual(pd5[1].ref, 'a#1');

  // Skip unparseable at
  const log6 = [
    { event: 'decision', ref: 'a#1', decision: 'park', at: 'bad-date' }
  ];
  const pd6 = pendingDecisions(log6, now);
  strictEqual(pd6.length, 0);
});

test('suspendedKinds', () => {
  const now = Date.parse('2026-12-20T10:00:00.000Z');
  const day1 = '2026-12-10T10:00:00.000Z';
  const day5 = '2026-12-15T10:00:00.000Z';
  const day20 = '2026-11-30T10:00:00.000Z';

  // Two park vetoes in 14 days suspend park
  const log1 = [
    { event: 'veto', ref: 'a#1', decision: 'park', at: day1, source: 'owner' },
    { event: 'veto', ref: 'b#1', decision: 'park', at: day5, source: 'owner' }
  ];
  deepEqual(suspendedKinds(log1, now), ['park']);

  // Two vetoes 20 days apart do not
  const log2 = [
    { event: 'veto', ref: 'a#1', decision: 'park', at: day20, source: 'owner' },
    { event: 'veto', ref: 'b#1', decision: 'park', at: day1, source: 'owner' }
  ];
  deepEqual(suspendedKinds(log2, now), []);

  // One park and one close veto suspend nothing
  const log3 = [
    { event: 'veto', ref: 'a#1', decision: 'park', at: day1, source: 'owner' },
    { event: 'veto', ref: 'b#1', decision: 'close', at: day5, source: 'owner' }
  ];
  deepEqual(suspendedKinds(log3, now), []);

  // Two vetoes with source: verifier suspend nothing
  const log4 = [
    { event: 'veto', ref: 'a#1', decision: 'park', at: day1, source: 'verifier' },
    { event: 'veto', ref: 'b#1', decision: 'park', at: day5, source: 'verifier' }
  ];
  deepEqual(suspendedKinds(log4, now), []);
});

test('mayDecide', () => {
  strictEqual(mayDecide('park', ['park']), false);
  strictEqual(mayDecide('park', ['close']), true);
  strictEqual(mayDecide('park', []), true);
  strictEqual(mayDecide('park', null), true);
  strictEqual(mayDecide('park', undefined), true);
});

test('future-dated decisions are rejected', () => {
  const now = Date.parse('2026-12-15T10:00:00.000Z');
  const future = '2026-12-16T10:00:00.000Z';
  const issue = { state: 'CLOSED', labels: [], comments: [{ body: 'veto', author: 'owner', createdAt: '2026-12-17T10:00:00.000Z' }] };
  deepEqual(detectVeto({ record: { decision: 'close', at: future }, issue, now, owner: 'owner' }), { vetoed: false });
  strictEqual(pendingDecisions([{ event: 'decision', ref: 'a#1', decision: 'park', at: future }], now).length, 0);
});

test('veto evidence dated after now is ignored', () => {
  const now = Date.parse('2026-12-15T10:00:00.000Z');
  const record = { decision: 'close', at: '2026-12-13T10:00:00.000Z' };
  const issue = { state: 'CLOSED', labels: ['felguard:decided'], comments: [{ body: 'veto', author: 'owner', createdAt: '2026-12-16T10:00:00.000Z' }] };
  deepEqual(detectVeto({ record, issue, now, owner: 'owner' }), { vetoed: false });
  const log = [
    { event: 'decision', ref: 'a#1', decision: 'park', at: '2026-12-13T10:00:00.000Z' },
    { event: 'veto', ref: 'a#1', decision: 'park', at: '2026-12-16T10:00:00.000Z' }
  ];
  strictEqual(pendingDecisions(log, now).length, 1);
});
