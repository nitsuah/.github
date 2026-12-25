// A repo's canonical test command, so the groomer's drafting model never has to guess it. Pure.
export const isKitTest = (p) => /^imps\/(?:[\w.-]+\/)*[\w.-]+\.test\.mjs$/.test(p);

// repo -> (allow entries) -> the `test:` value, or null when the allow list gives it nothing to run.
export const TEST_PROFILES = {
    '.github': (allow) => {
        const files = allow.filter(isKitTest);
        return files.length ? `docker run --rm -v {wt}:/app -w //app node:22 node --test ${files.join(' ')}` : null;
    },
};

// An install at the repo root with only flags that do not change what is installed.
const PLAIN_INSTALL = /\bnpm (?:ci|install)(?: --(?:no-audit|no-fund|ignore-scripts|prefer-offline))*(?= *(?:&&|"|$))/g;

/**
 * `cmd` with its npm install and npx steps rewritten for a repo that locks with pnpm or yarn at the root; anything else, including a
 * command that installs in a subfolder or passes other npm flags, is unchanged. `tree` is the list of tracked files. A copied or
 * drafted `npm ci` fails at once in such a repo: every farm-3j run on 2026-12-25 ended in 2 seconds.
 */
export function fitInstall(cmd, tree) {
    const files = Array.isArray(tree) ? tree : [], src = String(cmd);
    const pm = files.includes('package-lock.json') || files.includes('npm-shrinkwrap.json') ? null : files.includes('pnpm-lock.yaml') ? 'pnpm' : files.includes('yarn.lock') ? 'yarn' : null;
    if (!pm || /\bcd\s|-w \/{1,2}app\/|--prefix\b/.test(src)) return cmd;
    const out = src.replace(PLAIN_INSTALL, `corepack enable && ${pm} install --frozen-lockfile`);
    return out === src || /\bnpm (?:ci|install)\b/.test(out) ? cmd : out.replace(/\bnpx (?:--no-install |--yes |-y )?/g, pm === 'pnpm' ? 'pnpm exec ' : 'yarn run ');
}

/** The canonical `test:` for `repo` given the brief's `allow:` entries, or null (no profile, or nothing to run). */
export function profileTest(repo, allow = []) {
    const fn = Object.hasOwn(TEST_PROFILES, repo) ? TEST_PROFILES[repo] : null;
    return fn ? fn(allow.map((p) => String(p).trim()).filter(Boolean)) : null;
}
