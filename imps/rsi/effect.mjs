// Did an RSI fix work? Until 2026-12-26 a filed key was remembered for good, so a failure that came back after its fix
// was never filed again and nobody was told the fix had done nothing. For each gate signature filed before, compare its
// share of gated runs before the issue was filed with its share since the issue was closed. No model, no writes.
import { gateSignature, CAUSE_SEP } from './rsi-lib.mjs';

export const EFFECT = { windowDays: 14, minDays: 3, minRuns: 40, minHits: 3, keep: 0.5, maxTries: 3 };
const DAY = 86400_000;
const pct = (x) => `${(100 * x).toFixed(1)}%`;

/** Share of gated runs in [from, to) that failed with this signature (and, when given, from this cause). */
export function signatureRate(rows, sig, from, to, cause) {
    const runs = rows.filter((r) => r.gate && Date.parse(r.startedAt) >= from && Date.parse(r.startedAt) < to);
    const hit = runs.filter((r) => (!cause || r.cause?.id === cause) && (r.gate.reasons || []).some((x) => gateSignature(x) === sig));
    const repos = {};
    for (const r of hit) repos[r.repo] = (repos[r.repo] || 0) + 1;
    return { runs: runs.length, hits: hit.length, rate: runs.length ? hit.length / runs.length : 0, baseRed: hit.filter((r) => r.baseTest?.exit > 0).length, repos, samples: hit.slice(-5).map((r) => `${r.repo}#${r.issue || r.id}`) };
}

/**
 * filed: rsi.jsonl rows { at, key, url }; closed: { [url]: closedAt | null } (null = open; a missing url = unknown).
 * -> one row per gate signature, judged by its newest issue: { key, sig, url, verdict, closedAt, before, after }
 *    open | unknown | too-early | quiet (under minHits since the close) | better (under `keep` of the old rate)
 *    still-failing (file it again) | gave-up (still failing after maxTries issues: a person decides) | dropped (closed "not planned")
 */
export function reviewFixes({ filed = [], closed = {}, dropped = new Set(), rows = [], now = Date.now(), config = EFFECT } = {}) {
    const newest = new Map(), tries = {};
    for (const f of filed) if (String(f.key).startsWith('gate:')) { newest.set(f.key, f); tries[f.key] = (tries[f.key] || 0) + 1; }
    return [...newest.values()].map((f) => {
        const [sig, cause] = f.key.slice('gate:'.length).split(CAUSE_SEP);
        const row = { key: f.key, sig, ...(cause ? { cause } : {}), url: f.url, tries: tries[f.key], closedAt: closed[f.url] ?? null };
        if (row.closedAt && dropped.has(f.url)) return { ...row, verdict: 'dropped' }; // closed "not planned": a person decided
        if (!row.closedAt) return { ...row, verdict: f.url in closed ? 'open' : 'unknown' };
        const at = Date.parse(f.at), done = Date.parse(row.closedAt);
        const before = signatureRate(rows, sig, at - config.windowDays * DAY, at, cause);
        const after = signatureRate(rows, sig, Math.max(done, now - config.windowDays * DAY), now, cause);
        const verdict = after.runs < config.minRuns || now - done < config.minDays * DAY ? 'too-early'
            : after.hits < config.minHits ? 'quiet'
                : after.rate < config.keep * before.rate ? 'better'
                    : row.tries >= config.maxTries ? 'gave-up' : 'still-failing';
        return { ...row, verdict, before, after };
    });
}

/** Keys that may be filed again, with what the next attempt must know. */
export const rearmed = (reviews) => Object.fromEntries(reviews.filter((r) => r.verdict === 'still-failing').map((r) => [r.key, r]));

/** Body of the new issue. It goes to `imp:needs-brief`, not to an imp: a one-line lesson is what was already tried. */
export const retryBody = (r) => [
    `\`${r.sig}\`${r.cause ? ` (cause \`${r.cause}\`)` : ''} is still failing after an earlier fix (${r.url}): it was in ${pct(r.before.rate)} of gated runs in the two weeks before that issue and is in ${pct(r.after.rate)} since it was closed (${r.after.hits} of ${r.after.runs} runs).`,
    `By repo: ${Object.entries(r.after.repos).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')}. Latest: ${r.after.samples.join(', ')}.`,
    // 111 of 156 "tests exit N" failures in the two weeks to 2026-12-26 were red before the imp started: not its doing.
    r.after.baseRed ? `In ${r.after.baseRed} of the ${r.after.hits}, the brief's test command already failed on the base commit, before the imp changed anything. Look at those first: a red base, or a test file the brief has yet to create.` : '',
    'Another lesson line is not the fix. Read those runs, name the cause, and brief a change in code (a gate check, a brief check, a repo setup step) that removes it.',
].filter(Boolean).join('\n\n');

export const summary = (reviews) => reviews.map((r) => `${r.verdict.padEnd(13)} ${r.sig.slice(0, 60)}${r.cause ? ` [${r.cause}]` : ''}${r.after ? `  ${pct(r.before.rate)} -> ${pct(r.after.rate)} (${r.after.hits}/${r.after.runs} runs since${r.after.baseRed ? `, ${r.after.baseRed} already red on the base` : ''})` : ''}  ${r.url}`);
