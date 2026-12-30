// dispatch.mjs's GitHub queue helpers: owner-wide search, imp:* labels, issue comments and the infra give-up.
import { spawnSync } from 'node:child_process';
import { isRateLimitError, hasMark, RATE_LIMIT_MARK, repoRef, repoSlug } from './lib.mjs';
import { isGithubUnavailable } from './gh-limit.mjs';
import { routerSwitchParkNote } from './router-switch-park.mjs';
import { queueOwners, excludedRepos, HOME_CONFIG, dry, log, gh, ghJson, searchCache } from './dispatch-ctx.mjs';
import { listLeases, leasesOn } from './lease.mjs';

// Repos under another holder's unexpired lease (lease.mjs), looked up once per dispatcher process and treated like excludeRepos.
let leased = null;
export const leasedSlugs = () => {
    if (leased) return leased;
    if (!leasesOn(HOME_CONFIG)) return (leased = new Set());
    let failure = '';
    const all = listLeases({ gh: (args) => { try { return { code: 0, out: gh(args) }; } catch (e) { failure = String(e.message); return { code: 1, out: failure }; } }, owners: queueOwners });
    // Rate limited is not "no leases": give up on this pass rather than work a repo somebody else holds.
    if (!all && isGithubUnavailable(failure)) throw new Error(`lease lookup failed, no repo is safe to touch: ${failure.slice(0, 200)}`);
    leased = new Set();
    if (!all) log({ event: 'lease-lookup-error', note: 'no repos treated as leased this cycle' });
    else {
        leased = new Set(all.filter((l) => !l.expired).map((l) => l.repo.toLowerCase()));
        if (leased.size) log({ event: 'leased-repos', repos: [...leased] });
    }
    return leased;
};

// Synchronous, like every caller: the async cachedJson would put a Promise into the hit list.
const searchHits = (argv, cache) => {
    if (!cache || process.env.IMPS_GH_CACHE === '0') return ghJson(argv);
    const stored = searchCache.get(argv);
    if (stored !== null) return JSON.parse(stored);
    const hits = ghJson(argv);
    searchCache.put(argv, JSON.stringify(hits));
    return hits;
};

/** `gh search issues|prs` across every queue owner, each hit tagged with its ref; excluded repos are never swept. */
export const searchOwners = (kind, args, { cache = false } = {}) => queueOwners.flatMap((owner) => (
    searchHits(['search', kind, '--owner', owner, ...args], cache) || [])
    .filter((hit) => !excludedRepos.has(`${owner}/${hit.repository.name}`.toLowerCase()) && !leasedSlugs().has(`${owner}/${hit.repository.name}`.toLowerCase()))
    .map((hit) => ({ ...hit, repo: repoRef(hit.repository.name, owner) })));

// ── labels ────────────────────────────────────────────────────────────────
const LABELS = {
    'imp:ready': ['0e8a16', 'Has an imp brief; the hourly dispatcher may take it'],
    'imp:working': ['fbca04', 'An imp is working on this now'],
    'imp:pr': ['6f42c1', 'An imp opened a PR for this'],
    'imp:needs-human': ['d93f0b', 'An imp could not finish this; a human or the hypervisor should look'],
    'imp:failed': ['b60205', 'The imp did not pass the gate; needs a new brief or a human'],
};
const ensured = new Set();
export function relabel(repo, number, add, remove = []) {
    if (dry) return;
    const slug = repoSlug(repo);
    for (const l of [add, ...remove]) {
        if (ensured.has(`${slug}:${l}`)) continue;
        spawnSync('gh', ['label', 'create', l, '-R', slug, '-c', LABELS[l][0], '-d', LABELS[l][1], '--force'], { encoding: 'utf8', windowsHide: true });
        ensured.add(`${slug}:${l}`);
    }
    gh(['issue', 'edit', String(number), '-R', slug, '--add-label', add, ...remove.flatMap((l) => ['--remove-label', l])]);
}
export const comment = (repo, number, body) => !dry && gh(['issue', 'comment', String(number), '-R', repoSlug(repo), '-b', body]);
// Outcome comments are advisory: a GitHub blip while posting one must not throw out of work() after the
// label already changed (fire#335 went imp:failed with no gate-fail event).
export const note = (repo, number, body) => {
    try {
        comment(repo, number, body);
        return true;
    } catch (e) {
        log({ event: 'comment-error', repo, number, error: String(e.message).slice(0, 200) });
        return false;
    }
};

// The retry cap was reached. A rate limit clears by itself, so the issue stays queued (the pick loop skips
// it while infraCooling) with one note per issue. Any other router error goes to imp:failed.
export function giveUpInfra(repo, number, errorText, recent, failedNote, { routerSwitch = null } = {}) {
    if (!isRateLimitError(errorText)) {
        if (routerSwitch?.length) {
            // Persist the deadline first; never leave an imp:failed issue with no recovery marker.
            if (!note(repo, number, routerSwitchParkNote({ models: routerSwitch }))) {
                relabel(repo, number, 'imp:ready', ['imp:working']);
                log({ event: 'router-park-note-failed', repo, number, action: 'returned to imp:ready' });
                return false;
            }
            relabel(repo, number, 'imp:failed', ['imp:working']);
            return true;
        }
        relabel(repo, number, 'imp:failed', ['imp:working']);
        note(repo, number, failedNote);
        return true;
    }
    relabel(repo, number, 'imp:ready', ['imp:working']);
    let noted = true; // an unreadable comment list must not risk a second note
    try {
        noted = !dry && hasMark(JSON.parse(gh(['issue', 'view', String(number), '-R', repoSlug(repo), '--json', 'comments'])).comments, RATE_LIMIT_MARK);
    } catch (e) {
        log({ event: 'comment-error', repo, number, error: String(e.message).slice(0, 200) });
    }
    if (!noted) note(repo, number, `${RATE_LIMIT_MARK}\nRate-limited by the router: ${recent} runs in 6 hours ended on it. The issue stays \`imp:ready\` and is skipped until those runs are older than 6 hours.`);
}
