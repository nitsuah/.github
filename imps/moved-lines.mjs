// Moved lines in a unified diff: a line deleted from one file and added unchanged (trimmed) in another. With `move: true` in a
// brief, the gate counts these against maxMovedLines instead of maxLines, so an imp can split a large file by moving code
// verbatim into a new module (.github#610). Blank and short lines (under 8 characters) never count; neither do test files,
// which have their own cap. Each deleted line pairs with at most one added line. Pure.
// When matching, whitespace is normalized (multiple spaces -> single space, tabs -> space, trim) so that reformatting
// (e.g., different indentation) doesn't prevent a move from being recognized.
const MIN = 8;

/** Normalize whitespace for comparison: collapse runs of whitespace to single space, trim. */
function normalize(text) {
    return text.replace(/[\t\r\n]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

/** The number of moved lines. `isTest(path)` says which files are tests. */
export function movedLines(diff = '', isTest = (p) => /\.(?:test|spec)\.[^/]+$/.test(p)) {
    const deleted = new Map(); // normalized text -> [file, ...] for each deletion
    const added = [];
    let from = null;
    let to = null;
    for (const line of String(diff).split('\n')) {
        if (line.startsWith('--- ')) { from = line.slice(4).trim().replace(/^a\//, ''); continue; }
        if (line.startsWith('+++ ')) { to = line.slice(4).trim().replace(/^b\//, ''); continue; }
        if (line.startsWith('diff --git') || line.startsWith('@@')) continue;
        const sign = line[0];
        const rawText = line.slice(1);
        const text = normalize(rawText);
        if ((sign !== '-' && sign !== '+') || text.length < MIN) continue;
        if (sign === '-' && from && from !== '/dev/null' && !isTest(from)) deleted.set(text, [...(deleted.get(text) || []), from]);
        if (sign === '+' && to && to !== '/dev/null' && !isTest(to)) added.push([text, to]);
    }
    let moved = 0;
    for (const [text, file] of added) {
        const files = deleted.get(text);
        const i = files ? files.findIndex((f) => f !== file) : -1;
        if (i < 0) continue;
        files.splice(i, 1);
        moved++;
    }
    return moved;
}
