// Imp worktrees get the line endings CI has. Git for Windows checks files out with CRLF, so ats-fill's source-comparing tests
// failed in the gate on untouched main, and no fix round on ats-fill#334 could pass. `input` writes files as they are stored
// and still normalises on commit, so a worktree that already has CRLF files stays clean. Set through git's environment, which
// every child git inherits, not in a config file that a checkout shares. Kill switch: IMPS_GIT_LF=0.
export const GIT_LF_KEYS = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];

/** Adds core.autocrlf=input to `env`, unless `source` turns it off. Leaves an environment that already carries git config alone. */
export function applyGitLf(env = process.env, source = env) {
    if (source.IMPS_GIT_LF !== '0' && !env.GIT_CONFIG_COUNT) Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'input' });
    return env;
}
