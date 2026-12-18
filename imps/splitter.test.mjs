import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSplitter } from './splitter.mjs';
import { planMark } from './split-state.mjs';

const body = `<!-- imp-taste -->
**Decision** (tastemaker): do it.
**In:** the slider.
**Out:** nothing else.

## Slices
1. Add \`lib/a.ts\` and \`lib/a.test.ts\`.
2. Wire \`lib/b.ts\`.
3. Show it in \`ui/c.tsx\`.
`;
const hit = (over = {}) => ({ repository: { name: 'farm-3j' }, number: 505, title: 'Add a slider', labels: [{ name: 'taste' }, { name: 'imp:split' }], author: { login: 'nitsuah' }, body, ...over });

/** A fake gh: records every call, answers from `o`. `o.comments[number]` are a parent's comments, `o.child[number]` a child's state. */
function fake(o = {}) {
    const calls = [];
    const gh = (args) => {
        calls.push(args);
        const [a, b] = args;
        if (a === 'search') return { code: o.searchCode || 0, out: JSON.stringify(o.hits ?? [hit()]) };
        if (a === 'issue' && b === 'view' && args.includes('comments')) return { code: 0, out: JSON.stringify({ comments: (o.comments?.[args[2]] || []).map((body) => ({ body })) }) };
        if (a === 'issue' && b === 'view') return o.child?.[args[2]] ? { code: 0, out: JSON.stringify(o.child[args[2]]) } : { code: 1, out: '' };
        if (a === 'issue' && b === 'create') return { code: 0, out: `https://github.com/nitsuah/farm-3j/issues/${o.newNumber || 900}\n` };
        if (a === 'issue' && b === 'comment') return { code: o.commentFails ? 1 : 0, out: '' };
        return { code: 0, out: '' };
    };
    const writes = () => calls.filter((c) => (c[0] === 'issue' && c[1] !== 'view') || c[0] === 'label');
    return { gh, calls, writes, find: (a, b) => calls.filter((c) => c[0] === a && c[1] === b) };
}
const run = (f, extra = {}) => runSplitter({ gh: f.gh, owners: ['nitsuah'], ...extra });
const mark1 = [planMark({ n: 1, issue: 900 })];

