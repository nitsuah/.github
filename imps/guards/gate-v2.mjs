// Runner gate v2 (.github#877): what the runner's own tests never caught. Runner diffs deleted working logic (#866),
// built a second tier system next to WSJF (#871), raised size baselines, and shipped modules that do not load
// (vhs #330, #869). After the base gate, imp.mjs calls gateV2Reasons(), which adds, as "guard: ..." reasons:
//   - deletions: more than 40% of a touched file removed, outside a split brief (`move: true`);
//   - baselines/allowlists: any edit to a size baseline or allowlist file the brief's allow: does not name;
//   - package.json (and lockfiles) edited when allow: does not name them;
//   - a new CHANGELOG in a repo that had none;
//   - a new module named like an existing one in another directory (a second copy of a system);
//   - import smoke: each touched .js/.mjs/.cjs module is imported in Docker; a module that does not load fails the gate;
//   - the repo's full test command (`fullTest:` in the brief), when it is not the brief's own `test:`.
// Failure reasons start with "guard:", so the run row's gate.reasons carry them and felguard routes them (phase 'guard').
// Kill switches: IMPS_GATE_V2=0 (all of it), IMPS_GATE_SMOKE=0 (import smoke only). The size ratchet runs from here too.
import { spawnSync } from 'node:child_process';
import { basename, dirname, extname } from 'node:path';
import { ratchetOn, ratchetLimits, ratchetReasons, changedSizes, countLines } from './size-ratchet.mjs';

export const GUARD = 'guard:';
export const DELETE_RATIO = 0.4;
export const MIN_DELETED = 20; // a tiny file rewritten is not "deleted logic"
const BASELINE = /(^|\/)(\.?size-baseline\.json|[^/]*allowlist[^/]*|[^/]*baseline[^/]*\.json)$/i;
const MANIFEST = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/i;
const CHANGELOG = /(^|\/)changelog(\.[a-z]+)?$/i;
const MODULE = /\.(m?js|cjs|ts|tsx|jsx)$/i;
const TESTISH = /(^|\/)(tests?|__tests__|e2e|spec)\/|\.(test|spec)\.[^/]+$/i;
const GENERIC = new Set(['index', 'main', 'mod', 'types', 'type', 'constants', 'config', 'util', 'utils', 'helpers', 'helper', 'setup', 'server', 'client', 'app', 'cli', 'lib', 'api', 'routes', 'schema']);
const LOAD_ERROR = /SyntaxError|does not provide an export named|ERR_MODULE_NOT_FOUND|Cannot find module '\.|ERR_UNKNOWN_FILE_EXTENSION|ERR_PACKAGE_PATH_NOT_EXPORTED/;
const BARE_MISSING = /Cannot find (?:package|module) '[^./][^']*'/; // a dependency that is not installed here: not the imp's bug

export const gateV2On = (env = process.env) => env.IMPS_GATE_V2 !== '0' && env.IMPS_GATE_V2 !== 'false';
const named = (path, allow = []) => allow.some((p) => p && path.startsWith(p));

/**
 * files: [{ path, added, deleted, before }] (before: line count at base, null for a new file; after is not needed).
 * base: { paths: string[] } every tracked path at base. Pure.
 */
export function diffGuardReasons({ files = [], base = { paths: [] }, allow = [], move = false } = {}) {
    const out = [];
    const basePaths = base.paths || [];
    const baseNames = new Map();
    for (const p of basePaths) baseNames.set(basename(p, extname(p)).toLowerCase(), p);
    for (const f of files) {
        const { path, added = 0, deleted = 0, before = null } = f;
        if (!move && before != null && deleted >= MIN_DELETED && deleted / Math.max(1, before) > DELETE_RATIO && !TESTISH.test(path))
            out.push(`${GUARD} deletes ${deleted} of ${before} lines (${Math.round((100 * deleted) / before)}%) of ${path}; an imp adds, it does not rewrite working logic. Keep the original code, or write a split brief (move: true).`);
        if (BASELINE.test(path) && !named(path, allow)) out.push(`${GUARD} ${path} is a size baseline/allowlist; imps never edit these. Split the file instead of raising the limit.`);
        if (MANIFEST.test(path) && !named(path, allow)) out.push(`${GUARD} ${path} edited but the brief's allow: does not name it; add no dependency or script the brief did not ask for.`);
        if (before == null && CHANGELOG.test(path) && !basePaths.some((p) => CHANGELOG.test(p)))
            out.push(`${GUARD} new ${path}, but this repo has no CHANGELOG; do not create one.`);
        if (before == null && !move && MODULE.test(path) && !TESTISH.test(path)) {
            const stem = basename(path, extname(path)).toLowerCase();
            const twin = baseNames.get(stem);
            if (twin && !GENERIC.has(stem))
                out.push(`${GUARD} new module ${path} has the same name as existing ${twin}; extend the existing one instead of adding a second system.`);
        }
    }
    return out;
}

