import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keepBoth, keepbothArgs, KEEPBOTH_FILES, ATTRIBUTES } from './keepboth.mjs';

const BASE = '# Changelog\n\n## Unreleased\n\n- old entry\n';

test('two sibling Unreleased entries both survive, in order, without duplicates', () => {
    const ours = BASE.replace('- old entry', '- ours entry\n- old entry');
    const theirs = BASE.replace('- old entry', '- theirs entry\n- old entry');
    assert.equal(keepBoth(BASE, ours, theirs), '# Changelog\n\n## Unreleased\n\n- ours entry\n- theirs entry\n- old entry\n');
    assert.equal(keepBoth(BASE, ours, ours), ours);
});

test('the same entry added on both sides appears once; an entry theirs deleted is kept', () => {
    const ours = BASE + '- shared\n', theirs = BASE.replace('- old entry\n', '') + '- shared\n- more\n';
    assert.equal(keepBoth(BASE, ours, theirs), BASE + '- shared\n- more\n');
});

test('CRLF files keep their line endings', () => {
    const crlf = (s) => s.replace(/\n/g, '\r\n');
    assert.equal(keepBoth(crlf(BASE), crlf(BASE + '- a\n'), crlf(BASE + '- b\n')), crlf(BASE + '- a\n- b\n'));
});

test('the per-command flags name the driver and the kit attributes file, and never touch repo config', () => {
    const a = keepbothArgs('/kit/keepboth.mjs');
    assert.equal(a.filter((x) => x === '-c').length, 3);
    assert.ok(a.some((x) => x.startsWith('merge.keepboth.driver=node "/kit/keepboth.mjs" %O %A %B %P')));
    assert.deepEqual(KEEPBOTH_FILES, ['CHANGELOG.md', 'docs/CHANGELOG.md', 'TASKS.md']);
    assert.match(readFileSync(ATTRIBUTES, 'utf8'), /^TASKS\.md merge=keepboth$/m);
});

const git = (cwd, args, extra = []) => spawnSync('git', [...extra, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

test('in a real repo, sibling CHANGELOG edits merge cleanly with the driver; a real conflict elsewhere still conflicts', { skip: spawnSync('git', ['--version']).status !== 0 }, () => {
    const d = mkdtempSync(join(tmpdir(), 'kb-'));
    try {
        git(d, ['init', '-q', '-b', 'main']);
        git(d, ['config', 'core.autocrlf', 'false']); // Git for Windows would rewrite the checked-out lines under test
        mkdirSync(join(d, 'src'));
        writeFileSync(join(d, 'CHANGELOG.md'), BASE); writeFileSync(join(d, 'src/a.txt'), 'one\n');
        git(d, ['add', '-A']); git(d, ['commit', '-qm', 'base']);
        git(d, ['checkout', '-qb', 'side']);
        writeFileSync(join(d, 'CHANGELOG.md'), BASE.replace('- old entry', '- side entry\n- old entry')); writeFileSync(join(d, 'src/a.txt'), 'side\n');
        git(d, ['commit', '-qam', 'side']);
        git(d, ['checkout', '-q', 'main']);
        writeFileSync(join(d, 'CHANGELOG.md'), BASE.replace('- old entry', '- main entry\n- old entry')); writeFileSync(join(d, 'src/a.txt'), 'main\n');
        git(d, ['commit', '-qam', 'main']);
        const plain = git(d, ['merge', 'side']);
        assert.notEqual(plain.status, 0); // without the driver, both files conflict
        git(d, ['merge', '--abort']);
        const kept = git(d, ['merge', 'side'], keepbothArgs());
        assert.notEqual(kept.status, 0); // src/a.txt is a real conflict and still conflicts
        assert.match(readFileSync(join(d, 'src/a.txt'), 'utf8'), /<<<<<<</);
        const log = readFileSync(join(d, 'CHANGELOG.md'), 'utf8');
        assert.ok(!/<<<<<<</.test(log), log);
        assert.match(log, /- main entry\n- side entry\n- old entry/);
    } finally { rmSync(d, { recursive: true, force: true }); }
});