test('no marks: files part 1, then marks the parent with the child number', () => {
    const f = fake();
    const r = run(f);
    assert.equal(r.filed, 1);
    const create = f.find('issue', 'create');
    assert.equal(create.length, 1);
    assert.ok(create[0][create[0].indexOf('--title') + 1].endsWith('(part 1 of 3)'));
    assert.ok(!create[0].includes('--label'), 'the child gets no imp label');
    const say = f.find('issue', 'comment')[0];
    assert.equal(say[2], '505');
    const text = say[say.indexOf('--body') + 1];
    assert.match(text, /<!-- imp-split-plan \{"n":1,"issue":900,/);
    assert.match(text, /Part 1 of 3 filed as #900/);
    assert.equal(r.rows[0].action, 'file');
});

test('last child still OPEN: no create, no comment, waiting 1', () => {
    const f = fake({ comments: { 505: mark1 }, child: { 900: { state: 'OPEN', stateReason: '' } } });
    const r = run(f);
    assert.equal(r.waiting, 1);
    assert.equal(f.writes().length, 0);
});

test('an unreadable child also waits', () => {
    const f = fake({ comments: { 505: mark1 } });
    assert.equal(run(f).waiting, 1);
    assert.equal(f.writes().length, 0);
});

test('child CLOSED COMPLETED with n 1 files part 2', () => {
    const f = fake({ comments: { 505: mark1 }, child: { 900: { state: 'CLOSED', stateReason: 'COMPLETED' } } });
    const r = run(f);
    assert.equal(r.filed, 1);
    const create = f.find('issue', 'create')[0];
    assert.ok(create[create.indexOf('--title') + 1].endsWith('(part 2 of 3)'));
});

test('child CLOSED COMPLETED with n 3 marks done and closes the parent as completed', () => {
    const f = fake({ comments: { 505: [planMark({ n: 3, issue: 903 })] }, child: { 903: { state: 'CLOSED', stateReason: 'COMPLETED' } } });
    const r = run(f);
    assert.equal(r.finished, 1);
    assert.equal(f.find('issue', 'create').length, 0);
    const say = f.find('issue', 'comment')[0];
    assert.match(say[say.indexOf('--body') + 1], /<!-- imp-split-plan \{"done":true\} -->\nAll 3 parts are done\./);
    const close = f.find('issue', 'close')[0];
    assert.deepEqual(close, ['issue', 'close', '505', '-R', 'nitsuah/farm-3j', '--reason', 'completed']);
});

test('child CLOSED NOT_PLANNED: creates the label, marks stopped, swaps the labels', () => {
    const f = fake({ comments: { 505: mark1 }, child: { 900: { state: 'CLOSED', stateReason: 'NOT_PLANNED' } } });
    const r = run(f);
    assert.equal(r.stopped, 1);
    assert.deepEqual(f.calls.find((c) => c[0] === 'label'), ['label', 'create', 'felguard:needs-austin', '-R', 'nitsuah/farm-3j', '-c', 'b60205', '--force']);
    const say = f.find('issue', 'comment')[0];
    assert.match(say[say.indexOf('--body') + 1], /<!-- imp-split-plan \{"stopped":true\} -->\npart 1 was closed without being built\./);
    assert.deepEqual(f.find('issue', 'edit')[0], ['issue', 'edit', '505', '-R', 'nitsuah/farm-3j', '--remove-label', 'imp:split', '--add-label', 'felguard:needs-austin']);
});

test('a stopped or done parent is left alone and its child is not even read', () => {
    for (const m of [{ stopped: true }, { done: true }]) {
        const f = fake({ comments: { 505: [planMark({ n: 1, issue: 900 }), planMark(m)] } });
        const r = run(f);
        assert.equal(f.writes().length, 0);
        assert.equal(f.calls.filter((c) => c[0] === 'issue' && c[1] === 'view').length, 1);
        assert.equal(r.rows[0].action, 'halted');
    }
});

test('the parent comment failing after the create closes the child as not planned', () => {
    const f = fake({ commentFails: true });
    const r = run(f);
    assert.equal(r.filed, 0);
    assert.deepEqual(f.find('issue', 'close')[0], ['issue', 'close', '900', '-R', 'nitsuah/farm-3j', '--reason', 'not planned']);
});

test('no taste label or another author is ignored, with no comment or create', () => {
    const f = fake({ hits: [hit({ labels: [{ name: 'imp:split' }] }), hit({ number: 506, author: { login: 'someone' } })] });
    const r = run(f);
    assert.equal(r.ignored, 2);
    assert.equal(r.rows.length, 0);
    assert.equal(f.calls.length, 1, 'only the search ran');
});

test('an excluded repo is not touched, and a failed search skips the owner', () => {
    const f = fake();
    const r = run(f, { excluded: new Set(['nitsuah/farm-3j']) });
    assert.equal(r.ignored, 0);
    assert.equal(f.calls.length, 1);
    const g = fake({ searchCode: 1 });
    assert.equal(run(g).filed, 0);
    assert.equal(g.calls.length, 1);
});

test('dry: the file case makes no write call and still reports filed 1', () => {
    const f = fake();
    const r = run(f, { dry: true });
    assert.equal(r.filed, 1);
    assert.equal(r.rows[0].dry, true);
    assert.equal(f.writes().length, 0);
});

test('dry: finish and stop make no write call either', () => {
    const done = fake({ comments: { 505: [planMark({ n: 3, issue: 903 })] }, child: { 903: { state: 'CLOSED', stateReason: 'COMPLETED' } } });
    assert.equal(run(done, { dry: true }).finished, 1);
    assert.equal(done.writes().length, 0);
    const stop = fake({ comments: { 505: mark1 }, child: { 900: { state: 'CLOSED', stateReason: 'NOT_PLANNED' } } });
    assert.equal(run(stop, { dry: true }).stopped, 1);
    assert.equal(stop.writes().length, 0);
});

test('max 1 with two eligible parents makes one write only', () => {
    const f = fake({ hits: [hit(), hit({ number: 506 })] });
    const r = run(f, { max: 1 });
    assert.equal(r.filed, 1);
    assert.equal(f.find('issue', 'create').length, 1);
    assert.deepEqual(r.rows.map((x) => x.action), ['file', 'deferred']);
});
