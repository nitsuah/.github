// Base preflight: a test that is already red on the unchanged base cannot gate the fix. Pure. STANDARD "Brief checklist".
const TEST_FILE = /[\w./@-]+\.(?:test|spec)\.[cm]?[jt]sx?|[\w./-]*test_\w+\.py|[\w./-]+_test\.py/g;
const INFRA = /ENOTEMPTY|Docker Desktop isn't running|Cannot connect to the Docker daemon|ETIMEDOUT|ECONNRESET|EAI_AGAIN/i;

/** A reason string when the base test is red and nothing in the brief can make it green, else null. */
export function baseRedProblem(status, { test = '', expectRed = '', output = '', exists = () => false } = {}) {
    if (!status) return null;
    if (/^(?:1|true|yes)$/i.test(String(expectRed).trim())) return null;
    if (INFRA.test(String(output))) return null;
    const files = [...new Set(String(test).match(TEST_FILE) || [])];
    if (files.some((f) => !exists(f))) return null;
    return `the test command already fails on the unchanged base (exit ${status}) and the brief creates no new test file, so the imp cannot get it green. Narrow \`test:\` to one test file that passes on the base, or add \`expectRed: true\` when the brief's own repro is meant to fail first`;
}
