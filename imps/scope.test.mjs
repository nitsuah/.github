// The run -> gate scope handoff (.github#829): the record, and cleanup refusing to act without it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { issueFailures } from './attempts.mjs';
import { loopBudget } from './queue.mjs';
import { acceptScope, normalizeAllow, scopePaths, scopeProblem, SCOPE_VERSION } from './scope.mjs';

process.env.IMPS_HOME = mkdtempSync(join(tmpdir(), 'scope-home-'));
const { removeStrayUntracked, revertOutOfScope } = await import('./imp-worktree.mjs');
const { autoCommitScoped } = await import('./runner.mjs');

const temp = () => mkdtempSync(join(tmpdir(), 'scope test '));

test('normalizeAllow keeps spaces and brackets, splits on commas, and reads Windows separators', () => {
    assert.deepEqual(normalizeAllow(' my docs/a b.md ,app\\[slug]\\page.tsx,./src/, .\\lib\\x.js,,'),
        ['my docs/a b.md', 'app/[slug]/page.tsx', 'src/', 'lib/x.js']);
    assert.deepEqual(normalizeAllow('./'), ['./'], 'never emptied: an empty list reads as "no scope"');
    assert.deepEqual(normalizeAllow(undefined), []);
});

test('scopeProblem: only the record made from this brief, by this contract version, is accepted', () => {
    const brief = join(temp(), 'the brief.md');
    writeFileSync(brief, 'allow: src\\a b.js\nbody\n');
    const scope = acceptScope('src\\a b.js', brief);
    assert.equal(scope.version, SCOPE_VERSION);
    assert.deepEqual(scope.paths, ['src/a b.js']);
    assert.equal(scopeProblem(scope, 'src\\a b.js', brief), null);
    assert.equal(scopeProblem(JSON.parse(JSON.stringify(scope)), 'src/a b.js', brief), null);
    assert.match(scopeProblem(undefined, 'src/a b.js', brief), /no accepted scope is recorded/);
    assert.match(scopeProblem({ ...scope, version: SCOPE_VERSION + 1 }, 'src/a b.js', brief), /contract version/);
    assert.match(scopeProblem({ ...scope, paths: 'src/a b.js' }, 'src/a b.js', brief), /malformed/);
    assert.match(scopeProblem(scope, 'src', brief), /different allow list/);
    writeFileSync(brief, 'allow: src\\a b.js\r\nbody\r\n');
    assert.equal(scopeProblem(scope, 'src/a b.js', brief), null, 'line endings are not a change');
    writeFileSync(brief, 'allow: other\n');
    assert.match(scopeProblem(scope, 'src/a b.js', brief), /brief file changed/);
});

/** A repo (its path holds a space) with each file committed, then edited, plus untracked files. */
function repo(tracked, untracked = []) {
    const wt = temp();
    const git = (...args) => {
        const r = spawnSync('git', ['-C', wt, '-c', 'user.name=dev', '-c', 'user.email=d@d', ...args], { encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
        return r.stdout.trim();
    };
    const put = (f, text) => { mkdirSync(dirname(join(wt, f)), { recursive: true }); writeFileSync(join(wt, f), text); };
    git('init', '-q');
    git('config', 'user.name', 'dev');
    git('config', 'user.email', 'd@d');
    for (const f of tracked) put(f, 'base\n');
    git('add', '-A');
    git('commit', '-qm', 'base');
    for (const f of [...tracked, ...untracked]) put(f, 'edit\n');
    return { wt, git, read: (f) => readFileSync(join(wt, f), 'utf8'), has: (f) => existsSync(join(wt, f)) };
}

const briefFor = (allow) => {
    const path = join(temp(), 'brief.md');
    writeFileSync(path, `allow: ${allow}\n`);
    return acceptScope(allow, path);
};

test('both cleanups refuse a missing, unversioned or string scope and delete nothing', () => {
    const r = repo(['other.txt'], ['junk.txt']);
    const good = briefFor('src/');
    for (const bad of [undefined, null, 'src/', ['src/'], { ...good, version: 0 }, { ...good, briefHash: '' }]) {
        assert.throws(() => removeStrayUntracked(r.wt, bad), /cleanup refused/);
        assert.throws(() => revertOutOfScope(r.wt, bad), /cleanup refused/);
    }
    assert.equal(r.read('other.txt'), 'edit\n');
    assert.ok(r.has('junk.txt'));
    assert.throws(() => scopePaths(undefined), /no accepted scope/);
});

test('cleanup by scope: Windows separators, spaces and brackets keep the in-scope files', () => {
    const r = repo(['my docs/a b.md', 'out side.txt'], ['app/[slug]/new page.tsx', 'junk file.txt']);
    const scope = briefFor('my docs\\a b.md, app\\[slug]\\');
    assert.deepEqual(removeStrayUntracked(r.wt, scope), ['junk file.txt']);
    assert.deepEqual(revertOutOfScope(r.wt, scope), ['out side.txt']);
    assert.equal(r.read('my docs/a b.md'), 'edit\n');
    assert.ok(r.has('app/[slug]/new page.tsx'));
    assert.equal(r.read('out side.txt'), 'base\n');
});

test('restoring a bracketed path does not also restore what it matches as a glob', () => {
    const r = repo(['app/[slug]/page.tsx', 'app/s/page.tsx']);
    assert.deepEqual(revertOutOfScope(r.wt, briefFor('app/s/')), ['app/[slug]/page.tsx']);
    assert.equal(r.read('app/[slug]/page.tsx'), 'base\n');
    assert.equal(r.read('app/s/page.tsx'), 'edit\n', 'the in-scope edit survives');
});

test('the runner commit of a bracketed path does not stage what it matches as a glob', () => {
    const r = repo(['app/[slug]/page.tsx', 'app/s/page.tsx']);
    autoCommitScoped(r.wt, ['app/[slug]/'], 1);
    assert.equal(r.git('show', '--name-only', '--format=', 'HEAD'), 'app/[slug]/page.tsx');
    assert.equal(r.git('diff', '--name-only'), 'app/s/page.tsx');
});

test('the fix round checks the recorded scope before the model runs, and never resets after a held gate', () => {
    const src = readFileSync(new URL('./fix.mjs', import.meta.url), 'utf8');
    assert.ok(src.indexOf('scopeProblem(r.scope') > 0 && src.indexOf('scopeProblem(r.scope') < src.indexOf('await runClaude'));
    assert.equal(src.match(/scopeHeld/g).length, 2);
});

test('a gate stopped only for want of a record costs the issue no attempt and no cooldown', () => {
    const run = (n, gate) => ({ id: `imp_${n}`, repo: 'r', issue: 1, startedAt: new Date(Date.now() - n * 1000).toISOString(), endedAt: new Date().toISOString(), metrics: { end: 'success', turns: 9, toolTurns: 9 }, gate });
    const missing = { pass: false, scopeHeld: true, scopeMissing: true, reasons: ['scope not verified'] };
    const rows = [run(1, missing), run(2, missing)];
    assert.equal(issueFailures(rows, 'r', 1), 0);
    assert.deepEqual(loopBudget(rows).cooldown, {});
    const differs = rows.map((r) => ({ ...r, gate: { ...missing, scopeMissing: undefined } }));
    assert.equal(issueFailures(differs, 'r', 1), 2);
    assert.ok(loopBudget(differs).cooldown.r);
});

test.after(() => rmSync(process.env.IMPS_HOME, { recursive: true, force: true }));
