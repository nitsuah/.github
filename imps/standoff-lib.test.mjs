// node --test imps/standoff-lib.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyThread, standoffPlan, standoffRecord, followupOf, STANDOFF_CYCLE_MS } from './standoff-lib.mjs';
import { shouldDismissCodeRabbit } from './bugbot-lib.mjs';

const cr = (body) => ({ author: 'coderabbitai', body, createdAt: '2026-12-02T01:00:00Z' });
const me = (body) => ({ author: 'nitsuah', body, createdAt: '2026-12-02T02:00:00Z' });
const th = (id, ...comments) => ({ id, isResolved: false, isOutdated: false, path: 'imps/x.mjs', line: 10, comments });
const PLATFORM = th('T1', cr('_⚠️ Potential issue_\n\nThe relabel and the comment are not atomic; a second machine can claim in between. Guarantee exactly-once claims.'));
const SCOPE = th('T2', cr('Consider whether this belongs in a separate PR: introduce a new service that tracks claims centrally.'));
const NIT = th('T3', cr('_🧹 Nitpick (assertive)_\n\nRename `x` to `claimCount`.'));
const ACT = th('T4', cr('_⚠️ Potential issue_\n\n`parse()` throws on an empty body; return [] when `out` is empty.'));
const FIXED = th('T5', cr('_⚠️ Potential issue_\n\nHandle a null label.'), me('Fixed in 3f2a9c1.'));
const now = Date.parse('2026-12-02T05:00:00Z');
const approve = { verdict: 'approve', scope: 'full' };
const base = (threads, comments = []) => ({ url: 'u', author: 'nitsuah', headSha: 'abc1234', crLatestState: 'CHANGES_REQUESTED', checksGreen: true, checks: [{}, {}], threads, comments });
const withFollowup = (t, n) => ({ ...t, comments: [...t.comments, me(`<!-- bugbot-standoff-followup #${n} -->\nKept as follow-up`)] });
const record = (at) => ({ author: 'nitsuah', createdAt: at, body: `<!-- bugbot-standoff {"sha":"abc1234","at":"${at}"} -->\nrecord` });

test('classifyThread: one class per kind of ask', () => {
    assert.equal(classifyThread(PLATFORM), 'platform-limit');
    assert.equal(classifyThread(SCOPE), 'out-of-scope');
    assert.equal(classifyThread(NIT), 'nit');
    assert.equal(classifyThread(ACT), 'actionable-code');
    assert.equal(classifyThread(FIXED, { author: 'nitsuah' }), 'addressed');
    assert.equal(classifyThread({ ...ACT, isOutdated: true }), 'addressed');
    assert.equal(classifyThread(th('T6', cr('x'), me('I disagree.')), { author: 'nitsuah' }), 'actionable-code', 'a reply without a fix is not addressed');
});

test('standoffPlan: an actionable-code thread goes to the fix loop, never a standoff', () => {
    const p = standoffPlan({ pr: base([PLATFORM, ACT]), bugbot: approve, now });
    assert.equal(p.stage, 'route-fix');
});

test('standoffPlan: off, not blocked, red checks or already dismissed on the head do nothing', () => {
    assert.equal(standoffPlan({ pr: base([NIT]), enabled: false }).stage, 'none');
    assert.equal(standoffPlan({ pr: { ...base([NIT]), crLatestState: 'APPROVED' } }).stage, 'none');
    assert.equal(standoffPlan({ pr: { ...base([NIT]), checksGreen: false } }).stage, 'none');
    assert.match(standoffPlan({ pr: base([NIT]), bugbot: approve, dismissedHeads: ['abc1234'] }).reason, /one per head/);
});

