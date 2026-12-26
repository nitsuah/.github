// Machine roles: which loops this machine runs. `roles` in ~/.imps/config.json (or IMPS_ROLES=a,b), default all, so a
// machine with no `roles` behaves exactly as before. Layout and role map: README "Machine roles".
//   dispatch  the dispatcher (the warlock cycle: picks and runs imps, PR fix sweeps)
//   warlocks  files and grooms: felguard, both groomers, the splitter, the feeder, RSI, lockfile and guard-pin PRs
//   bugbot    bugbot review and sweep
//   merge     the only role that runs `gh pr merge` (merge.mjs); other roles label `imps:merge-ready`
//   swarm     swarm.mjs, the lead launcher
//   vuln      reserved for the vuln pipeline machine (no loop in this kit checks it yet)
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const ROLES = ['dispatch', 'warlocks', 'bugbot', 'merge', 'swarm', 'vuln'];

export function homeConfig(env = process.env) {
    try { return JSON.parse(readFileSync(join(env.IMPS_HOME || join(homedir(), '.imps'), 'config.json'), 'utf8')); } catch { return {}; }
}

/** The roles this machine runs: IMPS_ROLES, then config.roles (array or comma list), else every role. Unknown names are ignored; an empty list is no roles. */
export function activeRoles(config = {}, env = process.env) {
    const raw = env.IMPS_ROLES ?? config.roles;
    if (raw == null || String(raw).trim().toLowerCase() === 'all') return new Set(ROLES);
    const list = Array.isArray(raw) ? raw : String(raw).split(',');
    return new Set(list.map((r) => String(r).trim().toLowerCase()).filter((r) => ROLES.includes(r)));
}
export const roleOn = (role, config = {}, env = process.env) => activeRoles(config, env).has(role);

/** An entry point's gate: true to run. Role off: print one `role-off` line (an entry runs once per cycle) and return false. */
export function roleGate(role, { name = role, config = homeConfig(), env = process.env, print = console.log } = {}) {
    if (roleOn(role, config, env)) return true;
    print(JSON.stringify({ at: new Date().toISOString(), event: 'role-off', role, entry: name, roles: [...activeRoles(config, env)] }));
    return false;
}
