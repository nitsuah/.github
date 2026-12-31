// The reviewer's answer: lenient JSON, verdict recomputed from findings, and the review comment.
// Pure.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.

// The reviewer's answer is the last ```json block in its final text. The
// verdict is recomputed from the findings, so a model that says "approve"
// with a blocker in its list can't wave a PR through.
const SEVERITIES = ['blocker', 'major', 'minor', 'nit'];
/**
 * JSON.parse, then one lenient retry: models sometimes put a raw newline or tab inside a
 * string ("Bad control character in string literal", bb-mcp#189, 2026-11-21). The retry
 * escapes bare control characters that sit inside string literals; anything else still throws.
 */
export function parseJsonLenient(text) {
    try {
        return JSON.parse(text);
    } catch (first) {
        const s = String(text);
        let out = '';
        let inString = false;
        for (let i = 0; i < s.length; i++) {
            const ch = s[i];
            if (inString) {
                if (ch === '\\') {
                    const next = s[i + 1];
                    if (next === undefined) {
                        out += '\\\\';
                        continue;
                    }
                    // Valid JSON escapes: " \ / b f n r t
                    if ('"\\/bfnrt'.includes(next)) {
                        out += '\\' + next;
                        i++; // skip the next char
                        continue;
                    }
                    // Unicode escape: u + 4 hex digits
                    if (next === 'u') {
                        const hex = s.slice(i + 2, i + 6);
                        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                            out += '\\u' + hex;
                            i += 5; // skip u + 4 hex
                            continue;
                        }
                    }
                    // Not a valid escape: treat backslash as literal, do NOT consume next
                    out += '\\\\';
                    continue;
                }
                if (ch === '"') inString = false;
                else if (ch < ' ') {
                    out += ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : ch === '\t' ? '\\t' : `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
                    continue;
                }
            } else if (ch === '"') {
                inString = true;
            }
            out += ch;
        }
        try {
            return JSON.parse(out);
        } catch {
            throw first;
        }
    }
}

/**
 * The last top-level `{...}` in free text that mentions `key`, found by brace balancing that skips
 * braces inside JSON strings. Models often answer with the object but no fence, and a reply that
 * quotes code (JSDoc `{string}`, a template literal) broke the old `[^{}]*` regex: 18 bugbot
 * judgements logged "no json block" while holding a valid answer (2026-11-21..29).
 */
export function lastJsonObject(text = '', key = '') {
    const s = String(text);
    const found = [];
    for (let start = s.indexOf('{'); start !== -1; start = s.indexOf('{', start + 1)) {
        let depth = 0;
        let inStr = false;
        for (let i = start; i < s.length; i++) {
            const ch = s[i];
            if (inStr) {
                if (ch === '\\') i++;
                else if (ch === '"') inStr = false;
            } else if (ch === '"') inStr = true;
            else if (ch === '{') depth++;
            else if (ch === '}' && --depth === 0) {
                const obj = s.slice(start, i + 1);
                // The key as a property (`"key":`), not merely as text inside a string value.
                if (!key || new RegExp(`"${key}"\\s*:`).test(obj)) found.push(obj); // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- key is a constant at all callers; one passes an alternation on purpose
                start = i; // the next candidate starts after this object
                break;
            }
        }
    }
    return found.length ? found[found.length - 1] : null;
}

export function parseReview(text = '') {
    // An explicit ```json fence wins. A plain fence counts only when it holds review fields, so a
    // trailing code sample (even `{}`) never replaces the review. With no fence, take the last bare
    // object that has either key, so a later findings-only object beats an earlier verdict one.
    const isReview = (body) => {
        try {
            const o = parseJsonLenient(body);
            return !!o && typeof o === 'object' && !Array.isArray(o) && ('verdict' in o || 'findings' in o);
        } catch {
            return false;
        }
    };
    let blocks = [...String(text).matchAll(/```json\s*\n([\s\S]*?)\n```/g)];
    if (!blocks.length) blocks = [...String(text).matchAll(/```\s*\n([\s\S]*?)\n```/g)].filter((b) => isReview(b[1]));
    if (!blocks.length) {
        const bare = lastJsonObject(text, '(?:verdict|findings)');
        if (bare) blocks.push([null, bare]);
    }
    if (!blocks.length) return { error: 'no json block in the reviewer output' };
    let raw;
    try {
        raw = parseJsonLenient(blocks[blocks.length - 1][1]);
    } catch (e) {
        return { error: `unparseable json: ${e.message}` };
    }
    const findings = (Array.isArray(raw.findings) ? raw.findings : [])
        .filter((f) => f && f.title)
        .map((f) => ({
            severity: SEVERITIES.includes(f.severity) ? f.severity : 'minor',
            file: String(f.file || ''),
            line: Number.isFinite(Number(f.line)) ? Number(f.line) : null,
            title: String(f.title),
            detail: String(f.detail || ''),
            quote: String(f.quote || ''),
        }));
    const counts = Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length]));
    const verdict = counts.blocker || counts.major ? 'request_changes' : findings.some((f) => f.severity !== 'nit') ? 'comment' : 'approve';
    return { verdict, modelVerdict: raw.verdict || null, summary: String(raw.summary || ''), findings, counts };
}

const VERDICT_LABEL = { approve: '✅ No issues found', comment: '💬 Minor findings', request_changes: '⛔ Changes needed' };
export function renderReview(rv, { runId, model, served = [], turns, minutes }) {
    const lines = ['<!-- imp-review -->', `### Imp review: ${VERDICT_LABEL[rv.verdict]}`, '', rv.summary || '(no summary)', ''];
    if (rv.findings.length) {
        lines.push('| | Finding | Where |', '| --- | --- | --- |');
        for (const f of rv.findings) lines.push(`| **${f.severity}** | ${f.title.replace(/\\/g, '\\\\').replace(/\|/g, '\\|')} | \`${f.file}${f.line ? `:${f.line}` : ''}\` |`);
        lines.push('');
        for (const f of rv.findings.filter((x) => x.severity !== 'nit'))
            lines.push(`<details><summary><b>${f.severity}</b>: ${f.title}</summary>\n\n${f.detail}\n\n</details>`);
        lines.push('');
    }
    lines.push(`<sub>Read-only review by an imp reviewer through 9router (\`${model}\`, served ${served.join(', ') || '?'}; ${turns ?? '?'} turns, ${minutes ?? '?'} min; run \`${runId}\`). It never approves or merges; a human does.</sub>`);
    return lines.join('\n');
}
