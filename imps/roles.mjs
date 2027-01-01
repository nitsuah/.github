// Machine roles: which loops this machine runs. `roles` in ~/.imps/config.json (or IMPS_ROLES=a,b), default all, so a
// machine with no `roles` behaves exactly as before. Layout and role map: README "Machine roles".
//   dispatch  the dispatcher (the warlock cycle: picks and runs imps, PR fix sweeps)
//   warlocks  files and grooms: felguard, both groomers, the splitter, the feeder, RSI, lockfile and guard-pin PRs
//   bugbot    bugbot review and sweep
//   merge     the only role that runs `gh pr merge` (merge.mjs); other roles label `imps:merge-ready`
//   swarm     swarm.mjs, the lead launcher
//   vuln      reserved for the vuln pipeline machine (no loop in this kit checks it yet)
import { existsSync, readFileSync } from 'node:fs';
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

// Any number of machines may have every role. The ones below run on one machine at a time, the leader, or each machine
// would file the same issues and review the same PRs. leader.mjs elects it through GitHub and writes the answer to
// ~/.imps/leader.json; a machine that cannot renew stops leading when that answer expires. Kill switch: IMPS_LEADER=0
// or config "leader": false (then give every other machine `roles` without these).
export const LEADER_ROLES = ['warlocks', 'bugbot', 'merge', 'swarm'];
export const leaderFile = (env = process.env) => join(env.IMPS_HOME || join(homedir(), '.imps'), 'leader.json');
export const electionOn = (config = {}, env = process.env) => env.IMPS_LEADER !== '0' && env.IMPS_LEADER !== 'false' && config.leader !== false;
/** Is this machine the leader right now? No answer yet: a machine with a config waits for its first election; a checkout that is no fleet machine is not held back. */
export function leading(config = {}, env = process.env, now = Date.now()) {
    if (!electionOn(config, env)) return true;
    const file = leaderFile(env);
    if (!existsSync(file)) return !existsSync(join(file, '..', 'config.json'));
    try {
        const s = JSON.parse(readFileSync(file, 'utf8'));
        return s.leading === true && Date.parse(s.until) > now;
    } catch { return false; }
}
export const roleOn = (role, config = {}, env = process.env) => activeRoles(config, env).has(role) && (!LEADER_ROLES.includes(role) || leading(config, env));

/** An entry point's gate: true to run. Role off, or another machine leads: print one line (an entry runs once per cycle) and return false. */
export function roleGate(role, { name = role, config = homeConfig(), env = process.env, print = console.log } = {}) {
    if (roleOn(role, config, env)) return true;
    print(JSON.stringify({ at: new Date().toISOString(), event: activeRoles(config, env).has(role) ? 'not-leader' : 'role-off', role, entry: name, roles: [...activeRoles(config, env)] }));
    return false;
}
