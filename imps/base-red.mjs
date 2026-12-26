// Base preflight: a test that is already red on the unchanged base cannot gate the fix. Pure. STANDARD "Brief checklist".
import { brokenCommandSignature } from './brief.mjs';

const TEST_FILE = /[\w./@-]+\.(?:test|spec)\.[cm]?[jt]sx?|[\w./-]*test_\w+\.py|[\w./-]+_test\.py/g;
const INFRA = /ENOTEMPTY|Docker Desktop isn't running|Cannot connect to the Docker daemon|ETIMEDOUT|ECONNRESET|EAI_AGAIN/i;

export const MAIN_RED = 'main is red';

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
export function baseRedProblem(status, { test = '', expectRed = '', output = '', exists = () => false } = {}) {
    if (!status) return null;
    if (/^(?:1|true|yes)$/i.test(String(expectRed).trim())) return null;
    if (INFRA.test(String(output))) return null;
    const files = [...new Set(String(test).match(TEST_FILE) || [])];
    const missing = files.filter((f) => !exists(f));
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
    const scopes = String(allow || '').split(',').map((a) => a.trim()).filter(Boolean);
    return (String(test).match(TEST_FILE) || []).some((f) => !exists(f) && scopes.some((a) => f === a || (a.endsWith('/') && f.startsWith(a))));
}

/** Why the base run means no imp can pass this brief, or null. `meta` is the brief's front matter. */
export function preflightProblem(status, output, meta = {}, exists = () => false) {
    const why = brokenCommandSignature(status, output);
    if (why && !(/selects no tests/.test(why) && awaitsNewTest({ test: meta.test, allow: meta.allow, exists }))) return why;
    return baseRedProblem(status, { test: meta.test, expectRed: meta.expectRed, output, exists });
}
