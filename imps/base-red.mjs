// Base preflight: a test that is already red on the unchanged base cannot gate the fix. Pure. STANDARD "Brief checklist".
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brokenCommandSignature } from './brief.mjs';
import { tailOutput } from './diagnostics.mjs';

const TEST_FILE = /[\w./@-]+\.(?:test|spec)\.[cm]?[jt]sx?|[\w./-]*test_\w+\.py|[\w./-]+_test\.py/g;
const INFRA = /ENOTEMPTY|Docker Desktop isn't running|Cannot connect to the Docker daemon|ETIMEDOUT|ECONNRESET|EAI_AGAIN/i;

export const MAIN_RED = 'main is red';

// The install failed before any test: the default branch's manifest or lockfile, not the brief. darkmoon#660-662: a TypeScript
// major bump broke `npm ci`, and six runs on 2026-12-25 told the brief's author to fix the command.
const INSTALL_RED = /^npm (?:ERR!|error) code ERESOLVE\b|`npm ci` can only install packages when your package\.json|ERR_PNPM_OUTDATED_LOCKFILE/m;
// What a test file looks like by name or folder, for files with no `.test.` in them (motor-pool#348: tests/exec-inprocess-production.js).
const TESTISH = /(?:^|\/)(?:tests?|__tests__|e2e)\/|\.(?:test|spec)\.|(?:^|\/)test_[\w-]+\.py$|_test\.py$/;

/**
 * Test files the brief will create that the command already names: listed in `allow:`, absent at the base, and written in the
 * command in full, from a subfolder (`-w /app/dashboard`), or as a name filter (`vitest run content-gen-nonroot`).
 */