test('standoffPlan: bugbot reviews first, then concerns become follow-ups, then one record, one cycle, dismiss', () => {
    assert.equal(standoffPlan({ pr: base([PLATFORM, SCOPE, NIT, FIXED]), bugbot: null, now }).stage, 'need-bugbot');
    assert.equal(standoffPlan({ pr: base([PLATFORM]), bugbot: { verdict: 'request_changes', scope: 'full' }, now }).stage, 'need-bugbot');
    const f = standoffPlan({ pr: base([PLATFORM, SCOPE, NIT, FIXED]), bugbot: approve, now });
    assert.equal(f.stage, 'file-followups');
    assert.deepEqual(f.followups.map((t) => t.id), ['T1', 'T2']);
    const kept = [withFollowup(PLATFORM, 601), withFollowup(SCOPE, 602), NIT, FIXED];
    assert.equal(standoffPlan({ pr: base(kept), bugbot: approve, now }).stage, 'record');
    const fresh = new Date(now - 10 * 60_000).toISOString();
    assert.equal(standoffPlan({ pr: base(kept, [record(fresh)]), bugbot: approve, now }).stage, 'wait');
    const old = new Date(now - STANDOFF_CYCLE_MS - 1).toISOString();
    const d = standoffPlan({ pr: base(kept, [record(old)]), bugbot: approve, now });
    assert.equal(d.stage, 'dismiss');
    assert.deepEqual(d.resolve.map((t) => t.id), ['T1', 'T2', 'T3', 'T5']);
    assert.equal(standoffPlan({ pr: base([...kept, ACT], [record(old)]), bugbot: approve, now }).stage, 'route-fix', 'a new actionable thread ends it');
    assert.equal(standoffPlan({ pr: { ...base(kept, [record(old)]), headSha: 'def5678' }, bugbot: approve, now }).stage, 'record', 'a new head needs its own record');
});

test('standoffRecord lists every open thread with its class and follow-up, keyed to the head', () => {
    const body = standoffRecord({ headSha: 'abc1234', threads: [{ t: withFollowup(PLATFORM, 601), cls: 'platform-limit' }, { t: NIT, cls: 'nit' }], checks: 6, at: '2026-12-02T03:00:00Z' });
    assert.match(body, /^<!-- bugbot-standoff \{"sha":"abc1234","at":"2026-12-02T03:00:00Z"\} -->/);
    assert.match(body, /\*\*platform-limit\*\*.*\(follow-up #601\)/);
    assert.match(body, /\*\*nit\*\*/);
    assert.equal(followupOf(NIT), null);
});

test("shouldDismissCodeRabbit: the 'standoff' path lifts a working CodeRabbit only at stage dismiss with a full bugbot approve", () => {
    const args = { crLatestState: 'CHANGES_REQUESTED', crStatus: { state: 'reviewed', stalled: false }, bugbot: approve, checksGreen: true };
    assert.equal(shouldDismissCodeRabbit(args).ok, false, 'no standoff: a working CodeRabbit is never overridden');
    assert.equal(shouldDismissCodeRabbit({ ...args, standoff: { stage: 'wait' } }).ok, false);
    const ok = shouldDismissCodeRabbit({ ...args, standoff: { stage: 'dismiss', reason: 'one review cycle passed' } });
    assert.deepEqual([ok.ok, ok.path], [true, 'standoff']);
    assert.equal(shouldDismissCodeRabbit({ ...args, bugbot: { verdict: 'approve', scope: 'partial' }, standoff: { stage: 'dismiss' } }).ok, false);
    assert.equal(shouldDismissCodeRabbit({ ...args, checksGreen: false, standoff: { stage: 'dismiss' } }).ok, false);
});

test('bugbot wires the lane behind IMPS_STANDOFF and logs bugbot-standoff events', () => {
    const src = readFileSync(new URL('./bugbot.mjs', import.meta.url), 'utf8');
    assert.match(src, /process\.env\.IMPS_STANDOFF !== '0'/);
    assert.match(src, /event: 'bugbot-standoff'/);
    assert.match(src, /standoff\.stage === 'need-bugbot' && !a\.bugbot/);
});

test("standoffPlan: a person's open thread is never resolved by the standoff, however it reads", () => {
    const human = th('T9', { author: 'alice', body: 'Consider whether this belongs in a separate PR.' });
    assert.deepEqual([standoffPlan({ pr: base([PLATFORM, human]), bugbot: approve, now }).stage, standoffPlan({ pr: base([human]), bugbot: approve, now }).reason], ['none', "a person's thread is open"]);
});
