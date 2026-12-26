// Findings that exist only in a review body, so no thread tracks them (.github#872): CodeRabbit's entries outside the
// diff, and bugbot's two summary lists. Blocker and major only. Pure, no I/O.
import { OUTSIDE_HEADING, REFUSED_ANCHORS_HEADING } from './bugbot-marks.mjs';
import { isCodeRabbit } from './coderabbit.mjs';

// `path:12` or `path:12-20` on its own line, then the severity line.
const CR_ENTRY = /^`([^`\n]+?):(\d+)(?:-(\d+))?`[ \t]*\n\*\*(?:<picture>.*?<\/picture>)?[ \t]*(Blocker|Critical|Major)\*\*.*$/gm;
const ROW = /^\| \*\*(blocker|major)\*\* \| (.+?) \| `([^`\n]+?):(\d+)` \|$/gm;
const REFUSED = /^#### `([^`\n]+?):(\d+)`\n+\*\*(blocker|major)\*\* · ([^\n]+)\n+([\s\S]*?)(?=\n#### |\n<sub>|(?![\s\S]))/gm;

const finding = (severity, title, detail, file, start, end = start) => ({ severity, title: title.trim(), detail: detail.trim(), file, start: Number(start), line: Number(end) });

function fromCodeRabbit(body) {
    const entries = [...body.matchAll(CR_ENTRY)];
    return entries.flatMap((m, i) => {
        const block = body.slice(m.index + m[0].length, entries[i + 1]?.index);
        const text = block.split('<!--')[0];
        if (block.split('</blockquote>')[0].includes('✅ Addressed')) return [];
        const title = text.match(/^\*\*([^\n]+?)\*\*[ \t]*$/m)?.[1];
        const severity = m[4] === 'Major' ? 'major' : 'blocker';
        return title ? [finding(severity, title, text, m[1], m[2], m[3] || m[2])] : [];
    });
}

function fromBugbot(body) {
    const rows = body.includes(OUTSIDE_HEADING) ? [...body.matchAll(ROW)].map((m) => {
        const head = `<details><summary><b>${m[1]}</b>: ${m[2]}</summary>`;
        const at = body.indexOf(head);
        return finding(m[1], m[2], at < 0 ? '' : body.slice(at + head.length).split('</details>')[0], m[3], m[4]);
    }) : [];
    const refused = body.includes(REFUSED_ANCHORS_HEADING) ? [...body.matchAll(REFUSED)].map((m) => finding(m[3], m[4], m[5], m[1], m[2])) : [];
    return [...rows, ...refused];
}

/** A thread on the same lines, or quoting the title, already tracks the finding, whatever was answered there. */
function covered(f, threads) {
    return threads.some((t) => String(t.comments?.nodes?.[0]?.body || '').includes(f.title)
        || (t.path === f.file && [t.line, t.originalLine].some((n) => n != null && n >= f.start - 3 && n <= f.line + 3)));
}

/** Each uncovered finding once, with the commit its review was made on. Only CodeRabbit and trusted bugbot reviews count. */
export function bodyFindings(reviews = [], threads = [], trusted = new Set()) {
    const found = new Map();
    for (const r of reviews) {
        const login = String(r.author?.login || '');
        const body = String(r.body || '').replace(/\r/g, '').replace(/^(?:>[ \t]?)+/gm, '');
        const list = isCodeRabbit(login) ? fromCodeRabbit(body)
            : trusted.has(login.toLowerCase()) && body.includes('<!-- bugbot') ? fromBugbot(body) : [];
        for (const f of list) if (!covered(f, threads)) found.set(`${f.file}:${f.line}:${f.title}`, { ...f, commit: r.commit?.oid });
    }
    return [...found.values()];
}
