// Feeder: repair a drafter answer whose only fault is its shape, so a good change is not refused for it. Each repair has one
// possible reading; anything else is left for the checks to refuse. Pure. Tested in feed-repair.test.mjs.

const OPEN = /^<{5,} FIND\s*$/;
const MID = /^={5,}\s*$/;
const CLOSE = /^>{5,} REPLACE\s*$/;
const WRONG_MID = /^(?:<{5,} REPLACE|>{5,} FIND)\s*$/;
const NEXT = /^(?:\W*(?:FILE|TESTS)\W*:|<{5,} FIND)/;

const HEADER = /^\W*FILE\W*:/;
const FENCE = /^(?:```|~~~)\w*\s*$/;

const first = (lines, from, ...marks) => {
    let i = from;
    while (i < lines.length && !marks.some((m) => m.test(lines[i]))) i++;
    return i;
};

/** The one file that holds `find` exactly once, when no other file holds it at all; else null. */
function homeOf(find, contents) {
    const hits = find.trim() ? Object.entries(contents).map(([f, t]) => [f, t ? t.split(find).length - 1 : 0]).filter(([, n]) => n) : [];
    return hits.length === 1 && hits[0][1] === 1 ? hits[0][0] : null;
}

/** The lines without the blanks and the closing fence after a block's last line. */
function trimmed(lines) {
    const out = [...lines];
    while (out.length && (!out.at(-1).trim() || FENCE.test(out.at(-1)))) out.pop();
    return out;
}

/**
 * Block markers as parseDraft reads them: SEARCH for FIND, a mislabelled middle line, a missing end line before the next
 * block or the test list, a missing FILE line when `contents` names one home for the FIND, and a new file written after
 * its closed, empty block.
 */
export function repairBlocks(text = '', contents = {}) {
    // The prompt heads each file it shows `=== path`, and the drafter copies that into its FILE line.
    const lines = String(text).replace(/^(\W*FILE\W*?:[ \t]*)=+[ \t]*/gm, '$1').replace(/^(<{5,}) SEARCH\s*$/gm, '$1 FIND').split('\n');
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        if (!OPEN.test(lines[i])) { out.push(lines[i]); continue; }
        const mid = first(lines, i + 1, MID, CLOSE, NEXT, WRONG_MID);
        const before = lines.slice(i + 1, mid);
        if (!HEADER.test(trimmed(out).at(-1) || '')) {
            const home = homeOf(before.join('\n'), contents);
            if (home) out.push(`FILE: ${home}`);
        }
        out.push(lines[i]);
        if (MID.test(lines[mid] || '') || WRONG_MID.test(lines[mid] || '')) {
            // A test list or header inside the new code must not end the block early, so a real end line is looked for first.
            let end = first(lines, mid + 1, CLOSE, OPEN, HEADER);
            const closed = CLOSE.test(lines[end] || '');
            if (!closed) end = first(lines, mid + 1, NEXT);
            const body = lines.slice(mid + 1, end);
            out.push(...before, '=======');
            if (closed) out.push(...body, lines[end]);
            else if (end < lines.length) out.push(...trimmed(body), '>>>>>>> REPLACE', '');
            else out.push(...body);
            i = closed ? end : end - 1;
            continue;
        }
        // `<<< FIND` then `>>> REPLACE` with nothing between: the new file follows, up to the next block or the test list.
        if (!CLOSE.test(lines[mid] || '') || before.some((l) => l.trim())) continue;
        const end = first(lines, mid + 1, NEXT, CLOSE);
        const body = trimmed(lines.slice(mid + 1, end).filter((l) => !FENCE.test(l)));
        if (!body.length) continue;
        out.push('', '=======', ...body, '>>>>>>> REPLACE', '');
        i = CLOSE.test(lines[end] || '') ? end : end - 1;
    }
    return out.join('\n');
}

const TITLE = /^(fix|feat|test|refactor|perf)(?:\(([^)]*)\))?!?: *(.+)$/;

/** A conventional title whose scope is a path or has spaces, or whose subject runs long, cut to the accepted shape. */
export function tidyTitle(title = '') {
    // The prompt's `<fix|feat|…>` placeholder is sometimes kept around the chosen type.
    const m = String(title).replace(/^<(\w+)>/, '$1').match(TITLE);
    if (!m) return title;
    const scope = (m[2] || '').trim().split('/').pop().replace(/\.[cm]?[jt]sx?$|\.py$/, '').replace(/\s+/g, '-').replace(/[^\w.-]/g, '');
    let subject = m[3].trim();
    if (subject.length > 90) subject = subject.slice(0, 91).replace(/\s+\S*$/, '').slice(0, 90).replace(/[\s,;:(-]+$/, '');
    return `${m[1]}${scope ? `(${scope})` : ''}: ${subject}`;
}

const indent = (l) => l.match(/^[ \t]*/)[0];

/** The one place in `text` whose lines equal `find`'s apart from their outer whitespace, with the edit re-indented to it; else null. */
function snap(text, find, replace) {
    const want = find.split('\n').map((l) => l.trim());
    const have = text.split('\n');
    if (!want.some(Boolean)) return null;
    const hits = [];
    for (let i = 0; i + want.length <= have.length; i++) if (want.every((l, k) => have[i + k].trim() === l)) hits.push(i);
    if (hits.length !== 1) return null;
    const real = have.slice(hits[0], hits[0] + want.length);
    // Every line must be off by the same indent, or the new code's own indent cannot be known (it matters in Python).
    const at = want.findIndex(Boolean);
    const from = indent(find.split('\n')[at]);
    const to = indent(real[at]);
    const move = (l) => (l.trim() && l.startsWith(from) ? to + l.slice(from.length) : l);
    if (find.split('\n').some((l, k) => l.trim() && move(l).trimEnd() !== real[k].trimEnd())) return null;
    if (replace && replace.split('\n').some((l) => l.trim() && !l.startsWith(from))) return null;
    return { find: real.join('\n'), replace: replace.split('\n').map(move).join('\n') };
}

/** Edits whose FIND is not in its file, rewritten to the file's own lines where exactly one place fits. */
export function snapFinds(edits = [], contents = {}) {
    const now = {};
    return edits.map((e) => {
        const text = now[e.file] ?? contents[e.file];
        if (!text || !e.find.trim()) return e;
        const fixed = text.includes(e.find) ? e : { ...e, ...snap(text, e.find, e.replace) };
        now[e.file] = text.replace(fixed.find, () => fixed.replace);
        return fixed;
    });
}

const SPECIFIER = /(?:\bfrom|\bimport|\brequire\s*\()\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g;
const ENDINGS = ['', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json'];
const specifiers = (code) => [...String(code).matchAll(SPECIFIER)].map((m) => m[1]);

/**
 * Not a repair: relative imports an edit adds that lead to no file. A drafted `./config.mjs` that was never there passed
 * both the promotion check and the critic (.github#1061, 2026-12-27).
 */
export function missingImports(edits = [], tree = [], create = null) {
    const files = new Set(create ? [...tree, create] : tree);
    const there = (p) => ENDINGS.some((x) => files.has(p + x) || files.has(`${p}/index${x}`)) || files.has(p.replace(/\.([cm]?)js(x?)$/, '.$1ts$2'));
    const out = [];
    for (const e of edits) {
        const had = new Set(specifiers(e.find));
        for (const s of specifiers(e.replace).filter((x) => !had.has(x))) {
            const path = new URL(s, `file:///${e.file}`).pathname.slice(1);
            if (!there(decodeURIComponent(path).replace(/\/$/, ''))) out.push(`${e.file} imports ${s}, which is not a file in the repo`);
        }
    }
    return out;
}
