// Text of the <!-- imp-brief-broken --> issue note. why is metrics.finalText from the base preflight.
export function briefBrokenNote(id, why) {
    if (String(why).startsWith('"## The fix" names')) {
        return `<!-- imp-brief-broken -->\nNo model ran: the brief's "## The fix" names a function the repo does not contain at the base (run \`${id}\`).\n\n- ${why}\n\nFix "## The fix" in the \`<!-- imp-brief -->\` comment to name the real function, or say it is new ("Add \`name()\`"), and re-add \`imp:ready\`.`;
    }
    // Playwright-without-browsers specific guidance
    if (/runs Playwright without its browsers/i.test(String(why))) {
        return `<!-- imp-brief-broken -->\nNo model ran: the brief's \`test:\` command runs Playwright without browsers on the unchanged base (run \`${id}\`).\n\n- ${why}\n\nDo not split the issue. Change the \`test:\` image from \`node:22\` to \`mcr.microsoft.com/playwright:v<ver>-noble\`, where <ver> is the repo's installed @playwright/test version (package-lock.json), and re-add \`imp:ready\`.`;
    }
    // TEST_COMMAND_TEXT: move the existing template literal from imps/dispatch-work.mjs here unchanged.
    return `<!-- imp-brief-broken -->\nNo model ran: the brief's \`test:\` command fails on the unchanged base before any change (run \`${id}\`).\n\n- ${why}\n\nThe command's output is kept in the runner's local ledger, not posted here. Fix the command in the \`<!-- imp-brief -->\` comment (try it on main first) and re-add \`imp:ready\`.`;
}