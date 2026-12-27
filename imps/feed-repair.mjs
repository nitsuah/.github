// Feeder: repair a drafter answer whose only fault is its shape, so a good change is not refused for it. Each repair has one
// possible reading; anything else is left for the checks to refuse. Pure. Tested in feed-repair.test.mjs.

const OPEN = /^<{5,} FIND\s*$/;
const MID = /^={5,}\s*$/;
const CLOSE = /^>{5,} REPLACE\s*$/;
const WRONG_MID = /^(?:<{5,} REPLACE|>{5,} FIND)\s*$/;
const NEXT = /^(?:\W*(?:FILE|TESTS)\W*:|<{5,} FIND)/;

/** Block markers as parseDraft reads them: a mislabelled middle line, and a new file written after its closed, empty block. */
export function repairBlocks(text = '') {
    const lines = String(text).split('\n');
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        out.push(lines[i]);
        if (!OPEN.test(lines[i])) continue;
        let j = i + 1;
        while (j < lines.length && !MID.test(lines[j]) && !CLOSE.test(lines[j]) && !NEXT.test(lines[j]) && !WRONG_MID.test(lines[j])) j++;
        if (j >= lines.length || MID.test(lines[j])) continue;
        const before = lines.slice(i + 1, j);
        if (WRONG_MID.test(lines[j])) { out.push(...before, '======='); i = j; continue; }
        // `<<< FIND` then `>>> REPLACE` with nothing between: the new file follows, up to the next block or the test list.
        if (!CLOSE.test(lines[j]) || before.some((l) => l.trim())) continue;
        let end = j + 1;
        while (end < lines.length && !NEXT.test(lines[end]) && !CLOSE.test(lines[end])) end++;
        const body = lines.slice(j + 1, end).filter((l) => !/^(?:```|~~~)\w*\s*$/.test(l));
        while (body.length && !body.at(-1).trim()) body.pop();
        if (!body.length) continue;
        out.push('', '=======', ...body, '>>>>>>> REPLACE', '');
        i = CLOSE.test(lines[end] || '') ? end : end - 1;
    }
    return out.join('\n');
}

const TITLE = /^(fix|feat|test|refactor|perf)(?:\(([^)]*)\))?!?: *(.+)$/;

/** A conventional title whose scope is a path or has spaces, or whose subject runs long, cut to the accepted shape. */
export function tidyTitle(title = '') {
    const m = String(title).match(TITLE);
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
