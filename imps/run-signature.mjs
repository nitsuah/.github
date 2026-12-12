// Why a finished imp run failed or burned its budget, from ledger fields only. Pure. Contract: WARLOCK.md.
export const KILLED = new Set(['killed-timeout', 'killed-max-turns', 'no-edit-timeout', 'length']);
export const SIG_FIX = {
    'no-tests': 'the brief test command selects no tests: fix its path filter',
    'hook-fail': 'the repo commit hook fails inside imp worktrees: fix the hook or its worktree setup',
    'denial-loop': 'the imp kept retrying denied commands: check bash-guard and the brief test command',
    'background-wait': 'the test run went to the background and the imp waited: speed up the test or cache its install',
    'model-churn': 'the router switched models mid-run: treat as infra and retry',
};

export function runSignature(row) {
    if (!row?.endedAt) return null;
    const m = row.metrics || {};

    // 1. no-tests
    const testTail = row.baseTest?.tail || row.gate?.testTail || '';
    if (/no tests ran|No test files found|collected 0 items/i.test(testTail)) {
        return { sig: 'no-tests', why: 'test selected no tests' };
    }

    // 2. hook-fail
    const hookFails = m.errorKinds?.['hook-fail'] || 0;
    if (hookFails >= 2) {
        return { sig: 'hook-fail', why: `${hookFails} hook failures` };
    }

    // 3. denial-loop
    if (KILLED.has(m.end) && (m.denials || 0) >= 6) {
        return { sig: 'denial-loop', why: `${m.denials} denied commands, then ${m.end}` };
    }

    // 4. background-wait
    if (m.end === 'killed-timeout' && (m.turnMs?.max || 0) >= 240_000) {
        return { sig: 'background-wait', why: `one turn waited ${Math.round(m.turnMs.max / 60000)} min` };
    }

    // 5. model-churn
    if ((m.modelSwitches || 0) >= 10 && row.gate?.pass !== true) {
        return { sig: 'model-churn', why: `${m.modelSwitches} model switches` };
    }

    return null;
}

export function signatureCounts(rows, { now = Date.now(), windowMs = 24 * 3600_000 } = {}) {
    const counts = {};
    const cutoff = now - windowMs;

    for (const row of rows || []) {
        if (!row?.endedAt) continue;
        const startedAt = Date.parse(row.startedAt);
        if (isNaN(startedAt) || startedAt < cutoff) continue;

        const res = runSignature(row);
        if (!res) continue;

        const { sig } = res;
        if (!counts[sig]) counts[sig] = { n: 0, repos: new Set() };
        counts[sig].n++;
        if (row.repo) counts[sig].repos.add(row.repo);
    }

    // Convert sets to sorted arrays
    const result = {};
    for (const [sig, data] of Object.entries(counts)) {
        result[sig] = { n: data.n, repos: Array.from(data.repos).sort() };
    }
    return result;
}
