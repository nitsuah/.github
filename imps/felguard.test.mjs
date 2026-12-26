// node --test imps/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFelguard, DIGEST_TITLE } from './felguard.mjs';

const runRec = (r) => `gate failed\n<!-- imp-run ${JSON.stringify({ v: 1, ...r })} -->`;
const brief = '<!-- imp-brief -->\n```markdown\n---\nrepo: kryptos\nissue: 384\nmaxLines: 60\nallow: docs/research/weltzeituhr.md\ntest: docker run --rm -v "{wt}:/app" -w /app node:22 node --test docs\n---\n## Goal\nWrite `docs/research/weltzeituhr.md`.\n```';
const ISSUES = {
    'nitsuah/osrs#83': { title: 'test(health): x', labels: ['imp', 'imp:failed'], comments: [runRec({ phase: 'explore', end: 'killed-timeout', toolTurns: 0, firstEditTurn: null })] },
    'nitsuah/kryptos#384': { title: 'docs: y', labels: ['imp', 'imp:failed'], comments: [brief, runRec({ phase: 'explore', end: 'killed-timeout', toolTurns: 3, firstEditTurn: null, errorKinds: { 'missing-path': 1 } })] },
    'nitsuah/.github#489': { title: 'imps: YOKAI-side follow-ups', body: 'These steps only Austin can do on YOKAI.', labels: ['imp:needs-human'], comments: [] },
    'nitsuah/fire#710': { title: 'Media predates features', labels: ['imp:needs-human', 'ux-review'], comments: ['<!-- imp-visual -->\nvisual'] },
    'nitsuah/deployer#222': { title: 'ci: adopt the risk guard workflow', body: 'Not an imp task: the imp gate rejects every diff under `.github/`', labels: ['imp:needs-human'], comments: [] },
};

function fakeGh(state = ISSUES) {
    const calls = [];
    const gh = (args) => {
        calls.push(args);
        const [a, b] = args;
        if (a === 'search' && b === 'issues') {
            const label = args[args.indexOf('--label') + 1];
            const owner = args[args.indexOf('--owner') + 1];
            return { code: 0, out: JSON.stringify(Object.entries(state).filter(([k, v]) => k.startsWith(owner + '/') && v.labels.includes(label)).map(([k], i) => ({ repository: { name: k.split('/')[1].split('#')[0] }, number: Number(k.split('#')[1]), updatedAt: `2026-12-01T1${i}:00:00Z` }))) };
        }
        if (a === 'search') return { code: 0, out: '[]' };
        if ((a === 'issue' || a === 'pr') && b === 'view') {
            const v = state[`${args[args.indexOf('-R') + 1]}#${args[2]}`];
            return v ? { code: 0, out: JSON.stringify({ state: 'OPEN', ...v, labels: v.labels.map((name) => ({ name })), comments: v.comments.map((body) => ({ body, author: { login: 'nitsuah' }, createdAt: '2026-12-01T00:00:00Z' })) }) } : { code: 1, out: '' };
        }
        if (a === 'issue' && b === 'list') return { code: 0, out: '[]' };
        if (a === 'pr' && b === 'list') return { code: 0, out: '[]' };
        return { code: 0, out: '' };
    };
    return { gh, calls };
}

const withHome = async (fn) => { const home = mkdtempSync(join(tmpdir(), 'felguard-')); try { return await fn(home); } finally { rmSync(home, { recursive: true, force: true }); } };
const now = Date.parse('2026-12-02T00:00:00Z');

