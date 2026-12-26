// The one-time scope backfill (.github#829) on a sample ledger.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { briefSourceHash } from './queue.mjs';
import { acceptScope, scopeProblem } from './scope.mjs';

const CLI = fileURLToPath(new URL('./scope.mjs', import.meta.url));
const BRIEF = '---\nrepo: r\nissue: 5\nallow: src\\a b.js, app/[slug]/\n---\nDo it.\n';
const PATHS = ['src/a b.js', 'app/[slug]/'];

function sample() {
    const home = mkdtempSync(join(tmpdir(), 'scope backfill '));
    const wt = join(home, 'work tree');
    mkdirSync(wt);
    const started = Date.now() - 3600_000;
    const at = new Date(started).toISOString();
    const brief = (name, text = BRIEF, mtime = started - 60_000) => {
        const path = join(home, `${name}.md`);
        writeFileSync(path, text);
        utimesSync(path, new Date(mtime), new Date(mtime));
        return path;
    };
    const row = (id, extra) => ({ id, repo: 'r', issue: 5, startedAt: at, worktree: wt, brief: brief(id), ...extra });
    const later = Date.now();
    const kept = { version: 1, briefHash: 'x', paths: ['lib/'] };
    const rows = [
        row('running', { pid: process.pid }),
        row('waiting', { endedAt: at, metrics: { end: 'success' } }),
        row('open', { pr: 'u', outcome: 'open', brief: brief('rewritten-same', `---\nkind: bug\n${BRIEF.slice(4)}\n\n## Previous attempt failed\nx\n`, later), sourceBriefHash: briefSourceHash(BRIEF) }),
        row('changed', { pr: 'u', outcome: 'open', brief: brief('rewritten-other', BRIEF.replace('src', 'lib'), later), sourceBriefHash: briefSourceHash(BRIEF) }),
        row('gone', { pr: 'u', brief: join(home, 'nope.md') }),
        row('kept', { pr: 'u', scope: kept }),
        row('merged', { pr: 'u', outcome: 'merged' }),
        row('gated', { endedAt: at, gate: { pass: false } }),
        row('dead', { pid: 2 ** 30 }),
        row('broken', { endedAt: at, metrics: { end: 'brief-broken' } }),
        row('old', { endedAt: at, startedAt: new Date(started - 3 * 86400_000).toISOString() }),
    ];
    const ledger = join(home, 'runs.jsonl');
    writeFileSync(ledger, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, IMPS_HOME: home } });
    const read = () => Object.fromEntries(readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((r) => [r.id, r]));
    return { run, read, text: () => readFileSync(ledger, 'utf8'), kept, done: () => rmSync(home, { recursive: true, force: true }) };
}

test('dry run reports each live row and writes nothing', () => {
    const s = sample();
    try {
        const before = s.text();
        const r = s.run('--backfill', '--dry-run');
        assert.equal(r.status, 0, r.stderr);
        const states = Object.fromEntries(r.stdout.trim().split('\n').slice(0, -1).map((l) => [l.split(' ')[0], l.match(/\)  ([^:]+)/)[1]]));
        assert.deepEqual(states, { running: 'would fill', waiting: 'would fill', open: 'would fill', changed: 'cannot fill', gone: 'cannot fill', kept: 'already recorded' });
        assert.match(r.stdout, /changed .*rewritten after the run started/);
        assert.match(r.stdout, /gone .*brief file is gone/);
        assert.match(r.stdout, /dry run, nothing written: would fill 3, already recorded 1, cannot fill 2/);
        assert.equal(s.text(), before);
    } finally { s.done(); }
});

test('backfill records what the gate accepts, once, and replaces no record', () => {
    const s = sample();
    try {
        assert.match(s.run('--backfill').stdout, /filled 3, already recorded 1, cannot fill 2/);
        const rows = s.read();
        for (const id of ['running', 'waiting', 'open']) {
            assert.deepEqual(rows[id].scope.paths, PATHS, id);
            assert.equal(scopeProblem(rows[id].scope, 'src\\a b.js, app/[slug]/', rows[id].brief), null, id);
            assert.deepEqual(rows[id].scope, acceptScope('src\\a b.js, app/[slug]/', rows[id].brief));
        }
        for (const id of ['changed', 'gone', 'merged', 'gated', 'dead', 'broken', 'old']) assert.equal(rows[id].scope, undefined, id);
        assert.deepEqual(rows.kept.scope, s.kept);
        const after = s.text();
        assert.match(s.run('--backfill').stdout, /filled 0, already recorded 4, cannot fill 2/);
        assert.equal(s.text(), after);
    } finally { s.done(); }
});

test('anything but --backfill [--dry-run] is refused without writing', () => {
    const s = sample();
    try {
        const before = s.text();
        for (const args of [[], ['--backfill', '--dryrun']]) assert.equal(s.run(...args).status, 2);
        assert.equal(s.text(), before);
    } finally { s.done(); }
});
