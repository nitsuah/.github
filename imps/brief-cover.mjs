// A brief that creates a source file needs a test that reaches it (farm-3j#586: a component that drew nothing passed an
// unrelated test, the gate and two reviews). Pure. Held 1 of 754 past briefs, that one. Kill switch: IMPS_BRIEF_COVER=0.
const CREATES = /\b(?:create|add(?: a)? new(?: file)?)\b[^.\n`]{0,40}`([\w./()[\]-]+\.(?:tsx?|jsx?|mjs|cjs|py))`/gi;
const IS_TEST = /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.(?:test|spec)\.|(?:^|\/)test_/;
const TYPES_ONLY = /\.d\.ts$|types?\.ts$/i;
// Moved code keeps the tests it had.
const MOVES = /\b(?:mov(?:e|ed|ing)|extract\w*|split\w*|relocat\w*)\b/i;

/** The new source file no test reaches, or null. Only the brief's own instructions count, not the quoted issue. */
export function uncoveredNewFile(meta = {}, body = '') {
    const goal = String(body).split(/^## (?:From the issue|Context)/m)[0];
    if (String(meta.mode || '').trim() === 'script' || MOVES.test(goal)) return null;
    if (String(meta.allow || '').split(',').some((p) => IS_TEST.test(p.trim()))) return null;
    for (const [, file] of goal.matchAll(CREATES)) {
        const stem = file.split('/').pop().replace(/\.\w+$/, '');
        if (!IS_TEST.test(file) && !TYPES_ONLY.test(file) && !String(meta.test || '').includes(stem)) return file;
    }
    return null;
}
