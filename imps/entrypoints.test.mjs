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
// IMPS_HOME is always set; install scripts have no run) and the output it must print, which only the target produces. `fail` is for a script
// whose cheapest run is a refused one: it must exit 1 with that message on stderr.
export const SHIMS = [
    { file: 'groom.mjs', target: 'groom/groom.mjs', run: { env: { IMPS_GROOM: '' }, out: /groom disabled/ } },
    { file: 'groom-det.mjs', target: 'groom/groom-det.mjs', run: { env: { IMPS_GROOM: '0' }, args: ['--dry-run'] } },
    { file: 'rsi.mjs', target: 'rsi/rsi.mjs', run: { env: { IMPS_RSI: '0' }, out: /rsi disabled/ } },
    { file: 'ci-guard.mjs', target: 'guards/ci-guard.mjs', run: { env: { GUARD_REPO: '', GUARD_PR: '' }, fail: /GUARD_REPO and GUARD_PR are required/ } },
    { file: 'ci-guard-check.mjs', target: 'guards/ci-guard-check.mjs', run: { env: { CHECK_MODE: 'neither' }, fail: /CHECK_MODE must be start or finish/ } },
    { file: 'size-ratchet.mjs', target: 'guards/size-ratchet.mjs', run: { args: ['/no/such/root'], fail: /git ls-files failed/ } },
    // Install scripts: syntax-checked, never run (uninstall.sh ignores --dry-run and would remove this machine's cron lines and wrappers).
    ...['setup', 'update', 'uninstall'].map((n) => ({ file: `${n}.sh`, target: `install/${n}.sh` })),
    ...['setup', 'update', 'uninstall', 'doctor'].map((n) => ({ file: `${n}.ps1`, target: `install/${n}.ps1` })),
    { file: 'demonguard.mjs', target: 'guards/demonguard.mjs', run: { args: ['--dry-run'], out: /"event":"demonguard"/ } },
];

const tool = (cmd, args, env = {}) => spawnSync(cmd, args, { encoding: 'utf8', env: { ...process.env, ...env } });
// null when the tool is not installed here (a Linux CI image has pwsh, a minimal container may not): that language is then skipped.
function syntaxErrors(f) {
    const abs = join(KIT_DIR, f);
    if (f.endsWith('.mjs')) { const r = tool(process.execPath, ['--check', abs]); return r.status === 0 ? '' : r.stderr; }
    if (f.endsWith('.sh')) { const r = tool('bash', ['-n', abs]); return r.error ? null : r.status === 0 ? '' : r.stderr; }
    const ps = '$e=$null;$t=$null;[void][System.Management.Automation.Language.Parser]::ParseFile($env:PS_PATH,[ref]$t,[ref]$e);if($e.Count){$e|ForEach-Object{$_.Message};exit 1}';
    const r = tool('pwsh', ['-NoProfile', '-NonInteractive', '-Command', ps], { PS_PATH: abs });
    return r.error ? null : r.status === 0 ? '' : r.stdout + r.stderr;
}

// Parse errors that were already on main when the file moved; a move PR does not fix them. `"$RunnerPath: ..."` in
// uninstall.ps1 is a hard parse error (it needs `${RunnerPath}:`), so that script cannot run today. Delete the entry
// when it is fixed: the test below fails if a listed file starts to parse.
const KNOWN_PARSE_ERRORS = new Set(['install/uninstall.ps1']);

const lines = (f) => readFileSync(join(KIT_DIR, f), 'utf8').split(/\r?\n/).filter((l) => l.trim());

test('every shim is at most three lines, names a target that exists, and parses', () => {
    assert.ok(SHIMS.length > 0);
    for (const s of SHIMS) {
        const body = lines(s.file);
        assert.ok(body.length <= 3, `${s.file} is ${body.length} lines`);
        assert.ok(existsSync(join(KIT_DIR, s.target)), `${s.file}: ${s.target} is missing`);
        assert.ok(body.join('\n').includes(s.file.endsWith('.mjs') ? `'./${s.target}'` : s.target), `${s.file} does not point at ${s.target}`);
        for (const f of [s.file, s.target]) {
            const err = syntaxErrors(f);
            if (KNOWN_PARSE_ERRORS.has(f)) assert.notEqual(err ?? 'skipped', '', `${f} parses now: remove it from KNOWN_PARSE_ERRORS`);
            else assert.equal(err ?? '', '', `${f} does not parse`);
        }
    }
});

test('a guarded script exports main(), so its shim does the work instead of silently doing nothing', () => {
    for (const s of SHIMS.filter((x) => /import \{ main \}/.test(lines(x.file).join('\n')))) {
        assert.match(readFileSync(join(KIT_DIR, s.target), 'utf8'), /^export (?:async )?function main\b/m, `${s.target} must export main()`);
        assert.match(lines(s.file).join('\n'), /^main\(\)/m, `${s.file} must call main()`);
    }
});

test('install shims pass their arguments and exit status through', () => {
    for (const s of SHIMS.filter((x) => x.file.endsWith('.ps1'))) {
        const body = lines(s.file).join('\n');
        assert.match(body, /@args/, s.file);
        assert.match(body, /exit \$LASTEXITCODE/, `${s.file}: without it a failing target still exits 0`);
    }
    for (const s of SHIMS.filter((x) => x.file.endsWith('.sh'))) assert.match(lines(s.file).join('\n'), /^exec .*"\$@"$/m, s.file);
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
