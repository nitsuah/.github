// node --test imps/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, lastImpRun, remedyStats, chooseRemedy, isPoor, signature, recurring, judgeOutcome, focusBrief, widenAllow, digestBody, LADDERS } from './felguard-lib.mjs';

const run = (r) => `The imp didn't pass the gate.\n<!-- imp-run ${JSON.stringify({ v: 1, ...r })} -->\nNeeds a new brief or a human.`;
const failed = (r, extra = {}) => ({ kind: 'issue', repo: 'osrs', number: 1, title: 'test(x): y', labels: ['imp', 'imp:failed'], comments: [run(r)], kitRepo: '.github', ...extra });

test('lastImpRun picks the newest parseable record', () => {
    assert.equal(lastImpRun([run({ end: 'a' }), 'x', run({ end: 'b' })]).end, 'b');
    assert.equal(lastImpRun(['nothing']), null);
});

test('Dec 1 failures: 0-1 turn kills are infra, green-but-dirty is a gate artifact, 3 turns with a missing path is a brief fix', () => {
    assert.equal(classify(failed({ phase: 'explore', end: 'killed-timeout', toolTurns: 0, firstEditTurn: null })).cls, 'infra');
    assert.equal(classify(failed({ phase: 'explore', end: 'killed-timeout', toolTurns: 1, firstEditTurn: null })).cls, 'infra');
    assert.equal(classify(failed({ phase: 'commit', end: 'killed-timeout', toolTurns: 8, firstEditTurn: 2, testExit: 0, lintExit: 0 })).cls, 'gate-artifact');
    assert.equal(classify(failed({ phase: 'explore', end: 'killed-timeout', toolTurns: 3, firstEditTurn: null, errorKinds: { 'missing-path': 1 } })).cls, 'missing-path');
    assert.equal(classify(failed({ phase: 'explore', end: 'no-edit-timeout', toolTurns: 20, firstEditTurn: null })).cls, 'slow-explore');
    assert.equal(classify(failed({ phase: 'test', end: 'success', toolTurns: 9, firstEditTurn: 3, testExit: 1 })).cls, 'test-fail');
    assert.equal(classify(failed({ phase: 'size', toolTurns: 9, firstEditTurn: 3 })).cls, 'too-big');
    // An old router-switch park doesn't explain a newer, different failure; a park after the last run does.
    const park = '<!-- imp-router-switch-parked -->\nparked';
    const green = run({ phase: 'commit', end: 'killed-timeout', toolTurns: 8, firstEditTurn: 2, testExit: 0, lintExit: 0 });
    assert.equal(classify(failed({}, { comments: [park, green] })).cls, 'gate-artifact');
    assert.equal(classify(failed({}, { comments: [green, park] })).cls, 'infra');
});

test('needs-human items: only machine, billing, destructive, credential and outreach reach Austin', () => {
    const nh = (title, body, comments = []) => ({ kind: 'issue', repo: 'r', title, body, labels: ['imp:needs-human'], comments, kitRepo: '.github' });
    const yokai = classify(nh('imps: YOKAI-side follow-ups', 'These steps only Austin can do on YOKAI.'));
    assert.equal(yokai.why, 'machine');
    assert.equal(yokai.ask, 'hands on the machine');
    assert.match(yokai.exact, /on that machine/);
    assert.equal(classify(nh('triage', 'Netlify retirement (owner cancels the site first)... cancel the Netlify site')).why, 'destructive');
    assert.equal(classify(nh('Owner decisions', 'Cloudflare dashboard → Workers & Pages')).why, 'credential');
    assert.equal(classify(nh('ci: adopt the risk guard', 'Not an imp task: the imp gate rejects every diff under `.github/`')).cls, 'session');
    assert.equal(classify(nh('Media predates features', 'recapture', ['<!-- imp-visual -->\nux'])).cls, 'visual');
    assert.equal(classify(nh('[FEATURE] Issues card', 'x', ['Re-read: this is dashboard-level live acceptance. no repo-side implementation remains.'])).cls, 'verify');
    assert.equal(classify({ ...nh('imps: capture 9Router health', 'telemetry'), repo: '.github' }).cls, 'kit');
    assert.equal(classify(nh('chore: bump minimatch to 11.0.7', 'lockfile bumps are maintainer-only')).cls, 'lockfile');
});

test('kit issues with run records get specific failure classes, not generic kit', () => {
    const kitFailed = (r) => ({ kind: 'issue', repo: '.github', number: 1, title: 'imps: x', labels: ['imp', 'imp:failed'], comments: [run(r)], kitRepo: '.github' });
    // size phase -> too-big
    assert.equal(classify(kitFailed({ phase: 'size', toolTurns: 9, firstEditTurn: 3 })).cls, 'too-big');
    // test phase with first edit -> test-fail
    assert.equal(classify(kitFailed({ phase: 'test', end: 'success', toolTurns: 9, firstEditTurn: 3, testExit: 1 })).cls, 'test-fail');
});

