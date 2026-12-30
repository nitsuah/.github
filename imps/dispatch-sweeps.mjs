// dispatch.mjs's issue-label sweeps: re-queue router-switch parks and clear imp:* labels off closed issues.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { staleImpLabels, repoSlug } from './lib.mjs';
import { routerSwitchRequeueAt, ROUTER_SWITCH_REQUEUED_MARK } from './router-switch-park.mjs';
import { requeueCap } from './circuit.mjs';
import { labelCleanupDue } from './search-pace.mjs';
import { HOME, HOME_CONFIG, dry, log, gh, ghJson } from './dispatch-ctx.mjs';
import { node } from './dispatch-proc.mjs';
import { noteBlocked, runDegradedCycle, hitRepo } from './dispatch-quiet.mjs';
import { circuit } from './dispatch-router.mjs';
import { searchOwners, relabel, note } from './dispatch-github.mjs';
import { roleOn } from './roles.mjs';

// Bound to the dispatcher's state for dispatch.mjs (dispatch-quiet.mjs holds the logic).
export const blockedDep = (issue, blockers) => noteBlocked(issue, blockers, { file: join(HOME, 'blocked-dep.json'), emit: log, dry });
export const degradedCycle = () => runDegradedCycle({ node, dry, emit: log });

// Router-switch failures are infrastructure, not brief failures. Park them briefly, then
// automatically return them to the queue even if no human rewrites the brief.
export async function requeueRouterSwitchParks() {
    // One machine releases parks: several on the same tick would each release `cap` of them, and a slow one would take a
    // newer claim's imp:working off.
    if (!roleOn('warlocks', HOME_CONFIG)) return [];
    const candidates = new Map();
    for (const label of ['imp:failed', 'imp:working']) {
        try {
            for (const issue of searchOwners('issues', ['--state', 'open', '--label', label, '--limit', '100', '--json', 'repository,number,labels,updatedAt'])) {
                const repo = hitRepo(issue);
                if (!repo) { log({ event: 'router-requeue-skip', number: issue.number, reason: 'search hit has no repo' }); continue; }
                candidates.set(`${repo}#${issue.number}`, { ...issue, repo });
            }
        } catch (e) {
            log({ event: 'router-requeue-scan-error', label, error: e.message });
        }
    }
    const requeued = [];
    // Pace releases (.github#499): six parks released at once into a degraded route made the 10:30 cliff.
    // None while the circuit is open; at most requeueCap per cycle otherwise.
    const cap = circuit.open ? 0 : requeueCap(process.env, HOME_CONFIG);
    // Every machine ran one `issue view` per parked or failed issue per tick. A park note's date only changes when the
    // issue does, so it is remembered by updatedAt (an issue with no park note is not read again until it changes).
    const seenFile = join(HOME, 'park-seen.json');
    let parkSeen = {};
    try { parkSeen = JSON.parse(readFileSync(seenFile, 'utf8')) || {}; } catch { /* first run */ }
    const parkNow = {};
    for (const [key, v] of Object.entries(parkSeen)) if (candidates.get(key)?.updatedAt === v.updatedAt) parkNow[key] = v;
    for (const [key, issue] of candidates) {
        if (parkNow[key]?.dueAt === null) continue;
        if (requeued.length >= cap) {
            log({ event: 'router-requeue-capped', cap, circuitOpen: Boolean(circuit.open) });
            break;
        }
        const slug = repoSlug(issue.repo);
        try {
            const comments = ghJson(['issue', 'view', String(issue.number), '-R', slug, '--json', 'comments']).comments || [];
            const dueAt = routerSwitchRequeueAt(comments);
            if (issue.updatedAt) parkNow[key] = { updatedAt: issue.updatedAt, dueAt };
            if (!dueAt) continue;
            const labels = new Set((issue.labels || []).map((x) => typeof x === 'string' ? x : x.name));
            if (dueAt > Date.now()) {
                // A park note was saved but the state-label edit failed; repair it on a later sweep.
                if (labels.has('imp:working') && !labels.has('imp:failed')) {
                    relabel(issue.repo, issue.number, 'imp:failed', ['imp:working']);
                    log({ event: 'router-park-state-repaired', repo: issue.repo, number: issue.number });
                }
                continue;
            }
            if (dry) {
                log({ event: 'router-requeue-dry', repo: issue.repo, number: issue.number, dueAt: new Date(dueAt).toISOString() });
                continue;
            }
            // Catch failures per issue so one GitHub edit cannot stop the rest of the sweep.
            relabel(issue.repo, issue.number, 'imp:ready', ['imp:failed', 'imp:working']);
            const requeueComment = ROUTER_SWITCH_REQUEUED_MARK + '\nRouter cooldown elapsed; returning this unchanged brief to imp:ready. The previous model-switch failure did not count against the brief.';
            if (!note(issue.repo, issue.number, requeueComment)) {
                // Keep the old deadline retryable; do not let a future brief failure reuse it.
                relabel(issue.repo, issue.number, 'imp:failed', ['imp:ready']);
                log({ event: 'router-requeue-marker-failed', repo: issue.repo, number: issue.number });
                continue;
            }
            log({ event: 'router-requeued', repo: issue.repo, number: issue.number, dueAt: new Date(dueAt).toISOString() });
            requeued.push(String(issue.repo) + '#' + String(issue.number));
        } catch (e) {
            log({ event: 'router-requeue-issue-error', repo: issue.repo, number: issue.number, error: String(e.message).slice(0, 250) });
            continue;
        }
    }
    if (!dry) {
        try { writeFileSync(seenFile, JSON.stringify(parkNow)); } catch { /* read again next tick */ }
    }
    return requeued;
}

