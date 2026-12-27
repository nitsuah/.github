// Search/replace edit blocks: a patch format a small model can write correctly.
// A unified diff needs exact hunk counts and context the model often gets wrong (every bugbot auto-fix
// from Nov 25 to Dec 2 failed: 5 "corrupt patch", 5 "empty patch"). An edit block only needs the old text
// copied verbatim, and applying it is deterministic: each SEARCH must match the file exactly once.
//
//   FILE: path/in/repo.mjs
//   <<<<<<< SEARCH
//   old lines
//   =======
//   new lines
//   >>>>>>> REPLACE
//
// Kill switch: IMPS_EDIT_BLOCKS=0 (bugbot goes back to unified diffs only).

export function editBlocksEnabled(env = process.env) {
    return env.IMPS_EDIT_BLOCKS !== '0' && env.IMPS_EDIT_BLOCKS !== 'false';
}

const clean = (p) => String(p || '').trim().replace(/^`+|`+$/g, '').replace(/^\.\//, '');
// A model may copy the diff's a/ or b/ prefix. Use the path as written when the PR has it; strip the prefix only when it doesn't.
function prPath(file, allowed) {
    if (!allowed || allowed.has(file)) return file;
    const bare = file.replace(/^[ab]\//, '');
    return allowed.has(bare) ? bare : file;
}

// The small models' usual slip (3 of 4 replies in a replay on 2026-12-27): `<<<<<<< REPLACE` where `=======` belongs, and the closing
// fence as the only end mark. The edit itself is right, so both are read; the fence only as the reply's very last line.
const isMiddle = (l) => /^(={5,}|<{5,}\s*REPLACE)$/.test(l.trim());
const isStart = (l) => /^<{5,}\s*SEARCH$/.test(l.trim());
const isEnd = (l) => /^>{5,}\s*REPLACE$/.test(l.trim());

/** Parse every edit block in a model reply. Fences are optional; a block without a FILE line reuses the last one.
 *  `onlyFile` stands in for a missing FILE line: the caller passes it when every finding is in that one file.
 *  Any unterminated block, or a first block with no file at all, rejects the whole reply (a partial batch could commit half a rename). */
export function extractEdits(text = '', { onlyFile = '' } = {}) {
    const lines = String(text).replace(/\r\n/g, '\n').split('\n');
    const last = lines.findLastIndex((l) => l.trim());
    const edits = [];
    let file = onlyFile;
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^\s*(?:FILE|File|file|Path|path)\s*:\s*(\S.*)$/);
        if (m) { file = clean(m[1]); continue; }
        if (!isStart(lines[i])) continue;
        const search = []; const replace = [];
        let j = i + 1;
        while (j < lines.length && !isMiddle(lines[j])) search.push(lines[j++]);
        if (j >= lines.length) return []; // unterminated block: reject the reply, never guess
        const slipped = lines[j++].trim().startsWith('<');
        while (j < lines.length && !isEnd(lines[j]) && !(slipped && j === last && lines[j].trim() === '```')) replace.push(lines[j++]);
        if (j >= lines.length) return [];
        if (slipped && replace.some(isStart)) return []; // no end mark before the next block: the two would be merged
        if (!file) return []; // a block with no file: reject the reply rather than apply the rest
        edits.push({ file, search: search.join('\n'), replace: replace.join('\n') });
        i = j;
    }
    return edits;
}

function locate(content, search) {
    const exact = []; let at = content.indexOf(search);
    while (search && at !== -1) { exact.push(at); at = content.indexOf(search, at + 1); }
    if (exact.length) return { hits: exact.length, start: exact[0], end: exact[0] + search.length };
    // One tolerated drift: trailing whitespace on each line (models strip it). Still needs a unique match.
    const rstrip = (s) => s.split('\n').map((l) => l.replace(/[ \t\r]+$/, '')).join('\n');
    const want = rstrip(search).split('\n');
    const have = content.split('\n');
    const found = [];
    for (let k = 0; k + want.length <= have.length; k++) {
        if (want.every((w, n) => have[k + n].replace(/[ \t\r]+$/, '') === w)) found.push(k);
    }
    if (found.length !== 1) return { hits: found.length };
    const offsets = [0]; for (const l of have) offsets.push(offsets[offsets.length - 1] + l.length + 1);
    const s = offsets[found[0]];
    // Keep the last line's terminator (\r\n or \n) outside the replaced range, so CRLF files stay CRLF.
    const e = offsets[found[0] + want.length] - 1 - (have[found[0] + want.length - 1].endsWith('\r') ? 1 : 0);
    return { hits: 1, start: s, end: e };
}

/**
 * Apply edits to file contents. read(file) returns the text or null. Pure: returns
 * { ok, files: { path: newText }, reason }. Every block must match exactly once or nothing changes.
 */
export function applyEdits(edits = [], read, { allowed = null, resolve = null } = {}) {
    const no = (reason) => ({ ok: false, files: {}, reason });
    if (!edits.length) return no('no edit blocks');
    const files = Object.create(null); // no inherited keys: a PR file named `constructor` is just a file
    const target = new Map(); // resolved target -> PR path: two paths to one file (a symlink) would overwrite each other
    for (const [n, raw] of edits.entries()) {
        const e = { ...raw, file: prPath(raw.file, allowed) };
        if (allowed && !allowed.has(e.file)) return no(`edit ${n + 1} touches a file outside the PR (${e.file})`);
        const real = resolve ? resolve(e.file) : e.file;
        if (real && target.has(real) && target.get(real) !== e.file) return no(`edit ${n + 1}: ${e.file} and ${target.get(real)} are the same file`);
        if (real) target.set(real, e.file);
        if (!e.search.trim()) return no(`edit ${n + 1} has an empty SEARCH`);
        const cur = e.file in files ? files[e.file] : read(e.file);
        if (cur == null) return no(`edit ${n + 1}: ${e.file} not found`);
        const crlf = cur.includes('\r\n');
        const hit = locate(cur, crlf ? e.search.replace(/\r?\n/g, '\r\n') : e.search);
        const replace = crlf ? e.replace.replace(/\r?\n/g, '\r\n') : e.replace;
        if (hit.hits !== 1) return no(`edit ${n + 1}: SEARCH matched ${hit.hits} times in ${e.file}`);
        files[e.file] = cur.slice(0, hit.start) + replace + cur.slice(hit.end);
    }
    if (Object.entries(files).every(([f, t]) => t === read(f))) return no('edits change nothing');
    return { ok: true, files, reason: 'applied' };
}
