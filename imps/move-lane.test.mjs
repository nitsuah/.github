import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moveJob, moveRun, specifierFor } from './move-lane.mjs';

const SRC = `const RATE = 2;

function twice(n) {
  return n * RATE;
}

export function price(n) {
  return twice(n);
}

export const label = (o) => ({ price: 1, x: o.twice });

export default function main() {
  return price(2);
}
`;

const repo = (text) => {
    const wt = mkdtempSync(join(tmpdir(), 'lane-'));
    const git = (...a) => execFileSync('git', ['-C', wt, ...a], { encoding: 'utf8' });
    git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t'); git('config', 'core.autocrlf', 'false');
    writeFileSync(join(wt, 'a.mjs'), text); git('add', '.'); git('commit', '-qm', 'base');
    return { wt, git };
};
const OPEN = 'Move ONE cohesive group of top-level functions, hooks or constants out of `a.mjs` into ONE new file';
const run = (wt, body, ask) => moveRun({ wt, meta: { move: 'true', issue: 7, repo: 'r' }, body, ask, log: () => {}, env: {} });

test('the lane does a named move with no model call and commits it', async () => {
    const { wt, git } = repo(SRC);
    try {
        const m = await run(wt, 'Move these top-level names from `a.mjs` into a new file `price.mjs`, verbatim: `price`.', () => assert.fail('no model needed'));
        assert.equal(m.end, 'script'); assert.equal(m.isError, false);
        assert.match(git('log', '-1', '--format=%B'), /move 3 declarations out of a\.mjs[\s\S]*Refs #7[\s\S]*9router imp/);
        assert.equal(git('status', '--porcelain'), '');
    } finally { rmSync(wt, { recursive: true, force: true }); }
});

test('an open move asks for names only, and a bad pick gets another try with the reason', async () => {
    const { wt } = repo(SRC);
    try {
        const prompts = [], replies = ['MOVE: main\nNEW: main.mjs\nTEST: a.test.js', 'MOVE: label\nNEW: the_label.mjs\nTEST: a.test.js'];
        const m = await run(wt, OPEN, async ({ prompt }) => { prompts.push(prompt); return { end: 'success', finalText: replies[prompts.length - 1] }; });
        assert.equal(m.end, 'script'); assert.equal(prompts.length, 2);
        assert.match(prompts[0], /Pick only from these names.*price \d+/); assert.match(prompts[1], /could not be moved: main is the default export/);
        assert.ok(existsSync(join(wt, 'the-label.mjs')));
    } finally { rmSync(wt, { recursive: true, force: true }); }
});

test('an impossible move ends at once; other briefs and the kill switch leave the imp to it', async () => {
    const { wt } = repo('function a() {}\n');
    try {
        const m = await run(wt, OPEN, () => assert.fail('no model needed'));
        assert.equal(m.end, 'brief-broken'); assert.match(m.finalText, /not an ES module/);
        assert.equal(await run(wt, 'Add a function.', null), null);
        assert.equal(await moveRun({ wt, meta: { move: 'true' }, body: OPEN, env: { IMPS_MOVE_LANE: '0' } }), null);
        assert.equal(readFileSync(join(wt, 'a.mjs'), 'utf8'), 'function a() {}\n');
    } finally { rmSync(wt, { recursive: true, force: true }); }
    assert.equal(moveJob({}, OPEN), null);
    assert.equal(specifierFor('lib/b.ts', "import x from './c';"), './b');
    assert.equal(specifierFor('lib/b.ts', "import x from './c.js';"), './b.js');
    assert.equal(specifierFor('lib/b.mjs', ''), './b.mjs');
});