test('PRs: conflicts, red CI, otherwise a review/handoff', () => {
    assert.equal(classify({ kind: 'pr', mergeState: 'DIRTY' }).cls, 'pr-conflict');
    assert.equal(classify({ kind: 'pr', checks: { failed: 2 } }).cls, 'pr-ci');
    assert.equal(classify({ kind: 'pr', checks: { failed: 0 } }).cls, 'pr-review');
});

test('remedy learning: stats, poor remedies skipped, tried rungs skipped, last rung kept', () => {
    const log = [
        ...Array.from({ length: 5 }, () => ({ event: 'outcome', cls: 'infra', remedy: 'requeue', result: 'loss' })),
        { event: 'outcome', cls: 'infra', remedy: 'rebrief-focus', result: 'win' },
    ];
    const st = remedyStats(log);
    assert.deepEqual(st['infra:requeue'], { tries: 5, wins: 0, losses: 5, rate: 0 });
    assert.equal(isPoor(st['infra:requeue']), true);
    assert.equal(chooseRemedy('infra', [], {}), 'requeue');
    assert.equal(chooseRemedy('infra', [], st), 'rebrief-focus');
    assert.equal(chooseRemedy('infra', ['requeue', 'rebrief-focus'], st), 'kit-proposal');
    assert.equal(chooseRemedy('infra', LADDERS.infra, st), 'kit-proposal');
    assert.equal(chooseRemedy('nope', [], {}), 'rebrief-focus');
});

test('signature ignores felguard\'s own comments and changes when the item changes', () => {
    const a = failed({ end: 'x' });
    assert.equal(signature(a), signature({ ...a, comments: [...a.comments, '<!-- felguard {"x":1} -->'] }));
    assert.notEqual(signature(a), signature({ ...a, labels: ['imp:ready'] }));
    assert.equal(signature(a), signature({ ...a, labels: [...a.labels, 'felguard:needs-austin', 'felguard:triaged'] }));
});

test('recurring classes across distinct items feed kit proposals; human items never do', () => {
    const now = Date.parse('2026-12-02T00:00:00Z');
    const t = (ref, cls) => ({ event: 'triage', at: '2026-12-01T12:00:00Z', ref, cls });
    const log = [t('a#1', 'infra'), t('b#2', 'infra'), t('c#3', 'infra'), t('c#3', 'infra'), t('d#4', 'human'), t('e#5', 'human'), t('f#6', 'human')];
    assert.deepEqual(recurring(log, now), [{ cls: 'infra', count: 3, samples: ['a#1', 'b#2', 'c#3'] }]);
});

test('judgeOutcome', () => {
    const at = '2026-12-01T00:00:00Z';
    assert.equal(judgeOutcome({ at, state: 'CLOSED' }), 'win');
    assert.equal(judgeOutcome({ at, labels: ['imp:pr'] }), 'win');
    assert.equal(judgeOutcome({ at, failedSince: true }), 'loss');
    assert.equal(judgeOutcome({ at, now: Date.parse(at) + 3600_000 }), null);
    assert.equal(judgeOutcome({ at, now: Date.parse(at) + 4 * 86400_000 }), 'stale');
});

