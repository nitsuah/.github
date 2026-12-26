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

test('owner kinds, invalid answers and judge errors change nothing', async () => {
    for (const [answer, outcome] of [['OWNER: billing\nWHY: a paid plan', 'owner'], ['maybe', 'skipped']]) {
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
    assert.match(body, /games#9\*\*: close\. Why: superseded/);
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

const SPEC = `ITEM: 1
TITLE: Show the last sync time on the status page
DECISION: Show only the last sync time under the status heading, in the existing muted text style, because it is the part people ask about.
IN: the status page line
OUT: history and charts
ACCEPTANCE:
- the line shows the last sync time
- it says never when there was no sync
- the format matches the other dates
SLICES:
1. add the formatter and its test
2. render the line on the status page`;

test('rescope files a narrower imp:split child, then records and closes the parent', async () => {
    const { gh, calls } = recorder({ 'issue create': { code: 0, out: 'https://github.com/nitsuah/games/issues/12' } });
    const r = await decideItem({ ...base, gh, judge: async (p) => (p.includes('ITEM: 1') ? SPEC : 'DECIDE: rescope\nWHY: too wide') });
    assert.equal(r.outcome, 'rescoped');
    const made = calls.find((c) => c[1] === 'create' && c[0] === 'issue');
    assert.ok(made.includes('imp:split') && made.includes('taste'));
    assert.match(made[made.indexOf('--body') + 1], /## Acceptance[\s\S]*## Slices[\s\S]*Rescoped from #9/);
    assert.match(calls.find((c) => c[1] === 'comment').join(' '), /Superseded by #12/);
    assert.ok(calls.some((c) => c[1] === 'close'));
});

test('a refused rescope spec or a paused rescope changes nothing', async () => {
    for (const suspended of [[], ['rescope']]) {
        const { gh, calls } = recorder();
        const r = await decideItem({ ...base, gh, suspended, judge: async (p) => (p.includes('ITEM: 1') ? 'NONE: it needs a paid plan' : 'DECIDE: rescope\nWHY: too wide') });
        assert.equal(r.outcome, suspended.length ? 'suspended' : 'skipped');
        assert.equal(calls.length, 0);
    }
});

test('owner-only kinds are never verified or judged; a machine step elsewhere is not verified', async () => {
    const met = { body: 'Set `IMPS_X=1`.', env: { IMPS_X: '1' }, judge: async () => { throw new Error('not called'); } };
    for (const human of ['credential', 'billing', 'destructive']) {
        const { gh, calls } = recorder();
        assert.equal((await decideItem({ ...base, ...met, gh, human })).outcome, 'owner');
        assert.equal(calls.length, 0);
    }
    const { gh, calls } = recorder();
    assert.equal((await decideItem({ ...base, ...met, gh, human: 'machine', title: 'GHASTLY-side step', host: 'YOKAI' })).outcome, 'owner');
    assert.equal(calls.length, 0);
});

const cycle = async (issue, opts = {}, history = []) => {
    const home = mkdtempSync(join(tmpdir(), 'fg-'));
    writeFileSync(join(home, 'felguard.jsonl'), history.map((r) => JSON.stringify(r) + '\n').join(''));
    const calls = [];
    const gh = (args) => {
        calls.push(args);
        if (args[1] === 'issues' && args.includes('imp:needs-human') && args.includes('nitsuah')) return { code: 0, out: JSON.stringify([{ repository: { name: 'games' }, number: 9, updatedAt: '2026-12-01T00:00:00Z' }]) };
        if (args[0] === 'issue' && args[1] === 'view') return { code: 0, out: JSON.stringify({ state: 'OPEN', ...issue, labels: [{ name: 'imp:needs-human' }] }) };
        return { code: 0, out: '[]' };
    };
    const r = await runFelguard({ gh, home, now: NOW, config: { owner: 'nitsuah' }, host: 'YOKAI', ...opts });
    const again = await runFelguard({ gh, home, now: NOW + 60_000, config: { owner: 'nitsuah' }, host: 'YOKAI', ...opts });
    return { r, again, calls };
};

test('runFelguard: a machine item whose env var is already set is closed with the evidence', async () => {
    process.env.IMPS_FG_PROBE = '1';
    try {
        const { r, calls } = await cycle({ title: 'YOKAI-side follow-ups', body: 'On YOKAI set `IMPS_FG_PROBE=1`.' }, { judge: async () => 'unused' });
        assert.equal(r.human, 0);
        assert.match(calls.find((c) => c[1] === 'comment').join(' '), /Evidence:\*\* `IMPS_FG_PROBE=1`/);
        assert.ok(calls.some((c) => c[1] === 'close' && c.includes('completed')));
    } finally { delete process.env.IMPS_FG_PROBE; }
});

test('runFelguard: an outreach match is judged, and the decision stays out of the digest next cycle too', async () => {
    const issue = { title: 'triage: docs/TASKS.md items', body: 'One item: send an email to the publisher.' };
    const { r, again } = await cycle(issue, { judge: async () => 'DECIDE: park\nWHY: a triage list' });
    assert.equal(r.human, 0);
    assert.equal(again.human, 0);
    assert.equal((await cycle(issue)).r.human, 1, 'without the judge it is still listed');
});

test('runFelguard: the owner checklist is never listed, even when an old cycle logged it', async () => {
    const old = { event: 'triage', ref: 'games#9', cls: 'human', ask: 'a paid or billing action', title: 'Owner checklist (things only Austin can do)', at: '2026-12-10T00:00:00Z' };
    const { r, calls } = await cycle({ title: old.title, body: 'cancel the billing subscription' }, {}, [old]);
    assert.equal(r.human, 0);
    assert.ok(!calls.some((c) => c[1] === 'edit' && c[2] === '9'), 'not relabelled');
});

test('digestBody: the veto section is one escaped line per decision, and paused kinds are named', () => {
    const body = digestBody([], { decided: [{ ref: 'games#9', decision: 'park', title: 'Old <idea>', why: 'no\nneed' }], paused: ['close'] });
    assert.match(body, /## Decided for you \(veto within 7 days\)/);
    assert.match(body, /- \*\*games#9\*\*: park\. Old &lt;idea&gt;\. Why: no need/);
    assert.match(body, /Paused \(vetoed twice in 14 days[^)]*\): close\./);
    assert.ok(!digestBody([]).includes('Paused'));
});
