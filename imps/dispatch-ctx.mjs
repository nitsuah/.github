// dispatch.mjs's process-wide state: parsed args, ~/.imps config and paths, the machine and kit provenance,
// the event log and the gh wrapper. Moved out of dispatch.mjs unchanged (only `export` added), so the
// dispatcher's sections can move into modules that import this instead of closing over script globals.
// Evaluated once, on import, exactly as before: only dispatch.mjs (and modules split from it) import it.
// Tests must read it as source, not import it: parseArgs reads process.argv and may exit(2).
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULTS } from './defaults.mjs';
import { configNumber, normalizeRepoExclusions, parseBriefAuthors, resolveQueueOwners, runGhWithReadRetry } from './lib.mjs';
import { ghCache, isReadOnlyCall } from './gh-cache.mjs';
import { hasExplicitOwnerArg } from './queue-discovery.mjs';
import { kitSha, machineName } from './runner.mjs';
import { pacedGh } from './search-pace.mjs';
import { noteGithubLimit } from './gh-limit.mjs';
import { roleGate } from './roles.mjs';
import { elect } from './leader.mjs';
import { cyclePicks } from './capacity.mjs';
import { githubClock } from './claim-race.mjs';

export function loadHomeConfig() {
    try {
        const p = join(HOME, 'config.json');
        return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {};
    } catch { return {}; }
}

export const HERE = dirname(fileURLToPath(import.meta.url));
export const HOME = process.env.IMPS_HOME || join(homedir(), '.imps');
export const HOME_CONFIG = loadHomeConfig();
if (!roleGate('dispatch', { name: 'dispatch', config: HOME_CONFIG })) process.exit(0); // machine roles (roles.mjs): default all
export const { values: o } = parseArgs({
    options: {
        max: { type: 'string', default: String(cyclePicks(HOME_CONFIG)) },
        wip: { type: 'string', default: String(DEFAULTS.wip) },
        'per-repo': { type: 'string', default: String(DEFAULTS.perRepo) },
        concurrency: { type: 'string' },
        'daily-cap': { type: 'string', default: String(configNumber(HOME_CONFIG, 'dailyCap', DEFAULTS.dailyCap)) },
        owner: { type: 'string', default: DEFAULTS.owner },
        'dry-run': { type: 'boolean', default: false },
        only: { type: 'string', default: '' }, // controlled runs: --only vhs#102,skyview#213
        rsi: { type: 'boolean', default: false },
        sweep: { type: 'string', default: '' }, // 'full' or 'tail': only the PR sweeps (dispatch-sweeper.mjs)
    },
});
export const ownerWasExplicit = hasExplicitOwnerArg(process.argv.slice(2));
export const queueOwners = resolveQueueOwners(HOME_CONFIG, ownerWasExplicit ? o.owner : null, DEFAULTS.owner);
export const excludedRepos = new Set(normalizeRepoExclusions(HOME_CONFIG.excludeRepos));
export let briefAuthors;
try {
    briefAuthors = parseBriefAuthors(process.env.IMPS_BRIEF_AUTHORS);
} catch (e) {
    console.error(e.message);
    process.exit(2);
}
export const perRepo = Number(o['per-repo']);
if (!Number.isInteger(perRepo) || perRepo < 1) {
    console.error('--per-repo must be a positive integer');
    process.exit(2);
}
export const dry = o['dry-run'];
mkdirSync(join(HOME, 'briefs'), { recursive: true });
export const LOG = join(HOME, 'dispatch.jsonl');
// Every event carries which machine and which kit commit produced it (#61).
export const MACHINE = machineName();
export const PROVENANCE = { machine: MACHINE, kitSha: kitSha() };
export const lastIssueEvent = new Map();

// Shared 10 minute cache for the few searches whose staleness is harmless (searchOwners with { cache: true }). Any
// mutating gh call clears it. Kill switch: IMPS_GH_CACHE=0.
export const searchCache = ghCache({ dir: join(HOME, 'gh-cache') });

export const log = (ev) => {
    if (ev?.repo && ev?.number && ev?.event) lastIssueEvent.set(`${ev.repo}#${ev.number}`, ev.event);
    const line = { at: new Date().toISOString(), ...PROVENANCE, ...ev };
    console.log(JSON.stringify(line));
    if (!dry) appendFileSync(LOG, JSON.stringify(line) + '\n');
};
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const runGh = pacedGh((command) => spawnSync('gh', command, { encoding: 'utf8', windowsHide: true }), { pause: sleepSync, jitter: Math.random });
export const gh = (args) => {
    if (!isReadOnlyCall(args)) searchCache.clear();
    const r = runGhWithReadRetry(args, runGh, () => sleepSync(3000));
    if (r.status) noteGithubLimit(HOME, r.stderr);
    if (r.status) throw new Error(`gh ${args.slice(0, 3).join(' ')}: ${(r.stderr || '').trim()}`);
    return r.stdout.trim();
};
// Here, before dispatch-lock.mjs and the loops ask their roles: one machine at a time files, reviews and merges (leader.mjs).
if (!dry) {
    const lead = elect({ config: HOME_CONFIG });
    if (lead.event) log({ event: lead.event, holder: lead.holder, why: lead.why });
}
export const ghJson = (args) => JSON.parse(gh(args) || 'null');
// The time claims are written and judged by (claim-race.mjs).
export const githubNow = githubClock(gh);
