// bugbot: findings outside the diff have no thread: code checks them, and a quoted reply is judged (answerOutside). Pure.
import { createHash } from 'node:crypto';
import { rightSideLines } from './bugbot-diff.mjs';
import { recount } from './bugbot-findings.mjs';
import { OUTSIDE_HEADING, REFUSED_ANCHORS_HEADING } from './bugbot-marks.mjs';

const squash = (s = '') => String(s).replace(/\s+/g, ' ').trim();
const MISSING_IMPORT = /\bmissing (?:an? )?import\b|\bimport\b[^.]{0,60}\b(?:is |was |been )?(?:missing|removed|dropped)\b|\b(?:removes?|removed|drops?|dropped) the import\b|\bnot imported\b|\bwithout importing\b/i;
const IMPORTS = [/^[ \t]*import\s+([^'"]*?)\s+from\s*['"]/gm, /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:await\s+)?(?:import|require)\s*\(/g,
    /^[ \t]*from\s+[\w.]+\s+import\s+(\([^)]*\)|[^\n#]+)/gm, /^[ \t]*import\s+([\w., ]+)$/gm];

const imported = (text) => new Set(IMPORTS.flatMap((re) => [...text.matchAll(re)].flatMap((m) => m[1].match(/[A-Za-z_$][\w$]*/g) || [])));
const declared = (text) => new Set([...text.matchAll(/\b(?:function\*?|const|let|var|class|def)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));

/** The lines the diff removes from `path`, without their markers. */
function removedFrom(diff, path) {
    return String(diff).split(/^(?=diff --git )/m).flatMap((part) => {
        const lines = part.split(/\r?\n/);
        const hunks = lines.findIndex((l) => l.startsWith('@@'));
        if (hunks < 0 || !lines.slice(0, hunks).some((l) => l.trimEnd() === `+++ b/${path}`)) return [];
        return lines.slice(hunks).filter((l) => l.startsWith('-')).map((l) => l.slice(1));
    });
}

/** Why the head file disproves a finding, or null; one about deleted code may quote a removed line or cite an old number. */
function disproof(f, text, removed) {
    const quote = squash(f.quote).replace(/^[+-] ?/, '');
    if (quote && squash(removed.join('\n')).includes(quote)) return null;
    if (!removed.length && Number.isInteger(f.line) && f.line > text.replace(/\n$/, '').split('\n').length) return 'line is past the end of the file';
    if (quote && !squash(text).includes(quote)) return 'quote is not in the file';
    const claim = `${f.title} ${f.detail}`;
    if (!MISSING_IMPORT.test(claim)) return null;
    // Every name the claim puts in backticks must be imported or declared there, and at least one imported.
    const names = [...claim.matchAll(/`([A-Za-z_$][\w$]*)(?:\(\))?`/g)].map((m) => m[1]);
    const has = imported(text), own = declared(text);
    return names.some((n) => has.has(n)) && names.every((n) => has.has(n) || own.has(n)) ? 'the name it calls missing is imported there' : null;
}

/** Drop outside-diff findings the head file disproves and recompute. A file `read` returns null for proves nothing. */
export function withoutDisproven(rv, { diff = '', read = () => null } = {}) {
    if (!rv?.findings) return { rv, dropped: [] };
    const lines = rightSideLines(diff);
    const dropped = [];
    const findings = rv.findings.filter((f) => {
        if (!f.file || lines.get(f.file)?.has(f.line)) return true; // inline: it gets a thread
        const text = read(f.file);
        const why = text === null ? null : disproof(f, text, removedFrom(diff, f.file));
        if (why) dropped.push({ ...f, why });
        return !why;
    });
    return { rv: dropped.length ? recount(rv, findings) : rv, dropped };
}

/** The findings a review body lists outside the diff: { severity, title, file, line, detail }. */
export function outsideFindings(body = '') {
    const section = String(body).split(OUTSIDE_HEADING)[1]?.split(REFUSED_ANCHORS_HEADING)[0] || '';
    return [...section.matchAll(/^\| \*\*(\w+)\*\* \| (.*?) \| `([^`]*)` \|\r?$/gm)].map(([, severity, cell, where]) => {
        const title = cell.replace(/\\([\\|])/g, '$1');
        const [, file, line] = where.match(/^(.*?)(?::(\d+))?$/) || [];
        const detail = section.split(`</b>: ${title}</summary>`)[1]?.split('</details>')[0].trim() || '';
        return { severity, title, file, line: line ? Number(line) : null, detail };
    });
}

export const outsideMark = (sha, title, decision) => `<!-- bugbot-outside sha=${sha} key=${createHash('sha1').update(title).digest('hex').slice(0, 12)} decision=${decision} -->`;

const by = (trusted) => (c) => trusted.some((a) => String(a).toLowerCase() === String(c.author || '').toLowerCase());

/** Titles of this head's outside findings whose answer bugbot accepted. */
export function acceptedOutside(findings = [], { sha, comments = [], trusted = [] } = {}) {
    const own = comments.filter(by(trusted));
    return findings.filter((f) => own.some((c) => String(c.body || '').startsWith(outsideMark(sha, f.title, 'accept')))).map((f) => f.title);
}

/** Outside findings with a trusted reply quoting the title that bugbot has not judged: { finding, replies }. */
export function outsideWaiting(findings = [], { sha, since = '', comments = [], trusted = [] } = {}) {
    const own = comments.filter(by(trusted)).filter((c) => Date.parse(c.createdAt) > (Date.parse(since) || 0))
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const done = new Set(acceptedOutside(findings, { sha, comments, trusted }));
    return findings.filter((f) => !done.has(f.title) && squash(f.title).length >= 10).flatMap((finding) => {
        const judged = own.findLastIndex((c) => String(c.body || '').startsWith(outsideMark(sha, finding.title, 'keep')));
        const replies = own.slice(judged + 1).filter((c) => !String(c.body || '').includes('<!-- bugbot')
            && squash(c.body).toLowerCase().includes(squash(finding.title).toLowerCase()));
        return replies.length ? [{ finding, replies }] : [];
    });
}
