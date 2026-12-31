// dispatch-ctx.mjs runs at import (parseArgs, ~/.imps setup), so it is tested in a child process with a temp IMPS_HOME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CTX = new URL('./dispatch-ctx.mjs', import.meta.url).href;
const run = (args, home) => spawnSync(process.execPath, ['--input-type=module', '-e',
    `const c = await import(${JSON.stringify(CTX)}); console.log(JSON.stringify({ home: c.HOME, dry: c.dry, perRepo: c.perRepo, machine: typeof c.MACHINE, log: typeof c.log, gh: typeof c.gh, searchCache: typeof c.searchCache?.get }));`, '--', ...args],
{ encoding: 'utf8', env: { ...process.env, IMPS_HOME: home } });

test('dispatch-ctx starts the same way dispatch did: args, HOME, briefs dir, machine, log and gh', () => {
    const home = mkdtempSync(join(tmpdir(), 'ctx-'));
    try {
        const r = run(['--dry-run', '--per-repo', '2'], home);
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').at(-1)), { home, dry: true, perRepo: 2, machine: 'string', log: 'function', gh: 'function', searchCache: 'function' });
        assert.ok(existsSync(join(home, 'briefs')));
        const bad = run(['--per-repo', '0'], home);
        assert.equal(bad.status, 2);
        assert.match(bad.stderr, /--per-repo must be a positive integer/);
    } finally { rmSync(home, { recursive: true, force: true }); }
});

// The dispatcher: the script and the modules split from it.
const DISPATCH = ['dispatch.mjs', 'dispatch-router.mjs', 'dispatch-github.mjs', 'dispatch-proc.mjs', 'dispatch-claims.mjs', 'dispatch-sweeps.mjs', 'dispatch-work.mjs', 'dispatch-lock.mjs', 'dispatch-pick.mjs'];

test('every dispatch-ctx name that the dispatcher uses is exported and imported (the 12:13Z loadHomeConfig crash)', async () => {
    const { readFileSync } = await import('node:fs');
    const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
    const ctx = read('./dispatch-ctx.mjs');
    const decl = (src) => new Set([...src.matchAll(/^(?:export\s+)?(?:async\s+)?(?:function\*?|const|let|class)\s+(\w+)/gm)].map((m) => m[1]));
    for (const f of DISPATCH) {
        const d = read(`./${f}`).replace(/\r\n/g, '\n');
        const imported = new Set((d.match(/^import \{([^}]*)\} from '\.\/dispatch-ctx\.mjs';$/m)?.[1] || '').split(',').map((s) => s.trim()).filter(Boolean));
        const local = decl(d);
        const body = d.replace(/^import .*$/gm, '');
        const missing = [...decl(ctx)].filter((n) => !imported.has(n) && !local.has(n) && new RegExp(`\\b${n}\\b`).test(body)); // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- test only; n is a \w+ identifier from our own source
        assert.deepEqual(missing, [], `used in ${f} but not imported from dispatch-ctx.mjs: ${missing.join(', ')}`);
        for (const n of imported) assert.match(ctx, new RegExp(`^export (?:const|let|function) (?:\\{[^}]*\\b${n}\\b[^}]*\\}|${n}\\b)`, 'm'), n);
    }
});

test('dispatch-ctx exports searchCache with get function', () => {
    const home = mkdtempSync(join(tmpdir(), 'ctx-cache-'));
    try {
        const r = run(['--dry-run', '--per-repo', '1'], home);
        assert.equal(r.status, 0, r.stderr);
        const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
        assert.equal(out.searchCache, 'function');
    } finally { rmSync(home, { recursive: true, force: true }); }
});
