// Root entry-point shims (imps/docs/LAYOUT.md, "stable entry points"). Cron wrappers, the status line, pinned
// workflows and sibling spawns call these files by their old root path, so a module that moves into an area
// folder leaves a shim behind. This pins each shim: at most three lines, its target exists, it parses, and one
// cheap invocation reaches the target.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KIT_DIR } from './kit-files.mjs';

// file: the root shim. target: where the code lives. run: one invocation that does no work (a throwaway
// IMPS_HOME is always set) and the output it must print, which only the target produces. `fail` is for a script
// whose cheapest run is a refused one: it must exit 1 with that message on stderr.
export const SHIMS = [
    { file: 'groom.mjs', target: 'groom/groom.mjs', run: { env: { IMPS_GROOM: '' }, out: /groom disabled/ } },
    { file: 'groom-det.mjs', target: 'groom/groom-det.mjs', run: { env: { IMPS_GROOM: '0' }, args: ['--dry-run'] } },
    { file: 'rsi.mjs', target: 'rsi/rsi.mjs', run: { env: { IMPS_RSI: '0' }, out: /rsi disabled/ } },
    { file: 'ci-guard.mjs', target: 'guards/ci-guard.mjs', run: { env: { GUARD_REPO: '', GUARD_PR: '' }, fail: /GUARD_REPO and GUARD_PR are required/ } },
    { file: 'ci-guard-check.mjs', target: 'guards/ci-guard-check.mjs', run: { env: { CHECK_MODE: 'neither' }, fail: /CHECK_MODE must be start or finish/ } },
    { file: 'size-ratchet.mjs', target: 'guards/size-ratchet.mjs', run: { args: ['/no/such/root'], fail: /git ls-files failed/ } },
    { file: 'demonguard.mjs', target: 'guards/demonguard.mjs', run: { args: ['--dry-run'], out: /"event":"demonguard"/ } },
];

const lines = (f) => readFileSync(join(KIT_DIR, f), 'utf8').split(/\r?\n/).filter((l) => l.trim());

test('every shim is at most three lines, names a target that exists, and parses', () => {
    assert.ok(SHIMS.length > 0);
    for (const s of SHIMS) {
        const body = lines(s.file);
        assert.ok(body.length <= 3, `${s.file} is ${body.length} lines`);
        assert.ok(existsSync(join(KIT_DIR, s.target)), `${s.file}: ${s.target} is missing`);
        assert.ok(body.join('\n').includes(`'./${s.target}'`), `${s.file} does not point at ./${s.target}`);
        if (s.file.endsWith('.mjs')) {
            const r = spawnSync(process.execPath, ['--check', join(KIT_DIR, s.file)], { encoding: 'utf8' });
            assert.equal(r.status, 0, `${s.file}: ${r.stderr}`);
        }
    }
});

test('a guarded script exports main(), so its shim does the work instead of silently doing nothing', () => {
    for (const s of SHIMS.filter((x) => /import \{ main \}/.test(lines(x.file).join('\n')))) {
        assert.match(readFileSync(join(KIT_DIR, s.target), 'utf8'), /^export (?:async )?function main\b/m, `${s.target} must export main()`);
        assert.match(lines(s.file).join('\n'), /^main\(\)/m, `${s.file} must call main()`);
    }
});

test('running each .mjs shim reaches its target', () => {
    for (const s of SHIMS.filter((x) => x.run && x.file.endsWith('.mjs'))) {
        const home = mkdtempSync(join(tmpdir(), 'entry-'));
        try {
            const r = spawnSync(process.execPath, [join(KIT_DIR, s.file), ...(s.run.args || [])], {
                encoding: 'utf8', timeout: 30000, env: { ...process.env, IMPS_HOME: home, ...s.run.env },
            });
            if (s.run.fail) {
                assert.equal(r.status, 1, `${s.file} exited ${r.status}`);
                assert.match(r.stderr, s.run.fail, s.file);
                continue;
            }
            assert.equal(r.status, 0, `${s.file} exited ${r.status}: ${r.stderr}`);
            if (s.run.out) assert.match(r.stdout, s.run.out, s.file);
        } finally { rmSync(home, { recursive: true, force: true }); }
    }
});