test('first cycle: infra requeued, missing path re-briefed, visual routed, YOKAI to the digest, session routed; second cycle is a no-op', () => withHome(async (home) => {
    const { gh, calls } = fakeGh();
    const r = await runFelguard({ gh, home, now, max: 10 });
    assert.equal(r.triaged, 5);
    assert.equal(r.resolved, 4);
    assert.equal(r.human, 1);
    const edits = calls.filter((c) => c[1] === 'edit').map((c) => `${c[4]}#${c[2]} ${c.slice(5).join(' ')}`);
    assert.ok(edits.some((e) => e.startsWith('nitsuah/osrs#83') && e.includes('--add-label imp:ready') && e.includes('--remove-label imp:failed')));
    assert.ok(edits.some((e) => e.startsWith('nitsuah/fire#710') && e.includes('felguard:lane-visual') && e.includes('--remove-label imp:needs-human')));
    assert.ok(edits.some((e) => e.startsWith('nitsuah/deployer#222') && e.includes('felguard:lane-session') && e.includes('--remove-label imp:needs-human')));
    assert.ok(edits.some((e) => e.startsWith('nitsuah/.github#489') && e.includes('felguard:needs-austin') && !e.includes('--remove-label')));
    const newBrief = calls.find((c) => c[1] === 'comment' && c[4] === 'nitsuah/kryptos' && c[6].startsWith('<!-- imp-brief -->'));
    assert.ok(newBrief, 'a sharper brief was posted');
    assert.match(newBrief[6], /## Start here \(felguard\)/);
    const created = calls.find((c) => c[0] === 'issue' && c[1] === 'create');
    assert.equal(created[created.indexOf('--title') + 1], DIGEST_TITLE);
    assert.match(created[created.indexOf('--body') + 1], /\.github#489.*hands on the machine/);
    assert.ok(!created[created.indexOf('--body') + 1].includes('deployer#222'), 'digest does not include the session item');
    const rows = readFileSync(join(home, 'felguard.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.filter((x) => x.event === 'triage').length, 5);

    const again = fakeGh();
    const r2 = await runFelguard({ gh: again.gh, home, now: now + 60_000, max: 10 });
    assert.equal(r2.triaged, 0);
    assert.equal(again.calls.filter((c) => c[1] === 'comment' || (c[1] === 'edit' && c[0] !== 'issue') ).length, 0);
    assert.equal(r2.human, 1, 'the digest keeps the open human item');
    const own = JSON.parse(readFileSync(join(home, 'felguard-owner.json'), 'utf8'));
    assert.deepEqual([own.refs.length, own.refs[0].endsWith('#489')], [1, true], 'the status line gets the same owner items');
}));

test('an open circuit defers requeues (nothing relabelled, nothing logged as tried)', () => withHome(async (home) => {
    writeFileSync(join(home, 'circuit.json'), JSON.stringify({ open: true, openUntil: '2099-01-01T00:00:00Z' }));
    const { gh, calls } = fakeGh({ 'nitsuah/osrs#83': ISSUES['nitsuah/osrs#83'] });
    const r = await runFelguard({ gh, home, now, max: 10 });
    assert.deepEqual(r.deferred, ['osrs#83']);
    assert.equal(calls.filter((c) => c[1] === 'edit' && c[2] === '83').length, 0);
}));

test('requeue cap bounds releases per cycle; kill switch documented in the dispatcher', () => withHome(async (home) => {
    const many = Object.fromEntries([1, 2, 3, 4].map((n) => [`nitsuah/osrs#${n}`, ISSUES['nitsuah/osrs#83']]));
    const { gh } = fakeGh(many);
    const r = await runFelguard({ gh, home, now, max: 10, requeueCap: 2 });
    assert.equal(r.resolved, 2);
    assert.equal(r.deferred.length, 2);
    const src = readFileSync(new URL('./dispatch.mjs', import.meta.url), 'utf8');
    assert.match(src, /IMPS_FELGUARD !== '0'/);
}));

test('outcomes: a requeued item that failed again is a loss, and the next triage climbs the ladder', () => withHome(async (home) => {
    const state = { 'nitsuah/osrs#83': { ...ISSUES['nitsuah/osrs#83'] } };
    const f = fakeGh(state);
    await runFelguard({ gh: f.gh, home, now, max: 10 });
    state['nitsuah/osrs#83'] = { ...state['nitsuah/osrs#83'], comments: [...state['nitsuah/osrs#83'].comments, runRec({ phase: 'explore', end: 'killed-timeout', toolTurns: 1, firstEditTurn: null })] };
    const g = fakeGh(state);
    // The fake's comments are dated before the remedy, so mark the failure as newer via a later createdAt.
    const gh = (args) => { const r = g.gh(args); if (args[1] === 'view' && r.out) { const j = JSON.parse(r.out); j.comments = j.comments.map((c, i) => (i === j.comments.length - 1 ? { ...c, createdAt: '2026-12-02T02:00:00Z' } : c)); return { code: 0, out: JSON.stringify(j) }; } return r; };
    await runFelguard({ gh, home, now: now + 3 * 3600_000, max: 10 });
    const rows = readFileSync(join(home, 'felguard.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(rows.filter((x) => x.event === 'outcome').map((x) => [x.remedy, x.result]), [['requeue', 'loss']]);
    assert.deepEqual(rows.filter((x) => x.event === 'triage').map((x) => x.remedy), ['requeue', 'rebrief-focus']);
}));

test('RSI: three items in one class file one kit proposal with a brief and imp:ready; once only', () => withHome(async (home) => {
    const three = Object.fromEntries([1, 2, 3].map((n) => [`nitsuah/osrs#${n}`, ISSUES['nitsuah/osrs#83']]));
    const f = fakeGh(three);
    const gh = (args) => (args[0] === 'issue' && args[1] === 'create' && args.includes('imps felguard: recurring "infra" failures') ? { code: 0, out: 'https://github.com/nitsuah/.github/issues/600' } : f.gh(args));
    await runFelguard({ gh, home, now, max: 10, requeueCap: 5 });
    const rows = readFileSync(join(home, 'felguard.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(rows.filter((x) => x.event === 'proposal').map((x) => [x.cls, x.issue]), [['infra', 600]]);
    assert.ok(f.calls.some((c) => c[1] === 'comment' && c[2] === '600' && /issue: 600/.test(c[6])), 'brief posted with the issue number');
    assert.ok(f.calls.some((c) => c[1] === 'edit' && c[2] === '600' && c.includes('imp:ready')));
    const g = fakeGh(three);
    await runFelguard({ gh: g.gh, home, now: now + 3600_000, max: 10, requeueCap: 5 });
    assert.equal(g.calls.filter((c) => c[0] === 'issue' && c[1] === 'create' && c.includes('imps felguard: recurring "infra" failures')).length, 0, 'daily cap');
}));

test('split: an oversized diff is marked imp:split with the lifecycle labels cleared', () => withHome(async (home) => {
    const { gh, calls } = fakeGh({ 'nitsuah/osrs#90': { title: 'big', labels: ['imp', 'imp:failed'], comments: [runRec({ phase: 'size', end: 'gate-failed', toolTurns: 12, firstEditTurn: 4 })] } });
    const r = await runFelguard({ gh, home, now, max: 5 });
    assert.equal(r.resolved, 1);
    const edit = calls.find((c) => c[1] === 'edit' && c[2] === '90');
    assert.ok(edit && edit.includes('felguard:triaged') && edit.includes('imp:failed') && edit.includes('imp:ready'), 'clears the lifecycle labels');
    assert.equal(edit[edit.indexOf('imp:split') - 1], '--add-label', 'the feeder picks it up by this label');
    assert.ok(calls.some((c) => c[1] === 'comment' && /one small slice at a time/.test(String(c[6]))));
}));

test('scope: the brief gets the missing path in allow: and goes back on imp:ready', () => withHome(async (home) => {
    const brief = '<!-- imp-brief -->\n```markdown\n---\nrepo: merman\nissue: 54\nmaxLines: 30\nallow: tests/unit/parse-helpers.test.ts\ntest: docker run --rm -v {wt}:/app -w /app node:22 sh -c "npx tsx --test tests/unit/parse-helpers.test.ts"\n---\n## Goal\nAdd a case in `tests/unit/parse-helpers.test.ts`.\n```';
    const fail = `- outside scope src/app/utils/parseMermaid.ts\n${runRec({ phase: 'scope', end: 'success', toolTurns: 12, firstEditTurn: 3 })}`;
    const { gh, calls } = fakeGh({ 'nitsuah/merman#54': { title: 'test(parser): nested commas', labels: ['imp', 'imp:failed'], comments: [brief, fail] } });
    const r = await runFelguard({ gh, home, now, max: 5 });
    assert.equal(r.resolved, 1);
    const posted = calls.find((c) => c[1] === 'comment' && String(c[6]).startsWith('<!-- imp-brief -->'));
    assert.match(posted[6], /^allow: tests\/unit\/parse-helpers\.test\.ts,src\/app\/utils\/parseMermaid\.ts$/m);
    assert.ok(calls.some((c) => c[1] === 'edit' && c[2] === '54' && c.includes('imp:ready')));
}));

test('research: routed to the browser lane and taken off imp:failed', () => withHome(async (home) => {
    const { gh, calls } = fakeGh({ 'nitsuah/kryptos#384': { title: 'research: locate pre-1997 Weltzeituhr sources', labels: ['imp', 'imp:failed'], comments: [runRec({ phase: 'explore', end: 'killed-timeout', toolTurns: 3, firstEditTurn: null })] } });
    await runFelguard({ gh, home, now, max: 5 });
    const edit = calls.find((c) => c[1] === 'edit' && c[2] === '384');
    assert.ok(edit.includes('felguard:lane-verify') && edit[edit.indexOf('imp:failed') - 1] === '--remove-label');
}));

test('rebrief-agent returns null with why and records rebrief-refused with tries', () => withHome(async (home) => {
    const brief = '<!-- imp-brief -->\n```markdown\n---\nrepo: fire\nissue: 999\nmaxLines: 60\nallow: src/test.ts\ntest: node --test src/test.ts\n---\n## Goal\nWrite `src/test.ts`.\n```';
    const runRecJson = runRec({ phase: 'size', end: 'success', toolTurns: 9, firstEditTurn: 3 });
    const state = { 'nitsuah/fire#999': { title: 'test', labels: ['imp', 'imp:failed'], comments: [brief, runRecJson] } };
    const fake = fakeGh(state);
    const rebrief = async () => ({ brief: null, why: 'repo changed' });
    await runFelguard({ gh: fake.gh, home, now, max: 5, rebrief, dry: false });
    const rows = readFileSync(join(home, 'felguard.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const refused = rows.find((r) => r.event === 'rebrief-refused');
    assert.ok(refused, 'rebrief-refused row exists');
    assert.equal(refused.why, 'repo changed');
    assert.ok(typeof refused.tries === 'number' && refused.tries >= 1, 'tries is a positive number');
}));
