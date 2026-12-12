// bugbot's focused risk review: the prompt, the hunk filter, a strict verdict parser and the decision.
// Pure apart from reading BUGBOT-RISK.md. A caller runs the model; this only builds and judges.

import { readFileSync } from 'node:fs';
import { highRiskReason } from './gate.mjs';
import { riskClass, sectionPaths } from './risk-scan.mjs';
import { UNJAM_HOLD_REASONS } from './bugbot-unjam.mjs';

export const HUNK_CAP = 40_000;
export const MIN_ITEMS = 8;
const SECTIONS = /(?:^|\n)diff --git /; // not /m: a lone \r inside a line must not start a section

/** The model's final text, or a throw when the call did not end in success (a cut-off review is no review). */
export function modelText(metrics) {
    if (metrics?.end !== 'success') throw new Error(`risk model ended ${metrics?.end ?? 'unknown'}`);
    return metrics.finalText || '';
}

/** Why this diff cannot stand for the PR, or null: every listed path needs a diff section, every hold-class path a scanned one. */
export function coverageGap({ paths = [], diff = '', scan } = {}) {
    const seen = new Set();
    for (const s of String(diff).split(SECTIONS).slice(1)) { const p = sectionPaths(s); if (p) seen.add(p.a).add(p.b); }
    const missing = paths.find((x) => !seen.has(x));
    if (missing) return `diff has no section for ${missing}`;
    const held = paths.find((x) => (riskClass(x) || UNJAM_HOLD_REASONS.includes(highRiskReason(x))) && !scan?.files?.includes(x));
    return held ? `hold-class path not scanned: ${held}` : null;
}

/** Only the `diff --git` sections for `files`, headers kept, capped at 40 000 characters. */
export function riskHunks(diffText = '', files = []) {
    const want = new Set(files);
    const kept = String(diffText).split(/(?<=^|\n)(?=diff --git )/).filter((s) => {
        const p = s.startsWith('diff --git ') && sectionPaths(s.slice(11));
        return p && (want.has(p.b) || want.has(p.a));
    });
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

/** `{ verdict, items }`. Items are the `N. YES|NO|N/A` lines for N 1-8. Any `VERDICT: fail` line wins; else the verdict is the LAST non-empty line, or null. */
export function parseRiskReview(text = '') {
    const lines = String(text).split('\n').map((l) => l.replace(/\r$/, ''));
    const items = [];
    for (const line of lines) {
        const m = /^\s*([1-8])\.\s*\**(YES|NO|N\/A)\b/i.exec(line);
        if (m) items.push({ n: Number(m[1]), answer: m[2].toUpperCase(), line: line.trim() });
    }
    const verdictOf = (l) => /^\s*VERDICT:\s*(pass|fail)\s*$/i.exec(l)?.[1].toLowerCase() ?? null;
    const verdict = lines.some((l) => verdictOf(l) === 'fail') ? 'fail' : verdictOf(lines.filter((l) => l.trim()).at(-1) ?? '');
    return { verdict, items };
}

/** `{ ok, sha, reason }`: ok only for a clean scan, a pass, a whole diff, a full checklist and no YES. */
export function riskDecision({ scan, review, truncated = false, headSha } = {}) {
    const no = (reason) => ({ ok: false, sha: headSha, reason });
    const first = scan?.findings?.[0];
    if (!headSha) return no('no head sha');
    if (scan && !first && !scan.files?.length) return no('rule scan: no files');
    if (!scan || first) return no(first ? `rule scan: ${first.rule} in ${first.path}` : 'rule scan: missing');
    if (!review?.verdict) return no('no verdict');
    if (review.verdict !== 'pass') return no('model verdict fail');
    if (truncated) return no('diff truncated');
    const items = review.items || [];
    if (items.length !== MIN_ITEMS || items.map((i) => i.n).sort().join('') !== '12345678') return no('checklist incomplete');
    const yes = items.find((i) => i.answer === 'YES');
    if (yes) return no(`checklist answered YES: ${yes.line.slice(0, 120)}`);
    return { ok: true, sha: headSha, reason: 'rule scan clean, model verdict pass' };
}
