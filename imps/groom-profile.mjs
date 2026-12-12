// A repo's canonical test command, so the groomer's drafting model never has to guess it. Pure.
export const isKitTest = (p) => /^imps\/(?:[\w.-]+\/)*[\w.-]+\.test\.mjs$/.test(p);

// repo -> (allow entries) -> the `test:` value, or null when the allow list gives it nothing to run.
export const TEST_PROFILES = {
    '.github': (allow) => {
        const files = allow.filter(isKitTest);
        return files.length ? `docker run --rm -v {wt}:/app -w //app node:22 node --test ${files.join(' ')}` : null;
    },
};

/** The canonical `test:` for `repo` given the brief's `allow:` entries, or null (no profile, or nothing to run). */
export function profileTest(repo, allow = []) {
    const fn = Object.hasOwn(TEST_PROFILES, repo) ? TEST_PROFILES[repo] : null;
    return fn ? fn(allow.map((p) => String(p).trim()).filter(Boolean)) : null;
}
