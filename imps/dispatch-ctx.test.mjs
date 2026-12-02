// dispatch-ctx.mjs runs at import (parseArgs, ~/.imps setup), so it is tested in a child process with a temp IMPS_HOME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CTX = new URL('./dispatch-ctx.mjs', import.meta.url).href;
const run = (args, home) => spawnSync(process.execPath, ['--input-type=module', '-e',
    `const c = await import(${JSON.stringify(CTX)}); console.log(JSON.stringify({ home: c.HOME, dry: c.dry, perRepo: c.perRepo, machine: typeof c.MACHINE, log: typeof c.log, gh: typeof c.gh }));`, '--', ...args],
{ encoding: 'utf8', env: { ...process.env, IMPS_HOME: home } });

test('dispatch-ctx starts the same way dispatch did: args, HOME, briefs dir, machine, log and gh', () => {
    const home = mkdtempSync(join(tmpdir(), 'ctx-'));
    try {
        const r = run(['--dry-run', '--per-repo', '2'], home);
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').at(-1)), { home, dry: true, perRepo: 2, machine: 'string', log: 'function', gh: 'function' });
        assert.ok(existsSync(join(home, 'briefs')));
        const bad = run(['--per-repo', '0'], home);
        assert.equal(bad.status, 2);
        assert.match(bad.stderr, /--per-repo must be a positive integer/);
    } finally { rmSync(home, { recursive: true, force: true }); }
});
