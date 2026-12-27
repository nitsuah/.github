// node --test imps/runtest-format.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// lint: fails with prettier's words while any .txt holds "BAD". format: rewrites every .txt, in scope or not.
const LINT = "const fs=require('fs');if(['a.txt'].some(f=>fs.readFileSync(f,'utf8').includes('BAD'))){console.log('[warn] Code style issues found in 1 file.');process.exit(1)}";
const FIX = "const fs=require('fs');for(const f of ['a.txt','other.txt'])fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace('BAD','good'))";

test('runtest formats only the files the imp changed, then lints again', () => {
    const home = mkdtempSync(join(tmpdir(), 'rtf-home-'));
    const wt = mkdtempSync(join(tmpdir(), 'rtf-wt-'));
    const git = (...a) => execFileSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { encoding: 'utf8' }).trim();
    try {
        git('init', '-q');
        for (const [f, text] of [['a.txt', 'start\n'], ['other.txt', 'BAD untouched\n'], ['lint.js', LINT], ['fix.js', FIX], ['ran.js', "console.log('tested', require('fs').readFileSync('a.txt','utf8'))"]]) writeFileSync(join(wt, f), text);
        git('add', '-A');
        git('commit', '-qm', 'base');
        const baseSha = git('rev-parse', 'HEAD');
        writeFileSync(join(wt, 'a.txt'), 'BAD mine\n');
        const brief = join(home, 'brief.md');
        writeFileSync(brief, `---\nrepo: r\nissue: 1\ntest: node ran.js\nlint: node lint.js\nformat: node fix.js\nmaxLines: 100\nallow: a.txt\n---\n## Issue\nx\n`);
        writeFileSync(join(home, 'runs.jsonl'), JSON.stringify({ id: 'imp_1', repo: 'r', issue: 1, worktree: wt, brief, baseSha }) + '\n');
        const r = spawnSync(process.execPath, [join(HERE, 'runtest.mjs')], { cwd: wt, encoding: 'utf8', env: { ...process.env, IMPS_HOME: home } });
        assert.equal(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout, /ran the repo formatter on a\.txt\./);
        assert.match(r.stdout, /tested good mine/, 'tests run again on the formatted files');
        assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'good mine\n');
        assert.equal(readFileSync(join(wt, 'other.txt'), 'utf8'), 'BAD untouched\n', 'a file outside the task is put back');
    } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(wt, { recursive: true, force: true });
    }
});
