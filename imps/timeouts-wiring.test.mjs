// How the dispatcher's neighbours treat a brief held for hitting the run limit (#1108).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { timeoutHold } from './timeouts.mjs';
import { classify, LADDERS } from './felguard-lib.mjs';
import { checkRebrief } from './rebrief.mjs';

const brief = (text = 'Change src/a.js.', extra = '') => `---\nrepo: one\nissue: 1\ntest: docker run --rm -v {wt}:/app -w /app node:22 node --test a.test.mjs\nallow: a.js\n${extra}---\n${text}\n`;
const by = (login, body, at = '2026-01-01T00:00:00Z') => ({ author: { login }, body, createdAt: at });
const posted = (b, at) => by('nitsuah', `<!-- imp-brief -->\n\`\`\`markdown\n${b}\`\`\``, at);
// What an old kit posts: a record with no run id and no brief hash.
const oldNote = (run, login = 'nitsuah', end = 'killed-timeout') => by(login, `The imp didn't pass the gate (run ${run}: x).\n<!-- imp-run {"v":1,"end":"${end}","toolTurns":18,"firstEditTurn":3,"minutes":15} -->`);
const hold = (comments, rows = []) => timeoutHold({ comments, rows, repo: 'one', issue: 1, env: {} });
test('felguard sends it to a re-brief, never a requeue or a "Start here" copy', () => {
    const comments = [posted(brief()), oldNote('imp_1'), oldNote('imp_2')];
    const note = `${hold(comments).note}\n<!-- imp-run {"phase":"test","end":"killed-timeout"} -->`;
    assert.equal(classify({ kind: 'issue', repo: 'one', labels: ['imp:failed'], comments: [...comments.map((c) => c.body), note] }).cls, 'timeout');
    assert.deepEqual(LADDERS.timeout, ['rebrief-agent', 'split', 'digest']);
    assert.equal(hold([...comments, by('nitsuah', note)]).note, '', 'posted once');
    const same = brief('Change   src/a.js.', 'maxLines: 300\n');
    assert.match(checkRebrief(same, brief(), { repo: 'one', number: 1, timedOut: true }).why, /same instructions/);
});