// ── closed issues keep imp:* state labels forever ─────────────────────────
// A closed issue still carrying imp:working or imp:failed reads as live queue
// state to every machine's search, and a human triaging the list sees work
// that is not real. imp:pr stays: it is the "an imp shipped this" marker (#58).
// The merge train (merge-sweep.mjs) rides the same hourly stamp. Detached, so a slow merge cannot overrun the cycle lock;
// it checks the merge role itself and logs to ~/.imps/merge-sweep.jsonl. Kill switch: IMPS_MERGE_SWEEP=0.
function startMergeSweep() {
    if (process.env.IMPS_MERGE_SWEEP === '0') return;
    try { spawn(process.execPath, [fileURLToPath(new URL('./merge-sweep.mjs', import.meta.url)), ...(dry ? ['--dry-run'] : [])], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref(); }
    catch (e) { log({ event: 'merge-sweep-spawn-error', error: String(e.message).slice(0, 200) }); }
}

export async function clearStaleLabels() {
    const cleared = [];
    // Hourly, not every 5-minute tick: these 8 searches were the biggest part of the burst GitHub blocks (search-pace.mjs).
    const stamp = join(HOME, 'label-cleanup-at');
    let lastAt = '';
    try { lastAt = readFileSync(stamp, 'utf8').trim(); } catch { /* never ran */ }
    if (!dry && !labelCleanupDue(lastAt)) return cleared;
    if (!dry) writeFileSync(stamp, new Date().toISOString());
    startMergeSweep();
    const seen = new Map();
    for (const label of ['imp:ready', 'imp:working', 'imp:failed', 'imp:needs-human']) {
        let hits = [];
        try {
            hits = searchOwners('issues', ['--state', 'closed', '--label', label, '--limit', '100', '--json', 'repository,number,labels']);
        } catch (e) {
            log({ event: 'label-cleanup-error', error: e.message });
            continue;
        }
        for (const i of hits) seen.set(`${i.repo}#${i.number}`, i);
    }
    for (const issue of seen.values()) {
        const repo = issue.repo;
        const stale = staleImpLabels(issue.labels);
        if (!stale.length) continue;
        // Log only what happened: a dry run names what it would remove, and a failed edit is not logged as a removal (friction #8).
        if (dry) { log({ event: 'label-cleanup', dry: true, repo, number: issue.number, removed: stale }); continue; }
        try {
            gh(['issue', 'edit', String(issue.number), '-R', repoSlug(repo), ...stale.flatMap((l) => ['--remove-label', l])]);
            log({ event: 'label-cleanup', dry: false, repo, number: issue.number, removed: stale });
            cleared.push(`${repo}#${issue.number}`);
        } catch (e) {
            log({ event: 'label-cleanup-error', repo, number: issue.number, out: String(e.message).slice(-300) });
        }
    }
    return cleared;
}
