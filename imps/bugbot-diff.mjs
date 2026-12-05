// bugbot: reading diffs and file text (prompt-sized parts, commentable lines, own changes, excerpts, citations).
// Moved out of bugbot-lib.mjs unchanged; bugbot-lib.mjs re-exports everything here. Pure, no I/O.

/**
 * One hunk cut at line boundaries into hunks of at most `room` characters, each with its own header,
 * so line numbers stay right. A line too long to fit by itself stays in an over-limit piece.
 */
function splitHunk(hunk, room) {
    const head = hunk.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@[^\n]*\n/);
    if (hunk.length <= room || !head) return [hunk];
    let oldAt = Number(head[1]);
    let newAt = Number(head[2]);
    const out = [];
    let body = '';
    let olds = 0;
    let news = 0;
    const flush = () => {
        if (!body) return;
        out.push(`@@ -${oldAt},${olds} +${newAt},${news} @@\n${body}`);
        oldAt += olds;
        newAt += news;
        body = '';
        olds = 0;
        news = 0;
    };
    for (const line of hunk.slice(head[0].length).split(/(?<=\n)/)) {
        // 60 covers the rewritten header.
        if (body && body.length + line.length + 60 > room) flush();
        body += line;
        if (line[0] === '-') olds++;
        else if (line[0] === '+') news++;
        else if (line[0] !== '\\') {
            olds++;
            news++;
        }
    }
    flush();
    return out;
}

/**
 * Split a unified diff into prompt-sized parts: whole files together where they fit, a big file
 * split between hunks (then between lines) with its header repeated. `truncated` is true only when one
 * line alone is over twice the limit and had to be cut, or there would be more than `maxParts` parts.
 */
export function splitDiff(diff = '', maxChars = 60_000, maxParts = 8) {
    let truncated = false;
    const pieces = [];
    for (const file of String(diff).split(/^(?=diff --git )/m).filter(Boolean)) {
        if (file.length <= maxChars) {
            pieces.push(file);
            continue;
        }
        const [header, ...hunks] = file.split(/^(?=@@ )/m);
        let cur = header;
        for (const hunk of hunks.length ? hunks.flatMap((h) => splitHunk(h, maxChars - header.length)) : ['']) {
            if (cur !== header && cur.length + hunk.length > maxChars) {
                pieces.push(cur);
                cur = header;
            }
            cur += hunk;
            // One indivisible line may take a part of its own at up to twice the size, read in full.
            if (cur.length > maxChars * 2) {
                truncated = true;
                pieces.push(`${cur.slice(0, maxChars * 2)}\n… (diff truncated)\n`);
                cur = header;
            }
        }
        if (cur !== header || !hunks.length) pieces.push(cur);
    }
    const parts = [];
    for (const piece of pieces) {
        const last = parts.length - 1;
        if (last >= 0 && parts[last].length + piece.length <= maxChars) parts[last] += piece;
        else parts.push(piece);
    }
    return { parts: parts.slice(0, maxParts), truncated: truncated || parts.length > maxParts };
}

/**
 * New-side line numbers each file shows in a unified diff (added and context
 * lines). GitHub only accepts an inline review comment on one of these lines.
 * @returns {Map<string, Set<number>>}
 */
