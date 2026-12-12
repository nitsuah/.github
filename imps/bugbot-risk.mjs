// bugbot's focused risk review: the prompt, the hunk filter, a strict verdict parser and the decision.
// Pure apart from reading BUGBOT-RISK.md. A caller runs the model; this only builds and judges.

import { readFileSync } from 'node:fs';

export const HUNK_CAP = 40_000;
export const MIN_ITEMS = 6;
const pathOf = (section) => /^a\/.* b\/(.*)$/.exec(section.split('\n', 1)[0])?.[1];

/** Only the `diff --git` sections for `files`, headers kept, capped at 40 000 characters. */
export function riskHunks(diffText = '', files = []) {
    const want = new Set(files);
    const kept = String(diffText).split(/^(?=diff --git )/m).filter((s) => s.startsWith('diff --git ') && want.has(pathOf(s.slice(11))));
    const all = kept.join('');
    return { text: all.slice(0, HUNK_CAP), truncated: all.length > HUNK_CAP };
}

/** The prompt: BUGBOT-RISK.md, the PR line, the head SHA, the rule-scan findings and the hunks (fenced past any backtick run inside). */
export function riskPrompt({ slug, number, title, headSha, hunks, scan }) {
    const text = typeof hunks === 'string' ? hunks : hunks?.text || '';
    const bullets = (scan?.findings || []).map((f) => `- ${f.rule} in ${f.path}:${f.line}: \`${String(f.text).replace(/`/g, "'")}\``);
    const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return [
        readFileSync(new URL('./BUGBOT-RISK.md', import.meta.url), 'utf8').trimEnd(),
        `\n## The PR\n\n${slug}#${number}: ${String(title).replace(/\s+/g, ' ')}`,
        `Head commit: ${headSha}`,
        `\n## Rule-scan findings\n\n${bullets.length ? bullets.join('\n') : 'none'}`,
        `\n## The changes\n\n${fence}diff\n${text}\n${fence}`,
    ].join('\n');
}

/** `{ verdict, items }`. The verdict is the LAST `VERDICT:` line, else null. Items are the numbered or bulleted answer lines. */
export function parseRiskReview(text = '') {
    const verdicts = [...String(text).matchAll(/^VERDICT:\s*(pass|fail)\s*$/gim)];
    const items = [];
    for (const line of String(text).split('\n')) {
        if (!/^\s*(?:-\s|\d+[.)]\s)/.test(line)) continue;
        const m = /\b(YES|NO|N\/A)\b/.exec(line);
        if (m) items.push({ answer: m[1], line: line.trim() });
    }
    return { verdict: verdicts.length ? verdicts.at(-1)[1].toLowerCase() : null, items };
}

/** `{ ok, sha, reason }`: ok only for a clean scan, a pass, a whole diff, a full checklist and no YES. */
export function riskDecision({ scan, review, truncated = false, headSha } = {}) {
    const no = (reason) => ({ ok: false, sha: headSha, reason });
    const first = scan?.findings?.[0];
    if (!scan || first) return no(first ? `rule scan: ${first.rule} in ${first.path}` : 'rule scan: missing');
    if (!review?.verdict) return no('no verdict');
    if (review.verdict !== 'pass') return no('model verdict fail');
    if (truncated) return no('diff truncated');
    const items = review.items || [];
    if (items.length < MIN_ITEMS) return no('checklist incomplete');
    const yes = items.find((i) => i.answer === 'YES');
    if (yes) return no(`checklist answered YES: ${yes.line.slice(0, 120)}`);
    return { ok: true, sha: headSha, reason: 'rule scan clean, model verdict pass' };
}
