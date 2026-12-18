import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideItem, findVetoes, decideEnabled } from './felguard-act.mjs';
import { runFelguard } from './felguard.mjs';
import { digestBody } from './felguard-lib.mjs';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const recorder = (replies = {}) => {
    const calls = [];
    const gh = (args) => { calls.push(args); const k = Object.keys(replies).find((x) => args.join(' ').includes(x)); return k ? replies[k] : { code: 0, out: '' }; };
    return { gh, calls };
};
const base = { ref: 'games#9', slug: 'nitsuah/games', number: 9, title: 'Old idea', body: 'Nothing left to do', comments: [], now: NOW };

test('park: record, labels, no close', async () => {
    const { gh, calls } = recorder();
    const r = await decideItem({ ...base, gh, judge: async () => 'DECIDE: park\nWHY: no owner needs it now' });
    assert.equal(r.outcome, 'parked');
    assert.ok(calls.some((c) => c[0] === 'issue' && c[1] === 'comment' && c.join(' ').includes('felguard-decision')));
    assert.ok(calls.some((c) => c.includes('parked') && c.includes('--add-label')));
    assert.ok(!calls.some((c) => c[1] === 'close'));
});

test('close: record, label, close as not planned', async () => {
    const { gh, calls } = recorder();
    const r = await decideItem({ ...base, gh, judge: async () => 'DECIDE: close\nWHY: superseded by #12' });
    assert.equal(r.outcome, 'closed');
    assert.ok(calls.some((c) => c[1] === 'close' && c.includes('not planned')));
});

test('owner kinds, rescope, invalid answers and judge errors change nothing', async () => {
    for (const [answer, outcome] of [['OWNER: billing\nWHY: a paid plan', 'owner'], ['DECIDE: rescope\nWHY: too wide', 'skipped'], ['maybe', 'skipped']]) {
        const { gh, calls } = recorder();
        assert.equal((await decideItem({ ...base, gh, judge: async () => answer })).outcome, outcome);
        assert.equal(calls.length, 0);
    }
    const { gh, calls } = recorder();
    assert.equal((await decideItem({ ...base, gh, judge: async () => { throw new Error('boom'); } })).outcome, 'skipped');
    assert.equal(calls.length, 0);
});

test('a suspended decision kind is not applied', async () => {
    const { gh, calls } = recorder();
    const r = await decideItem({ ...base, gh, suspended: ['close'], judge: async () => 'DECIDE: close\nWHY: stale' });
    assert.equal(r.outcome, 'suspended');
    assert.equal(calls.length, 0);
});

test('the verifier closes an item whose env ask is already met, without asking the judge', async () => {
    const { gh } = recorder();
    const r = await decideItem({ ...base, body: 'Set `IMPS_X=1` on the machine.', env: { IMPS_X: '1' }, gh, judge: async () => { throw new Error('not called'); } });
    assert.equal(r.outcome, 'closed');
    assert.equal(r.source, 'verifier');
});

test('a gh failure on the record stops before labels or close', async () => {
    const { gh, calls } = recorder({ 'issue comment': { code: 1, out: '' } });
    const r = await decideItem({ ...base, gh, judge: async () => 'DECIDE: close\nWHY: stale' });
    assert.equal(r.outcome, 'skipped');
    assert.ok(!calls.some((c) => c[1] === 'close' || c.includes('--add-label')));
});

test('findVetoes: a reopened close and an owner veto comment are logged', () => {
    const history = [{ event: 'decision', ref: 'games#9', decision: 'close', at: '2026-12-17T12:00:00Z' }, { event: 'decision', ref: 'games#10', decision: 'park', at: '2026-12-17T12:00:00Z' }];
    const { gh } = recorder({
        '9 -R': { code: 0, out: JSON.stringify({ state: 'OPEN', labels: [{ name: 'felguard:decided' }], comments: [] }) },
        '10 -R': { code: 0, out: JSON.stringify({ state: 'OPEN', labels: [{ name: 'felguard:decided' }, { name: 'parked' }], comments: [{ body: 'veto', createdAt: '2026-12-18T06:00:00Z', author: { login: 'nitsuah' } }] }) },
    });
    const v = findVetoes({ gh, history, now: NOW, owner: 'nitsuah' });
    assert.deepEqual(v.map((x) => [x.ref, x.how]), [['games#9', 'reopened'], ['games#10', 'comment']]);
});

test('decideEnabled honours the config switch and the env switch', () => {
    assert.equal(decideEnabled({}, {}), true);
    assert.equal(decideEnabled({ felguardDecide: false }, {}), false);
    assert.equal(decideEnabled({}, { IMPS_FELGUARD_DECIDE: '0' }), false);
});

test('digestBody lists what was decided for the owner', () => {
    const body = digestBody([], { decided: [{ ref: 'games#9', decision: 'close', why: 'superseded' }] });
    assert.match(body, /Decided for you/);
    assert.match(body, /games#9: close\. superseded/);
});

test('runFelguard: an exhausted-ladder issue is parked by the judge and leaves the digest', async () => {
    const home = mkdtempSync(join(tmpdir(), 'fg-'));
    const tried = ['rebrief-focus', 'split', 'kit-proposal'].map((remedy) => ({ event: 'remedy', ref: 'games#9', remedy, status: 'skipped', at: '2026-12-10T00:00:00Z' }));
    writeFileSync(join(home, 'felguard.jsonl'), tried.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const calls = [];
    const issue = { title: 'Stuck thing', body: 'x', labels: [{ name: 'imp:failed' }, { name: 'imp:needs-human' }], comments: [{ body: '<!-- imp-brief -->\nbrief' }] };
    const gh = (args) => {
        calls.push(args);
        const a = args.join(' ');
        if (args[0] === 'search' && args[1] === 'issues' && a.includes('imp:failed') && a.includes('--owner nitsuah')) return { code: 0, out: JSON.stringify([{ repository: { name: 'games' }, number: 9, updatedAt: '2026-12-01T00:00:00Z' }]) };
        if (args[0] === 'issue' && args[1] === 'view') return { code: 0, out: JSON.stringify(issue) };
        return { code: 0, out: '[]' };
    };
    const r = await runFelguard({ gh, home, now: NOW, config: { owner: 'nitsuah' }, judge: async () => 'DECIDE: park\nWHY: nothing left' });
    assert.ok(calls.some((c) => c[1] === 'edit' && c.includes('parked')), 'the issue was labelled parked');
    assert.match(readFileSync(join(home, 'felguard.jsonl'), 'utf8'), /"event":"decision"/);
    assert.equal(r.human, 0);
    assert.match(r.digest, /Decided for you/);
});
