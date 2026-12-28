import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codeLanes, exactSteps, retypedSteps } from './apply-lane.mjs';
import { buildBrief } from './feed-lib.mjs';
import { parseBrief } from './lib.mjs';

const EDIT = '## The fix\n1. In `a.mjs`, find:\n~~~\nexport const a = 1;\n~~~\nand replace it with:\n~~~\nexport const a = 2; // $& stays\n~~~';
const CREATE = '2. Create `a.test.mjs` with exactly this content:\n~~~js\n// a test\n~~~';
const TESTS = '\n\n## Tests\nCreate `a.test.mjs`:\n- a is 2';
const lane = async (body, { status = 0, env = {}, allow = 'a.mjs,a.test.mjs' } = {}) => {
    const wt = mkdtempSync(join(tmpdir(), 'apply-'));
    const git = (...a) => execFileSync('git', ['-C', wt, ...a], { encoding: 'utf8' });
    try {
        git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t'); git('config', 'core.autocrlf', 'false');
        writeFileSync(join(wt, 'a.mjs'), 'export const a = 1;\n'); git('add', '.'); git('commit', '-qm', 'base');
        let ran = 0;
        const r = await codeLanes({ wt, meta: { issue: 5, allow, test: 't' }, body, env, log: () => {}, move: async () => null, shell: () => { ran++; return { status }; } });
        return { ...r, ran, a: readFileSync(join(wt, 'a.mjs'), 'utf8'), made: existsSync(join(wt, 'a.test.mjs')), commits: git('rev-list', '--count', 'HEAD').trim() };
    } finally { rmSync(wt, { recursive: true, force: true }); }
};

test('a brief that is only exact steps is finished without a model once its test passes', async () => {
    const r = await lane(`${EDIT}\n${CREATE}${TESTS}`);
    assert.equal(r.metrics.end, 'script'); assert.equal(r.commits, '2');
    assert.equal(r.a, 'export const a = 2; // $& stays\n'); assert.ok(r.made);
});

test('blank lines around the blocks do not send a brief to a model; other wording is named', async () => {
    const airy = `${EDIT}\n\n${CREATE}`.replace(/:\n~~~/g, ':\n\n~~~').replace('~~~\nand replace', '~~~\n\nand replace');
    const r = await lane(airy);
    assert.equal(r.metrics.end, 'script'); assert.equal(r.a, 'export const a = 2; // $& stays\n');
    assert.deepEqual(exactSteps(airy), exactSteps(`${EDIT}\n${CREATE}`));
    assert.deepEqual(retypedSteps(airy), []);
    assert.deepEqual(retypedSteps(`${EDIT}\n3. At the end of \`a.mjs\` add:\n\n~~~js\nx();\n~~~\n4. Run it.\n\n## Tests\n~~~\nsample\n~~~`), [3]);
});

test('when the test fails or steps remain, the edits stay and the imp is told', async () => {
    const red = await lane(`${EDIT}\n${CREATE}`, { status: 1 });
    assert.equal(red.metrics, undefined); assert.match(red.note, /already applied.*`a\.mjs`.*still fails/); assert.equal(red.commits, '1'); assert.match(red.a, /= 2/);
    const rest = await lane(EDIT + TESTS);
    assert.equal(rest.ran, 0); assert.match(rest.note, /remaining steps \(the tests\)/); assert.match(rest.a, /= 2/);
    const more = await lane(`${CREATE}\n3. Write the code.${TESTS}`);
    assert.equal(more.ran, 0); assert.match(more.note, /test file is finished: do not change it\. Do the remaining steps, run/);
    assert.match(red.note, /test file is finished: do not change it\. The test still fails/);
    assert.doesNotMatch(rest.note, /is finished/, 'an edited or missing test file is not a finished one');
    assert.equal(exactSteps(`${EDIT}\n${CREATE}\n3. Update the docs.`).complete, false);
});

test('nothing changes when an edit does not fit, is out of scope, or the lane is off', async () => {
    for (const [body, opt] of [[EDIT.replace('a = 1', 'b = 1')], [EDIT, { allow: 'b.mjs' }], [EDIT, { env: { IMPS_APPLY_LANE: '0' } }], ['## The fix\n1. Change a to 2.']]) {
        const r = await lane(body, opt);
        assert.deepEqual([r.note, r.metrics, r.a, r.commits], ['', undefined, 'export const a = 1;\n', '1']);
    }
});

test('it reads the briefs the feeder writes', () => {
    const draft = { why: 'Because.', edits: [{ file: 'a.mjs', find: 'x\ny', replace: 'z' }, { file: 'a.mjs', find: 'q', replace: '' }, { file: 'n.mjs', find: '', replace: 'new' }], tests: ['- one', '- two'] };
    const brief = buildBrief({ repo: 'r', issue: 1, draft, pick: { test: 'a.test.mjs', create: 'n.mjs', sources: ['a.mjs'] }, recipe: { test: 't {tests}' } });
    const s = exactSteps(parseBrief(brief).body);
    assert.deepEqual(s, { edits: [{ file: 'a.mjs', search: 'x\ny', replace: 'z' }, { file: 'a.mjs', search: 'q', replace: '' }], creates: [{ file: 'n.mjs', content: 'new\n' }], complete: false });
});