export function rightSideLines(diff = '') {
    const files = new Map();
    let file = null;
    let line = 0;
    let oldLeft = 0; // lines of the current hunk still to read, per side (from the @@ header),
    let newLeft = 0; // so hunk content such as "+++ heading" is never mistaken for a file header
    for (const raw of String(diff).split('\n')) {
        if (oldLeft > 0 || newLeft > 0) {
            if (raw.startsWith('\\')) continue; // "\ No newline at end of file"
            const tag = raw[0];
            if (tag === '+') {
                if (file) files.get(file).add(line);
                line++;
                newLeft--;
            } else if (tag === '-') {
                oldLeft--;
            } else {
                if (file) files.get(file).add(line);
                line++;
                oldLeft--;
                newLeft--;
            }
            continue;
        }
        if (raw.startsWith('diff --git ')) {
            file = null;
            continue;
        }
        if (raw.startsWith('+++ ')) {
            const p = raw.slice(4).trim();
            file = p === '/dev/null' ? null : p.replace(/^b\//, '');
            if (file && !files.has(file)) files.set(file, new Set());
            continue;
        }
        const h = raw.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
        if (h) {
            oldLeft = h[1] === undefined ? 1 : Number(h[1]);
            line = Number(h[2]);
            newLeft = h[3] === undefined ? 1 : Number(h[3]);
        }
    }
    return files;
}

/**
 * A PR's own changes, as compare-API files: per file, only the added and removed
 * lines (no context, no hunk headers), so the same change measured against an
 * older and a newer base compares equal. Returns null (fail closed) when the
 * file list may be truncated or a changed file has no patch to compare.
 */
export function ownChanges(files = [], { maxFiles = 300 } = {}) {
    if (!Array.isArray(files) || files.length >= maxFiles) return null;
    const out = new Map();
    for (const f of files) {
        if (typeof f.patch !== 'string') {
            // No patch: a binary or oversized change whose content we cannot compare. Only a
            // deletion is safe to compare by status alone; anything else forces a full review.
            if (f.status !== 'removed') return null;
            out.set(f.filename, 'removed');
            continue;
        }
        // A per-file compare patch has no file headers, so every +/- line is content
        // (a source line "++i;" appears as "+++i;" and must be kept).
        const lines = f.patch.split('\n').filter((l) => l.startsWith('+') || l.startsWith('-'));
        out.set(f.filename, `${f.status}${f.previous_filename ? `<${f.previous_filename}` : ''}\n${lines.join('\n')}`);
    }
    return out;
}

/** True only when both change sets are known and identical file by file. */
export function sameOwnChanges(a, b) {
    if (!a || !b || a.size !== b.size) return false;
    for (const [file, change] of a) if (b.get(file) !== change) return false;
    return true;
}

/**
 * Numbered lines around `line` (1-based) for the thread judge, so it can check
 * evidence that sits outside the diff. With no line, the start of the file.
 */
export function excerptLines(text = '', line = null, radius = 60) {
    const all = String(text).split('\n');
    const center = Number.isInteger(line) && line > 0 ? line : 1;
    const from = Math.max(1, center - radius);
    const to = Math.min(all.length, center + radius);
    const width = String(to).length;
    return all.slice(from - 1, to).map((l, i) => `${String(from + i).padStart(width)}  ${l}`).join('\n');
}

/**
 * `path:line` locations cited in reply text (e.g. "app/lib/db.js:140"), deduped,
 * at most `max`. URLs are ignored; only repo-relative paths with an extension.
 * After those, paths named without a line (line: null, read from the top): backticked
 * ones, then any `known` path (e.g. the files changed since the finding) the text names.
 */
export function citedLocations(text = '', max = 3, { known = [] } = {}) {
    const out = [];
    const seen = new Set();
    const cleaned = String(text).replace(/https?:\/\/\S+/g, ' ');
    for (const m of cleaned.matchAll(/(?<![\w/.-])((?:\.\/)?(?:[\w@-]+\/)*[\w@.-]+\.[A-Za-z0-9]{1,8}):(\d{1,6})\b/g)) {
        const path = m[1].replace(/^\.\//, '');
        if (path.startsWith('/') || path.includes('..')) continue;
        const key = `${path}:${m[2]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ path, line: Number(m[2]) });
        if (out.length >= max) break;
    }
    const bare = [...cleaned.matchAll(/`((?:\.\/)?(?:[\w@-]+\/)*[\w@.-]+\.[A-Za-z0-9]{1,8})`/g)].map((m) => m[1].replace(/^\.\//, ''));
    const named = (p) => {
        for (let i = cleaned.indexOf(p); i >= 0; i = cleaned.indexOf(p, i + 1))
            // A sentence's full stop may follow; `.bak` or `/more` may not.
            if (!/[\w/.-]/.test(cleaned[i - 1] || '') && !/^(?:[\w/-]|\.\w)/.test(cleaned.slice(i + p.length, i + p.length + 2))) return true;
        return false;
    };
    bare.push(...known.filter((p) => p && named(p)));
    for (const path of bare) {
        if (out.length >= max) break;
        if (path.startsWith('/') || path.includes('..') || out.some((l) => l.path === path)) continue;
        out.push({ path, line: null });
    }
    return out;
}

/** Paths in a unified diff (`diff --git a/x b/x` headers), in order. */
export function diffPaths(diff = '') {
    return [...String(diff).matchAll(/^diff --git a\/.+? b\/(.+)$/gm)].map((m) => m[1]);
}

/**
 * Text of a contents-API JSON response (base64), untrimmed so line numbers stay
 * exact; null for anything that is not a readable text file.
 */
export function decodeContents(json = '') {
    let d;
    try {
        d = typeof json === 'string' ? JSON.parse(json) : json;
    } catch {
        return null;
    }
    if (!d || d.type !== 'file' || d.encoding !== 'base64' || typeof d.content !== 'string') return null;
    const text = Buffer.from(d.content, 'base64').toString('utf8');
    return text.includes('\u0000') ? null : text;
}