test('focusBrief keeps front matter, adds one Start here section, and is idempotent', () => {
    const brief = '---\nrepo: osrs\nissue: 86\nmaxLines: 30\nallow: tests/test_checkpoint.py\ntest: docker run x\n---\n## Goal\nDo it.\n';
    const a = focusBrief(brief, { cls: 'slow-explore', why: '3 turns without an edit' });
    assert.ok(a.startsWith('---\nrepo: osrs\n'));
    assert.match(a, /## Start here \(felguard\)\nPrevious attempt: 3 turns without an edit\.\n1\. Open `tests\/test_checkpoint\.py` first/);
    assert.match(a, /## Goal\nDo it\./);
    const b = focusBrief(a, { cls: 'missing-path', why: 'again' });
    assert.equal(b.match(/## Start here/g).length, 1);
    assert.match(b, /closest existing file/);
    assert.equal(focusBrief('no front matter'), null);
});

test('digestBody lists each human item with its ask, or says nothing is needed', () => {
    assert.match(digestBody([], { resolved: 3 }), /resolved 3 item\(s\)[\s\S]*Nothing needs you/);
    const d = digestBody([{ ref: '.github#489', title: 'YOKAI follow-ups', ask: 'hands on the machine', exact: 'set IMPS_REPEAT_FAILURE_GUARD=1' }]);
    assert.match(d, /- \[ \] \*\*\.github#489\*\*: YOKAI follow-ups\. Needs hands on the machine\. Ask: set IMPS_REPEAT_FAILURE_GUARD=1\./);
});

test('Dec 2 lanes: scope failures widen allow, router switches are infra, research leaves the imp queue', () => {
    const scope = classify(failed({ phase: 'scope', end: 'success', toolTurns: 12, firstEditTurn: 3 }, { comments: [`- outside scope src/app/utils/parseMermaid.ts\n${run({ phase: 'scope', end: 'success', toolTurns: 12, firstEditTurn: 3 })}`] }));
    assert.equal(scope.cls, 'scope');
    assert.deepEqual(scope.paths, ['src/app/utils/parseMermaid.ts']);
    assert.equal(chooseRemedy('scope', []), 'widen-allow');
    assert.equal(chooseRemedy('scope', ['widen-allow']), 'rebrief-focus');
    assert.equal(classify(failed({ phase: 'router', end: 'killed-timeout', toolTurns: 7, firstEditTurn: null })).cls, 'infra');
    const research = classify(failed({ phase: 'explore', end: 'no-edit-timeout', toolTurns: 20, firstEditTurn: null }, { title: 'research: verify Sanborn K4 statements against primary sources' }));
    assert.equal(research.cls, 'research');
    assert.equal(chooseRemedy('research', []), 'route-verify');
});

test('widenAllow adds a missing in-repo path once and refuses denied, many or already-allowed paths', () => {
    const brief = '---\nrepo: merman\nissue: 54\nmaxLines: 30\nallow: tests/unit/parse-helpers.test.ts\ntest: docker run x\n---\n## Goal\nx\n';
    const next = widenAllow(brief, ['src/app/utils/parseMermaid.ts']);
    assert.match(next, /^allow: tests\/unit\/parse-helpers\.test\.ts,src\/app\/utils\/parseMermaid\.ts$/m);
    assert.match(next, /## Scope \(felguard\)\nThe last run needed `src\/app\/utils\/parseMermaid\.ts`/);
    assert.match(next, /^test: docker run x$/m);
    assert.equal(widenAllow(next, ['src/app/utils/parseMermaid.ts']), null, 'already allowed');
    assert.equal(widenAllow(brief, ['.github/workflows/ci.yml']), null, 'denied path');
    assert.equal(widenAllow(brief, ['package-lock.json']), null, 'lockfile');
    assert.equal(widenAllow(brief, ['a.ts', 'b.ts', 'c.ts']), null, 'too many');
    assert.equal(widenAllow(brief, []), null);
    assert.equal(widenAllow('no front matter', ['a.ts']), null);
});

test('an invalid-brief dispatcher note means fix the brief, never split (#821)', () => {
    const note = '<!-- imp-invalid-brief -->\nInvalid brief:\n\ndepends: has no parseable reference';
    const ev = { kind: 'issue', repo: 'nitsuah-io', number: 680, title: 'ci(journeys): bump', labels: ['imp', 'imp:failed'], comments: [note], kitRepo: '.github' };
    assert.equal(classify(ev).cls, 'brief-invalid');
    assert.equal(LADDERS['brief-invalid'].includes('split'), false);
    assert.equal(LADDERS['brief-invalid'][0], 'rebrief-focus');
    // A run after the note means the brief was fixed; that run's own failure decides.
    const later = { ...ev, comments: [note, run({ phase: 'explore', end: 'killed-timeout', toolTurns: 0, firstEditTurn: null })] };
    assert.equal(classify(later).cls, 'infra');
});

test('a missing-checkout failure is infra (requeue), not split or a brief fix (#822)', () => {
    const note = 'The imp failed before a run.\n\nError: missing checkout C:\\Users\\x\\code\\nitsuah-io. Setup clones nitsuah/.github into IMPS_CODE/.github';
    const ev = { kind: 'issue', repo: 'Nitsuah-Labs/nitsuah-io', number: 680, title: 'ci(journeys): bump', labels: ['imp', 'imp:failed'], comments: [note], kitRepo: '.github' };
    const c = classify(ev);
    assert.equal(c.cls, 'infra');
    assert.equal(LADDERS[c.cls][0], 'requeue');
    // Before the lockfile lane: a dependency bump that never ran is still a checkout problem.
    assert.equal(classify({ ...ev, title: 'chore(deps): bump vite from 6.1.0 to 6.2.0' }).cls, 'infra');
    // A newer invalid-brief note supersedes the checkout failure.
    assert.equal(classify({ ...ev, comments: [note, '<!-- imp-invalid-brief -->\nInvalid brief'] }).cls, 'brief-invalid');
});

test('not-imp: journey run with no imp markers is classified as not-imp', () => {
    const ev = { kind: 'issue', repo: 'games', number: 465, title: '[journey] journey run › (harness): infra', labels: [], comments: [], kitRepo: '.github' };
    assert.equal(classify(ev).cls, 'not-imp');
});

test('not-imp: same title with imp-brief marker stays unknown', () => {
    const ev = { kind: 'issue', repo: 'games', number: 465, title: '[journey] journey run › (harness): infra', labels: [], comments: ['<!-- imp-brief -->\nbrief'], kitRepo: '.github' };
    assert.equal(classify(ev).cls, 'unknown');
});

test('not-imp: same title with imp-claim marker stays unknown', () => {
    const ev = { kind: 'issue', repo: 'games', number: 465, title: '[journey] journey run › (harness): infra', labels: [], comments: ['<!-- imp-claim -->'], kitRepo: '.github' };
    assert.equal(classify(ev).cls, 'unknown');
});

test('LADDERS not-imp is an empty array', () => {
    assert.deepEqual(LADDERS['not-imp'], []);
});

test('lockfile class ignores the kit\'s own notes and pnpm\'s --frozen-lockfile flag', () => {
    const ev = (comments, body = 'Refuse unless NODE_ENV is set.') => ({ kind: 'issue', repo: 'nitsuah/x', title: 'In-process shell execution', body, labels: ['imp:failed'], comments });
    const denied = '<!-- imp-invalid-brief -->\nBrief `allow:` names .env.example, which the gate always denies (.github/, .env*, lockfiles).';
    assert.equal(classify(ev([denied])).cls, 'brief-invalid');
    assert.notEqual(classify(ev(['<!-- imp-brief -->\ntest: pnpm install --frozen-lockfile && pnpm test'])).cls, 'lockfile');
    assert.notEqual(classify(ev([], 'Run `pnpm install --frozen-lockfile` first.')).cls, 'lockfile');
    assert.equal(classify(ev(['The lockfile needs a new version of ws.'])).cls, 'lockfile');
});

// Samples from the ledger, Dec 2026 (.github#874, #948): items these rules used to file as unknown or slow-explore.
const item = (comments, extra = {}) => ({ kind: 'issue', repo: 'games', number: 1, title: 'fix: x', labels: ['imp:failed'], comments, kitRepo: '.github', ...extra });
const claim = (outcome) => `<!-- imp-claim -->\n<!-- {"machine":"YOKAI","outcome":"${outcome}"} -->`;

test('no run record: the dispatcher notes name the cause', () => {
    const brief = '<!-- imp-brief -->\nbrief';
    assert.equal(classify(item([brief, '<!-- imp-note -->\nevery `allow:` entry is under `.github/workflows/`, which the gate always denies'])).cls, 'session');
    for (const out of ['infra-fail', 'run-error']) assert.equal(classify(item([brief, claim(out)])).cls, 'infra', out);
    assert.equal(classify(item([brief, claim('infra-giveup'), 'Stopped retrying: 3 runs in 6 hours ended on a router failure (router-stall).'])).cls, 'infra');
    assert.equal(classify(item([brief, claim('infra-fail'), claim('gate-fail')])).cls, 'unknown');
});

test('a committed-nothing run with no green test is no-commit, not unknown', () => {
    const c = classify(item([run({ phase: 'commit', end: 'success', toolTurns: 7, firstEditTurn: 3, testExit: null })]));
    assert.equal(c.cls, 'no-commit');
    assert.equal(chooseRemedy(c.cls), 'rebrief-focus');
});

test('a run applied by code is not slow exploring', () => {
    const script = (phase) => classify(item([run({ phase, end: 'script', toolTurns: 0, firstEditTurn: null })])).cls;
    assert.equal(script('explore'), 'gate-artifact');
    assert.equal(script('test'), 'test-fail');
});

test('an over-budget diff is too-big, not an out-of-scope edit', () => {
    const note = (reason, phase = 'scope') => `The imp didn't pass the gate.\n\n- ${reason}\n\n${run({ phase, end: 'success', toolTurns: 5, firstEditTurn: 2 })}`;
    assert.equal(classify(item([note('diff 991 lines > 360 (tests)')])).cls, 'too-big');
    assert.equal(classify(item([note('outside scope a.js\n- diff 200 lines > 180')])).cls, 'scope');
    assert.equal(classify(item([note('denied path package-lock.json')])).cls, 'scope');
});