export function awaitedFiles({ test = '', allow = '', exists = () => false } = {}) {
    const words = String(test).split(/[\s"'=]+/).map((w) => w.replace(/^\.\//, '')).filter((w) => w.length > 3);
    return String(allow || '').split(',').map((a) => a.trim()).filter((f) => {
        if (!TESTISH.test(f) || f.endsWith('/') || exists(f)) return false;
        const stem = f.replace(/(?:\.(?:test|spec))?\.(?:[cm]?[jt]sx?|py)$/, '');
        return words.some((w) => [f, stem].some((s) => s === w || s.endsWith(`/${w}`)));
    });
}

/**
 * Names of the failing test files, the only thing read from the output that may be posted: repo-relative paths that exist in the
 * repo or are listed in `allow:`. The output itself can echo arguments, so it stays in the local ledger.
 */
export function failingFiles(output = '', allow = '', exists = () => false) {
    const listed = String(allow || '').split(',').map((a) => a.trim());
    const found = String(output).split(/\r?\n/).filter((l) => /\bFAIL(?:ED)?\b|^\s*not ok\b|^\s*location:|^\s*[✗×✖]\s/.test(l))
        .flatMap((l) => l.match(TEST_FILE) || []).map((p) => p.replace(/^(?:\/app\/|\.\/)/, ''))
        .filter((p) => !p.startsWith('/') && !p.split('/').includes('..') && !p.includes('node_modules/') && (listed.includes(p) || exists(p)));
    return [...new Set(found)].slice(0, 5);
}

/** The base run's output for the local ledger: npm's notices and warnings would otherwise fill the whole tail. */
export const baseTail = (output = '') => tailOutput(String(output).split(/\r?\n/).filter((l) => !/^npm (?:notice|warn)\b/i.test(l)).join('\n'), 900);

/** Names of failing tests in TAP or vitest/jest output, without the ones about `missing` files (a new test file is expected to be absent). */
export function failingTests(output = '', missing = []) {
    const gone = missing.map((f) => f.split('/').pop());
    const names = [], results = []; // TAP prints a suite after its children, so a suite fails for the reason its children do
    for (const [, pad, not, tap, file] of String(output).matchAll(/^([ \t]*)(?:(not )?ok \d+ - (.+)|FAIL\s+(\S+))/gm)) {
        const name = (tap || file).trim(), children = [];
        while (results.length && results.at(-1).depth > pad.length) children.push(results.pop());
        const failed = Boolean(not || file) && !/# (?:TODO|SKIP)\b/i.test(name);
        results.push({ depth: pad.length, failed });
        if (failed && !children.some((c) => c.failed) && !gone.some((g) => name.includes(g))) names.push(name);
    }
    return [...new Set(names)];
}

/** A reason string when the base test is red and nothing in the brief can make it green, else null. */
export function baseRedProblem(status, { test = '', allow = '', expectRed = '', output = '', exists = () => false } = {}) {
    if (!status) return null;
    if (/^(?:1|true|yes)$/i.test(String(expectRed).trim())) return null;
    if (INFRA.test(String(output))) return null;
    const files = [...new Set(String(test).match(TEST_FILE) || [])];
    const missing = [...files.filter((f) => !exists(f)), ...awaitedFiles({ test, allow, exists })];
    if (missing.length) {
        // The brief adds a test file, so red is expected, but only because that file is absent. Tests that already exist and
        // fail are main's problem: ~125 runs started like this from 2026-12-13 to 12-23 and none could pass.
        const failing = failingTests(output, missing);
        return failing.length ? `${MAIN_RED}: ${failing.length} existing test(s) fail on the unchanged base, so no change can pass. Fix main first` : null;
    }
    return `the test command already fails on the unchanged base (exit ${status}) and the brief creates no new test file, so the imp cannot get it green. Narrow \`test:\` to one test file that passes on the base, or add \`expectRed: true\` when the brief's own repro is meant to fail first`;
}

/**
 * "No tests ran" is expected when the file the command names is the one the brief creates: absent at the base, listed in
 * `allow:`. kryptos#511 (2026-12-26) was called broken twice for this and could never start.
 */
export function awaitsNewTest({ test = '', allow = '', exists = () => false } = {}) {
    if (awaitedFiles({ test, allow, exists }).length) return true;
    const scopes = String(allow || '').split(',').map((a) => a.trim()).filter(Boolean);
    return (String(test).match(TEST_FILE) || []).some((f) => !exists(f) && scopes.some((a) => f === a || (a.endsWith('/') && f.startsWith(a))));
}

/** What decides the base result, apart from the commit: prose and line limits do not. `wt` is put back to `{wt}`, or no two runs match. */
export function baseKey(meta = {}, wt = '') {
    const path = String(wt).replaceAll('\\', '/');
    const parts = [meta.test, meta.expectRed, meta.allow].map((v) => (path ? String(v || '').replaceAll(path, '{wt}') : String(v || '')));
    return createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 12);
}

export const CHECKS_FILE = 'base-checks.jsonl';
/** The groomer's base checks (groom/groom-base.mjs), oldest first; a torn line is skipped. */
export function readChecks(home) {
    let text = '';
    try { text = readFileSync(join(home, CHECKS_FILE), 'utf8'); } catch { return []; }
    return text.split('\n').flatMap((l) => { try { const c = JSON.parse(l); return c?.baseTest ? [c] : []; } catch { return []; } });
}

/**
 * The earlier broken base run that `row` would only repeat: same issue, commit, kit and baseKey. Every brief-broken item of
 * 2026-12-13..26 ran at least twice with the same result. A groomer check (`check: true`) stands in for a green or red run too.
 * Returns { baseTest, metrics } to record instead of running (metrics null: go on to the model), or null.
 * A new commit on the default branch, a changed command or `allow:`, or a kit update releases it. IMPS_BASE_HOLD=0 turns it off.
 */
export function heldBase(rows = [], row = {}, meta = {}, env = process.env) {
    if (env.IMPS_BASE_HOLD === '0' || env.IMPS_BASE_PREFLIGHT === '0') return null;
    const key = baseKey(meta, row.worktree);
    const prior = rows.findLast((r) => r.id !== row.id && r.repo === row.repo && r.issue === row.issue && r.baseSha === row.baseSha
        && r.kitSha === row.kitSha && r.baseTest?.key === key && !r.baseTest.timedOut && (r.check || (r.baseTest.broken && r.metrics?.end === 'brief-broken')));
    return prior ? { baseTest: { ...prior.baseTest, ms: 0, heldFrom: prior.baseTest.heldFrom || prior.id || 'groom-check' }, metrics: prior.metrics ? { ...prior.metrics, durationMs: 0 } : null } : null;
}

/** Why the base run means no imp can pass this brief, or null. `meta` is the brief's front matter. */
export function preflightProblem(status, output, meta = {}, exists = () => false) {
    if (status && INSTALL_RED.test(String(output))) return `${MAIN_RED}: the dependency install fails on the unchanged base, so no change can pass. Fix main first`;
    const why = brokenCommandSignature(status, output);
    if (why && !(/selects no tests/.test(why) && awaitsNewTest({ test: meta.test, allow: meta.allow, exists }))) return why;
    return baseRedProblem(status, { test: meta.test, allow: meta.allow, expectRed: meta.expectRed, output, exists });
}
