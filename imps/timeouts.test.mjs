// A brief that hit the run limit twice goes back for a new one (#1108).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { briefKey, hitLimit, publicOutput, timeoutNote, timeoutHold, timeoutRuns } from './timeouts.mjs';
import { briefFromComments } from './brief-comments.mjs';
import { briefSourceHash } from './queue.mjs';
import { failurePointBlock } from './diagnostics.mjs';
import { classify, focusBrief, LADDERS } from './felguard-lib.mjs';
import { checkRebrief } from './rebrief.mjs';

const brief = (text = 'Change src/a.js.', extra = '') => `---\nrepo: one\nissue: 1\ntest: docker run --rm -v {wt}:/app -w /app node:22 node --test a.test.mjs\nallow: a.js\n${extra}---\n${text}\n`;
const by = (login, body, at = '2026-01-01T00:00:00Z') => ({ author: { login }, body, createdAt: at });
const posted = (b, at) => by('nitsuah', `<!-- imp-brief -->\n\`\`\`markdown\n${b}\`\`\``, at);
// What an old kit posts: a record with no run id and no brief hash.
const oldNote = (run, login = 'nitsuah', end = 'killed-timeout') => by(login, `The imp didn't pass the gate (run ${run}: x).\n<!-- imp-run {"v":1,"end":"${end}","toolTurns":18,"firstEditTurn":3,"minutes":15} -->`);
const hold = (comments, rows = []) => timeoutHold({ comments, rows, repo: 'one', issue: 1, env: {} });
const row = (id, b, extra = {}) => ({ id, repo: 'one', issue: 1, startedAt: '2026-01-02T00:00:00Z', endedAt: '2026-01-02T00:15:00Z', sourceBriefHash: briefSourceHash(briefFromComments([posted(b)])), metrics: { end: 'killed-timeout', toolTurns: 18 }, gate: { pass: false }, ...extra });

test('hitLimit: the wall clock, not other stops or a router that never answered', () => {
    assert.equal(hitLimit({ end: 'killed-timeout', toolTurns: 18 }), true);
    assert.equal(hitLimit({ end: 'exit-143', toolTurns: 18, minutes: 15 }), true);
    assert.equal(hitLimit({ end: 'exit-1', toolTurns: 18, minutes: 2 }), false);
    assert.equal(hitLimit({ end: 'killed-timeout', toolTurns: 0, firstEditTurn: null }), false);
    for (const end of ['success', 'killed-max-turns', 'no-edit-timeout']) assert.equal(hitLimit({ end, toolTurns: 18, minutes: 15 }), false);
});

test('old-kit records count, records from untrusted authors do not', () => {
    const b = posted(brief());
    assert.equal(hold([b, oldNote('imp_1')]), null);
    assert.equal(hold([b, oldNote('imp_1'), oldNote('imp_2', 'stranger')]), null);
    assert.equal(hold([b, oldNote('imp_1'), oldNote('imp_2', 'nitsuah', 'success')]), null);
    assert.deepEqual(hold([b, oldNote('imp_1'), oldNote('imp_2')]).runs, ['imp_1', 'imp_2']);
});

test('the same run in the ledger and on GitHub counts once; infra and passed runs not at all', () => {
    const comments = [posted(brief()), oldNote('imp_1')];
    assert.equal(hold(comments, [row('imp_1', brief())]), null);
    assert.equal(hold(comments, [row('imp_2', brief(), { infra: 'model-switch' }), row('imp_3', brief(), { gate: { pass: true } })]), null);
    assert.deepEqual(hold(comments, [row('imp_2', brief())]).runs, ['imp_1', 'imp_2']);
});

test('a re-posted or decorated brief is the same brief; a different one starts again', () => {
    const two = [posted(brief()), oldNote('imp_1'), oldNote('imp_2')];
    for (const body of ['Change src/a.js.', '## Fix\nChange src/a.js.', '1. Change src/a.js.'])
        assert.equal(briefKey(focusBrief(brief(body, 'maxLines: 400\n'), { cls: 'test-fail' })), briefKey(brief(body)), body);
    assert.equal(briefKey(brief()), briefKey(`${brief()}\n### Known pitfalls (from PR #3)\n- tests\n`));
    assert.ok(hold([...two, posted(brief())]));
    assert.equal(hold([...two, posted(brief('Write `x = 1` on line 3 of a.js.'))]), null);
});

test('a new record names its brief, so a late note is not charged to the brief that replaced it', () => {
    const before = brief();
    const late = by('nitsuah', failurePointBlock(row('imp_2', before, { metrics: { end: 'killed-timeout', toolTurns: 18, firstEditTurn: 3 } })));
    const comments = [posted(before), oldNote('imp_1'), posted(brief('Something else in a.js.')), late];
    assert.equal(hold(comments), null);
    assert.deepEqual(timeoutRuns({ comments, repo: 'one', issue: 1, briefHash: briefSourceHash(briefFromComments([posted(before)])) }), ['imp_1', 'imp_2']);
});

test('the note carries the red output only when nothing in it looks private', () => {
    assert.equal(publicOutput('not ok 1 - adds\n  expected 2, got 3'), 'not ok 1 - adds\n  expected 2, got 3');
    for (const secret of ['API_KEY=abcdef123456', '[redacted]', 'postgres://u:hunter2@db/x', 'password is hunter2hunter2', '"token": "abcdefghij"', '-----BEGIN RSA PRIVATE KEY-----'])
        assert.equal(publicOutput(`not ok 1\n${secret}`), '', secret);
    const out = publicOutput('a@b.co /home/sam/x/y.js <!-- imp-brief --> Q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8');
    assert.doesNotMatch(out, /a@b\.co|sam|<!--|imp-brief|Q1w2e3/);
});

test('felguard sends it to a re-brief, never a requeue or a "Start here" copy', () => {
    const comments = [posted(brief()), oldNote('imp_1'), oldNote('imp_2')];
    const note = `${hold(comments).note}\n<!-- imp-run {"phase":"test","end":"killed-timeout"} -->`;
    assert.equal(classify({ kind: 'issue', repo: 'one', labels: ['imp:failed'], comments: [...comments.map((c) => c.body), note] }).cls, 'timeout');
    assert.deepEqual(LADDERS.timeout, ['rebrief-agent', 'split', 'digest']);
    assert.equal(hold([...comments, by('nitsuah', note)]).note, '', 'posted once');
    const same = brief('Change   src/a.js.', 'maxLines: 300\n');
    assert.match(checkRebrief(same, brief(), { repo: 'one', number: 1, timedOut: true }).why, /same instructions/);
});

test('raw test output is posted only when the machine opted in', () => {
    const rows = [{ id: 'imp_1', gate: { testTail: 'not ok 1 - boom' } }];
    assert.doesNotMatch(timeoutNote({ runs: ['imp_1'], rows, env: {} }), /boom/);
    assert.match(timeoutNote({ runs: ['imp_1'], rows, env: { IMPS_COMMENT_OUTPUT: '1' } }), /boom/);
});