/** Touched modules worth importing: runtime JS only, never tests (they run themselves on import). */
export const smokeFiles = (paths = []) => paths.filter((p) => /\.(m?js|cjs)$/i.test(p) && !TESTISH.test(p) && !/(^|\/)(node_modules|dist|build|vendor)\//.test(p));

// Runs inside the container: one node process per module so a module that exits or hangs cannot hide the rest.
export const SMOKE_JS = `const { spawnSync } = require('node:child_process'); const { pathToFileURL } = require('node:url'); const { resolve } = require('node:path');
for (const f of JSON.parse(process.argv[1])) { const r = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(' + JSON.stringify(pathToFileURL(resolve(f)).href) + ')'], { windowsHide: true, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, IMPS_HOME: '/tmp/imps-smoke' } });
  if (r.status) console.log('SMOKE-FAIL ' + f + ': ' + String(r.stderr).split('\\n').filter((l) => /Error|does not provide|Cannot find/.test(l)).slice(0, 2).join(' | ').slice(0, 300)); }`;

/** Parses the container's stdout into reasons: only module-load failures count; a missing bare dependency does not. Pure. */
export function smokeReasons(stdout = '') {
    return String(stdout).split('\n').filter((l) => l.startsWith('SMOKE-FAIL '))
        .filter((l) => LOAD_ERROR.test(l) && !BARE_MISSING.test(l))
        .map((l) => `${GUARD} import smoke: ${l.slice('SMOKE-FAIL '.length)}`);
}

/** Import-smoke the touched modules in Docker. Fails open (no reasons) when Docker is not there to run it. */
export function importSmoke(wt, paths, { run = spawnSync, image = process.env.IMPS_SMOKE_IMAGE || 'node:22' } = {}) {
    const files = smokeFiles(paths);
    if (!files.length) return [];
    const r = run('docker', ['run', '--rm', '-v', `${wt}:/app`, '-w', '/app', image, 'node', '-e', SMOKE_JS, JSON.stringify(files)], { encoding: 'utf8', timeout: 180000, windowsHide: true });
    if (r.error || r.status !== 0) { console.log(`import smoke skipped: docker ${r.error ? r.error.message : `exit ${r.status}`}`); return []; }
    return smokeReasons(r.stdout);
}

/** What the gate reads from git for the guards: per-file add/delete counts, line counts at base, and the base path list. */
export function readDiffInputs(wt, base, head, run = (args) => spawnSync('git', args, { cwd: wt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })) {
    const out = (args) => { const r = run(args); return r.status === 0 ? r.stdout : ''; };
    const files = out(['diff', '--numstat', '--no-renames', '-z', `${base}..${head}`]).split('\0').filter(Boolean).map((rec) => {
        const [a, d, ...p] = rec.split('\t'); // -z: "added\tdeleted\tpath"
        return { path: p.join('\t'), added: Number(a) || 0, deleted: Number(d) || 0 };
    });
    const paths = out(['ls-tree', '-r', '--name-only', '-z', base]).split('\0').filter(Boolean);
    const had = new Set(paths);
    for (const f of files) f.before = had.has(f.path) ? countLines(out(['show', `${base}:${f.path}`])) : null;
    return { files, base: { paths } };
}

/**
 * The gate's extra checks after the base gate: size ratchet ("split first:") plus the v2 guards. Returns reasons.
 * meta: the brief's front matter (allow, move, fullTest, test). fullTest: () => exit code, supplied by the runner.
 */
export function gateV2Reasons({ wt, base, head, files = [], meta = {}, fullTest = null, env = process.env }) {
    const out = [];
    if (ratchetOn(env)) {
        const named = spawnSync('git', ['diff', '--name-only', '-z', '--no-renames', `${base}..${head}`], { cwd: wt, encoding: 'utf8', windowsHide: true }).stdout.split('\0').filter(Boolean); // -z: unquoted non-ASCII paths
        out.push(...ratchetReasons(changedSizes(wt, base, head, named.length ? named : files), ratchetLimits(env)));
    }
    if (!gateV2On(env)) return out;
    const inputs = readDiffInputs(wt, base, head);
    const allow = String(meta.allow || '').split(',').map((s) => s.trim()).filter(Boolean);
    out.push(...diffGuardReasons({ ...inputs, allow, move: /^true$/i.test(String(meta.move || '')) }));
    if (env.IMPS_GATE_SMOKE !== '0') out.push(...importSmoke(wt, inputs.files.filter((f) => f.added).map((f) => f.path)));
    const full = String(meta.fullTest || '').trim();
    if (full && full !== String(meta.test || '').trim() && fullTest) {
        const code = fullTest();
        if (code !== 0) out.push(`${GUARD} full test suite exit ${code ?? '?'} (${full})`);
    }
    return out;
}
