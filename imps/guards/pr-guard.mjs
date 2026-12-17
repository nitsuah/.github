// Imp PRs against their issues: the open-a-PR guard, `Fixes #n` matching, duplicates and outcomes.
// Pure.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.

// Refuse to open a PR for an issue that closed while the imp was working,
// for a branch already merged, or when the issue already has an open imp PR (#56).
// A failed lookup is not proof the issue is open, so it fails closed.
export function prGuard({ issueState, branch, issue, prs = [], mergedPrs = [], slug = '' } = {}) {
    if (String(issueState).toUpperCase() !== 'OPEN') {
        return { ok: false, reason: `issue #${issue ?? '?'} is closed` };
    }
    const merged = prs.find((p) => p.headRefName === branch && p.mergedAt);
    if (merged) {
        return { ok: false, reason: `branch ${branch} already merged in #${merged.number}` };
    }
    // One PR per issue: a merged imp/<n>-* branch, or any merged PR whose body
    // closes the issue, means the work is already on main.
    const done = prs.find((p) => p.mergedAt && String(p.headRefName || '').startsWith(`imp/${issue}-`))
        || mergedPrs.find((p) => closesIssue(p.body, issue, slug));
    if (done) {
        return { ok: false, reason: `issue #${issue ?? '?'} already fixed by merged PR #${done.number}` };
    }
    const open = prs.find((p) => String(p.state).toUpperCase() === 'OPEN');
    if (open) {
        return { ok: false, reason: `issue #${issue ?? '?'} already has open imp PR #${open.number}` };
    }
    return { ok: true };
}

// Only the line the kit itself writes (imp.mjs PR body: `Fixes #n`, alone on its
// line). Prose in a model-written summary ("does not resolve #12") must not count.

const fixesRefs = (body) => [...String(body || '').replace(/\r/g, '').matchAll(/^Fixes (?:([\w.-]+\/[\w.-]+))?#(\d+)[ \t]*$/gm)].map((m) => ({ slug: m[1] || '', n: m[2] }));

// Does a PR body carry the kit's own `Fixes #n` line for this issue? Same repo
// only: bare `#n`, or `<slug>#n` when `slug` (owner/repo) is given.
export function closesIssue(body = '', issue, slug = '') {
    return fixesRefs(body).some((r) => r.n === String(Number(issue)) && (!r.slug || (slug && r.slug.toLowerCase() === slug.toLowerCase())));
}

// Open imp PRs whose issue a merged imp PR already closed: duplicates the
// sweep can close. Both lists are [{ repo, number, body, url }] (gh search prs).
// Returns [{ pr, mergedPr, key }].
export function duplicateImpPrs(open = [], merged = []) {
    const refs = (x) => fixesRefs(x.body)
        .filter((r) => !r.slug || (x.owner || String(x.repo).includes('/')
            ? r.slug.toLowerCase() === (String(x.repo).includes('/') ? String(x.repo) : `${x.owner}/${x.repo}`).toLowerCase()
            : r.slug.split('/')[1].toLowerCase() === String(x.repo).toLowerCase()))
        .map((r) => r.n);
    const fixed = new Map();
    for (const m of merged) for (const n of refs(m)) fixed.set(`${m.repo}#${n}`, m);
    const dups = [];
    for (const p of open) {
        for (const n of refs(p)) {
            const m = fixed.get(`${p.repo}#${n}`);
            if (m && m.url !== p.url) dups.push({ pr: p, mergedPr: m, key: `${p.repo}#${n}` });
        }
    }
    return dups;
}

// What happened to an imp PR, for the ledger's `outcome`. `open` while it is
// open; `merged`; `abandoned` when it was closed unmerged by anyone; the sweep
// writes `closed-duplicate` itself. Older rows may still say `closed`.
export function outcomeFromPr({ state, mergedAt } = {}) {
    const s = String(state || '').toUpperCase();
    if (s === 'MERGED' || mergedAt) return 'merged';
    if (s === 'CLOSED') return 'abandoned';
    return 'open';
}
