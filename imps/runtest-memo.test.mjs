import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fingerprint, memoPath, readMemo, writeMemo, decide, replayable, replayText, memoEnabled, MEMO_MARK } from './runtest-memo.mjs';
import { summarizeRun } from './lib.mjs';

const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });
function repo() {
    const d = mkdtempSync(join(tmpdir(), 'memo-'));
    git(d, 'init', '-q'); git(d, 'config', 'user.email', 't@t'); git(d, 'config', 'user.name', 't');
    writeFileSync(join(d, 'a.js'), 'one\n'); git(d, 'add', '.'); git(d, 'commit', '-qm', 'init');
    return d;
}

test('fingerprint changes on tracked edits, new files, commits and commands, and only then', () => {
    const d = repo();
    try {
        const cmds = ['npm test', ''];
        const f0 = fingerprint(d, cmds);
        assert.match(f0, /^[0-9a-f]{64}$/);
        assert.equal(fingerprint(d, cmds), f0);
        assert.notEqual(fingerprint(d, ['npm run test', '']), f0);
        writeFileSync(join(d, 'a.js'), 'two\n');
        const f1 = fingerprint(d, cmds); assert.notEqual(f1, f0);
        writeFileSync(join(d, 'b.js'), 'x\n');
        const f2 = fingerprint(d, cmds); assert.notEqual(f2, f1);
        writeFileSync(join(d, 'b.js'), 'y\n');
        const f3 = fingerprint(d, cmds); assert.notEqual(f3, f2);
        git(d, 'add', '.'); git(d, 'commit', '-qm', 'two');
        assert.notEqual(fingerprint(d, cmds), f3);
        assert.equal(fingerprint(join(d, 'nope'), cmds), null);
    } finally { rmSync(d, { recursive: true, force: true }); }
});

test('memo lives in the git dir, outside the tree the gate checks', () => {
    const d = repo();
    try {
        const p = memoPath(d);
        assert.ok(p.replaceAll('\\', '/').includes('/.git/'));
        assert.equal(writeMemo(p, { fp: 'x', code: 1, output: 'boom' }), true);
        assert.deepEqual(readMemo(p), { fp: 'x', code: 1, output: 'boom' });
        assert.equal(git(d, 'status', '--porcelain').stdout, '');
        writeFileSync(p, '{broken'); assert.equal(readMemo(p), null);
    } finally { rmSync(d, { recursive: true, force: true }); }
});

test('decide replays only the same tree and never an infra failure', () => {
    assert.equal(decide(null, 'f').replay, false);
    assert.equal(decide({ fp: 'f', code: 1 }, null).replay, false);
    assert.equal(decide({ fp: 'g', code: 1 }, 'f').replay, false);
    const d = decide({ fp: 'f', code: 1, output: 'FAIL x', repeats: 2 }, 'f');
    assert.deepEqual(d, { replay: true, code: 1, output: 'FAIL x', runs: 1, repeats: 3 });
    assert.equal(decide({ fp: 'f', code: 0 }, 'f').replay, true);
    for (const c of [124, 137, 217, null]) assert.equal(decide({ fp: 'f', code: c }, 'f').replay, false);
    assert.equal(replayable(1, { spawnError: true }), false);
    assert.match(replayText(d), new RegExp(MEMO_MARK));
    assert.match(replayText(d), /FAIL x/);
});

test('kill switch, wiring, and the testRepeats metric', () => {
    assert.equal(memoEnabled({}), true);
    assert.equal(memoEnabled({ IMPS_RUNTEST_MEMO: '0' }), false);
    const rt = readFileSync(new URL('./runtest.mjs', import.meta.url), 'utf8');
    assert.match(rt, /memoEnabled\(\) && \(meta\.test \|\| meta\.lint\)/);
    assert.match(rt, /fingerprint\(run\.worktree, \[meta\.test \|\| '', meta\.lint \|\| ''\]\) === fp/);
    const ev = [
        { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'node /k/imps/runtest.mjs' } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: replayText({ code: 1, repeats: 1, output: '' }) }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: replayText({ code: 0, repeats: 2, output: '' }) }] }] } },
    ];
    const s = summarizeRun(ev);
    assert.equal(s.testRuns, 1);
    assert.equal(s.testRepeats, 2);
});
