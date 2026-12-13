// Why a finished imp run failed or burned its budget, from ledger fields only. Pure. Contract: WARLOCK.md.
export const KILLED = new Set(['killed-timeout', 'killed-max-turns', 'no-edit-timeout', 'length']);
export const SIG_FIX = {
    'no-tests': 'the brief test command selects no tests: fix its path filter',
    'hook-fail': 'the repo commit hook fails inside imp worktrees: fix the hook or its worktree setup',
    'denial-loop': 'the imp kept retrying denied commands: check bash-guard and the brief test command',
    'background-wait': 'the test run went to the background and the imp waited: speed up the test or cache its install',
    'model-churn': 'the router switched models mid-run: treat as infra and retry',
};

const NO_TESTS = /no tests ran|No test files found|collected 0 items/i;

/** @returns {{sig: string, why: string} | null} the first matching signature for a finished run row. */
export function runSignature(row) {
    if (!row?.endedAt) return null;
    const m = row.metrics || {};
    if (NO_TESTS.test(row.baseTest?.tail || '') || NO_TESTS.test(row.gate?.testTail || '')) return { sig: 'no-tests', why: 'test selected no tests' };
    const hooks = m.errorKinds?.['hook-fail'] || 0;
    if (hooks >= 2) return { sig: 'hook-fail', why: `${hooks} hook failures` };
    if (KILLED.has(m.end) && (m.denials || 0) >= 6) return { sig: 'denial-loop', why: `${m.denials} denied commands, then ${m.end}` };
    if (m.end === 'killed-timeout' && (m.turnMs?.max || 0) >= 240_000) return { sig: 'background-wait', why: `one turn waited ${Math.round(m.turnMs.max / 60000)} min` };
    if ((m.modelSwitches || 0) >= 10 && row.gate?.pass !== true) return { sig: 'model-churn', why: `${m.modelSwitches} model switches` };
    return null;
}

/** Signature counts for finished runs started inside the window: `{ [sig]: { n, repos } }`. */
export function signatureCounts(rows = [], { now = Date.now(), windowMs = 24 * 3600_000 } = {}) {
    const acc = {};
    for (const r of rows) {
        if (!r?.endedAt || !(now - Date.parse(r.startedAt) <= windowMs)) continue;
        const s = runSignature(r)?.sig;
        if (!s) continue;
        (acc[s] ||= { n: 0, repos: new Set() }).n++;
        acc[s].repos.add(r.repo);
    }
    return Object.fromEntries(Object.entries(acc).map(([s, v]) => [s, { n: v.n, repos: [...v.repos].sort() }]));
}

// Signatures that come from the repo or its toolchain, not from one brief.
export const REPO_SIGS = new Set(['hook-fail', 'background-wait', 'denial-loop']);

/** The signature shared by this repo's last `min` finished runs inside the window, when it is a repo-level one; else null. */
export function repoSigCooling(rows = [], repo, { now = Date.now(), windowMs = 6 * 3600_000, min = 3 } = {}) {
    const last = rows
        .filter((r) => r.repo === repo && r.endedAt && now - Date.parse(r.startedAt) <= windowMs)
        .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
        .slice(0, min);
    if (last.length < min || last.some((r) => r.gate?.pass === true || r.pr)) return null;
    const sigs = last.map((r) => runSignature(r)?.sig);
    const sig = sigs[0];
    if (!sig || !REPO_SIGS.has(sig) || sigs.some((s) => s !== sig)) return null;
    return { sig, n: min, fix: SIG_FIX[sig] };
}

/** Pass/fail over `signatureCounts` output: fails when any signature has hit `threshold` runs, with the fix in the detail. */
export function sigHealth(counts = {}, { threshold = 3 } = {}) {
    const hot = Object.entries(counts).filter(([, v]) => v.n >= threshold).sort((a, b) => b[1].n - a[1].n);
    if (!hot.length) return { ok: true, detail: 'no repeated failure signature in 24h' };
    return { ok: false, detail: hot.map(([sig, v]) => `${sig} ×${v.n} (${v.repos.slice(0, 3).join(', ')}): ${SIG_FIX[sig]}`).join('; ') };
}
