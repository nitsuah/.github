import { isDeniedPath } from '../lib.mjs';
import { profileTest } from './groom-profile.mjs';

// The gate does not deny these, but the groomer prompt forbids them: the owner updates release notes after merge.
const ALWAYS_OUT = /(^|\/)CHANGELOG(\.md)?$/i;

/**
 * Pure. In the front matter of a drafted brief: drop `allow:` entries the gate always denies (isDeniedPath) or that name a
 * CHANGELOG, and replace the model's `test:` with the repo's canonical one when `profileTest(repo, keptAllow)` has one.
 * Returns { text, dropped: [paths], testReplaced: boolean }. Text without front matter comes back unchanged.
 */
export function finishDraft(text, repo) {
    const src = String(text);
    const m = src.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
    if (!m) return { text: src, dropped: [], testReplaced: false };
    const dropped = [];
    const allow = [];
    let head = m[2].replace(/^allow:[ \t]*(.*)$/m, (_, v) => {
        for (const p of v.split(',').map((s) => s.trim()).filter(Boolean)) (isDeniedPath(p) || ALWAYS_OUT.test(p) ? dropped : allow).push(p);
        return `allow: ${allow.join(',')}`;
    });
    const test = profileTest(repo, allow);
    const testReplaced = Boolean(test) && /^test:/m.test(head);
    if (testReplaced) head = head.replace(/^test:.*$/m, () => `test: ${test}`);
    return { text: m[1] + head + m[3] + src.slice(m[0].length), dropped, testReplaced };
}
