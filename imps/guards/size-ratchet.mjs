// Size ratchet: no change may push a source file past the size threshold, or grow a file already past it by more
// than a few lines. Big files are where later imps get lost (a 2,600-line lib.mjs read top to bottom until the
// no-edit watchdog stopped the run, Dec 2), so growth past the line is a "split first" signal, not a gate pass.
// Used two ways:
//   - gate (imp.mjs): ratchetReasons() on each changed file's line counts at base vs head. Kill switch: IMPS_SIZE_RATCHET=0.
//   - CI (size-guard.test.mjs, or `node imps/size-ratchet.mjs [root]`): every tracked source file against
//     imps/guards/size-baseline.json. Files over the threshold are allowed only at or below their baseline size.
// Tuning: IMPS_SIZE_THRESHOLD (default 650), IMPS_SIZE_GROWTH (default 20 lines for an already-over file).
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SIZE_DEFAULTS = { threshold: 650, growth: 20 };
export const SPLIT_MARK = 'split first:';
// Source code only: tests, docs, data, styles-as-data, lockfiles, generated and vendored files don't count.
const SOURCE = /\.(m?[jt]sx?|cts|cjs|py|go|rs|rb|java|kt|cs|php|sh|ps1|vue|svelte|c|cc|cpp|h|hpp)$/i;
const EXEMPT = /(^|\/)(tests?|__tests__|__pycache__|node_modules|dist|build|vendor|fixtures?)\/|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|\.min\.|\.d\.ts$|(^|\/)skills\/[^/]+\/scripts\/office\//i;

export const isSizedSource = (path = '') => SOURCE.test(path) && !EXEMPT.test(String(path).replaceAll('\\', '/'));
export const ratchetOn = (env = process.env) => env.IMPS_SIZE_RATCHET !== '0' && env.IMPS_SIZE_RATCHET !== 'false';
export function ratchetLimits(env = process.env) {
    const n = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
    return { threshold: n(env.IMPS_SIZE_THRESHOLD, SIZE_DEFAULTS.threshold), growth: n(env.IMPS_SIZE_GROWTH, SIZE_DEFAULTS.growth) };
}
export const countLines = (text) => (text == null ? null : String(text) === '' ? 0 : String(text).split('\n').length - (String(text).endsWith('\n') ? 1 : 0));

/** sizes: [{ path, before, after }] (before null for a new file). Returns the "split first" reasons. Pure. */
export function ratchetReasons(sizes = [], { threshold = SIZE_DEFAULTS.threshold, growth = SIZE_DEFAULTS.growth } = {}) {
    const out = [];
    for (const { path, before, after } of sizes) {
        if (!isSizedSource(path) || after == null || after <= threshold) continue;
        const was = before ?? 0;
        if (was <= threshold) out.push(`${SPLIT_MARK} ${path} would grow ${was} -> ${after} lines, past the ${threshold}-line limit. Split it by responsibility before adding to it.`);
        else if (after - was > growth) out.push(`${SPLIT_MARK} ${path} is already ${was} lines and grew by ${after - was} (max ${growth} for a file over ${threshold}). Split it by responsibility first.`);
    }
    return out;
}

/** Line counts of changed files at base and head, read from git (nothing in the worktree is touched). */
export function changedSizes(wt, base, head, files = [], run = (args) => spawnSync('git', args, { cwd: wt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })) {
    const at = (ref, p) => { const r = run(['show', `${ref}:${p}`]); return r.status === 0 ? countLines(r.stdout) : null; };
    return files.filter(isSizedSource).map((path) => ({ path, before: at(base, path), after: at(head, path) }));
}

/** CI check: every tracked source file against the baseline. Returns the problems. Pure given its inputs. */
export function guardProblems(sizes = {}, baseline = {}, { threshold = SIZE_DEFAULTS.threshold } = {}) {
    const out = [];
    for (const [path, lines] of Object.entries(sizes)) {
        if (!isSizedSource(path) || lines <= threshold) continue;
        const cap = baseline[path];
        if (cap == null) out.push(`${path}: ${lines} lines is over the ${threshold}-line limit and not in the size baseline (imps/guards/size-baseline.json, or .size-baseline.json in other repos). Split it.`);
        else if (lines > cap) out.push(`${path}: ${lines} lines, up from its baseline of ${cap}. Files over ${threshold} lines may only shrink. Split it, or move code out.`);
    }
    return out;
}

/** Baseline entries that can come down (the file shrank or went under the threshold): keeps the ratchet tight. */
export function staleBaseline(sizes = {}, baseline = {}, { threshold = SIZE_DEFAULTS.threshold } = {}) {
    return Object.entries(baseline).filter(([p, cap]) => !(p in sizes) || sizes[p] <= threshold || sizes[p] < cap).map(([p]) => p);
}

/** Tracked-file list. A worktree mounted into a container has a .git pointer to a host path git cannot follow ("not a git
 *  repository"); only in that case walk the directory instead, so the scan still runs. Any other failure stays fatal. */
function listFiles(root) {
    const ls = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (!ls.error && ls.status === 0) return String(ls.stdout || '').split('\0');
    const why = ls.error?.message || String(ls.stderr || '').trim() || `exit ${ls.status}`;
    let isDir = false;
    try { isDir = statSync(root).isDirectory(); } catch { /* missing root */ }
    if (!isDir || !/not a git repository|does not point to a valid repository/i.test(why)) throw new Error(`git ls-files failed in ${root}: ${why}`);
    const out = [];
    const walk = (rel) => {
        for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
            if (e.name === '.git' || e.name === 'node_modules') continue;
            const p = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) walk(p); else out.push(p);
        }
    };
    walk('');
    return out;
}

export function repoSizes(root) {
    // Fail closed: a scan that could not list files must not pass as "nothing over the limit".
    const sizes = {};
    for (const p of listFiles(root).filter(isSizedSource)) {
        try { sizes[p] = countLines(readFileSync(join(root, p), 'utf8')); } catch { /* deleted in the worktree */ }
    }
    return sizes;
}

// Exported so the root shim `imps/size-ratchet.mjs` can run it: the argv[1] guard below sees the shim, not this file.
export function main() {
    // node size-ratchet.mjs [root] [baseline.json]: the kit's own baseline, else <root>/.size-baseline.json, else none.
    const root = process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const read = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')).files || {}; } catch { return null; } };
    const baseline = (process.argv[3] && read(process.argv[3])) || read(join(root, 'imps', 'guards', 'size-baseline.json')) || read(join(root, '.size-baseline.json')) || {};
    const problems = guardProblems(repoSizes(root), baseline, ratchetLimits());
    for (const p of problems) console.error(p);
    process.exit(problems.length ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
