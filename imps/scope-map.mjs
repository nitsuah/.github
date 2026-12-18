// Scope map: a deterministic head start in every imp prompt. For each `allow:` entry the runner states
// whether it exists, its size, and an outline of its symbols with line numbers. Symbols the brief
// names are starred. Why: 6 of the 29 failed runs on Dec 1-2 that never edited were real explore
// loops (the others were a router outage and research issues). They were reading 2,600-line files
// top to bottom or guessing paths (16 missing-path errors). A map turns "find the entry point" from
// model judgment into a lookup: Read with offset at the starred line.
// Kill switch: IMPS_SCOPE_MAP=0.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

export const scopeMapEnabled = (env = process.env) => env.IMPS_SCOPE_MAP !== '0' && env.IMPS_SCOPE_MAP !== 'false';
export const MAP_LIMITS = { symbolsPerFile: 30, filesPerDir: 25, lines: 80 };

const SYMBOL = [
    /^\s*export\s+(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/,
    /^\s*(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(/,
    /^\s*export\s+(?:const|let|class)\s+([A-Za-z_$][\w$]*)/,
    /^\s*class\s+([A-Za-z_$][\w$]*)/,
    /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/,
    /^\s*(?:test|it|describe)\(\s*['"`]([^'"`]{1,60})/,
    /^(#{1,3}\s+.{1,60})$/,
];

/** [{ name, line }] for one file's text: functions, classes, exports, tests, headings. */
export function outline(text = '') {
    const out = [];
    String(text).split(/\r?\n/).forEach((l, i) => {
        for (const re of SYMBOL) { const m = l.match(re); if (m) { out.push({ name: m[1].trim(), line: i + 1 }); break; } }
    });
    return out;
}

// 3+ characters on purpose: 1-2 letter words (id, ok, x) would star noise in almost every file.
const words = (body) => new Set(String(body).match(/[A-Za-z_$][\w$]{2,}/g) || []);

/** Pick the symbols to show: every one the brief names, then the rest in order, up to the cap. */
function pick(symbols, named, cap) {
    const hit = symbols.filter((s) => named.has(s.name));
    const rest = symbols.filter((s) => !named.has(s.name));
    const keep = new Set([...hit, ...rest.slice(0, Math.max(0, cap - hit.length))]);
    return { shown: symbols.filter((s) => keep.has(s)), more: symbols.length - keep.size };
}

/** Keep every entry line (`- ...`) so no allow entry disappears; spend the rest of the cap on symbol lines. */
export function capLines(lines, cap) {
    if (lines.length <= cap) return lines;
    let budget = Math.max(0, cap - lines.filter((l) => l.startsWith('- ')).length);
    const out = lines.filter((l) => l.startsWith('- ') || budget-- > 0);
    return [...out, '- (map truncated: some symbols omitted)'];
}

/** { text, stats } for the prompt; text is '' when there is no allow list. Paths stay inside the worktree. */
export function scopeMap(wt, allow = '', body = '', limits = MAP_LIMITS) {
    const entries = String(allow).split(',').map((s) => s.trim().replace(/^(\.\/)+/, '')).filter(Boolean);
    if (!entries.length) return { text: '', stats: { entries: 0, missing: 0 } };
    const named = words(body);
    const lines = [];
    let missing = 0;
    for (const e of entries) {
        if (e.split(/[\\/]/).includes('..') || /^([A-Za-z]:)?[\\/]/.test(e)) { lines.push(`- \`${e}\`: outside the repo, not mapped`); continue; }
        const p = join(wt, e);
        if (!existsSync(p)) { missing++; lines.push(`- \`${e}\`: does not exist yet. Create it only if the brief says to.`); continue; }
        // A symlink named like a scope entry must not map a file outside the worktree.
        let real = '';
        try { real = realpathSync(p); } catch { real = ''; }
        const root = realpathSync(wt);
        if (!real || (real !== root && !real.startsWith(root + sep))) { lines.push(`- \`${e}\`: outside the repo, not mapped`); continue; }
        if (statSync(p).isDirectory()) {
            const files = readdirSync(p, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name).sort();
            lines.push(`- \`${e}\` (directory): ${files.slice(0, limits.filesPerDir).map((f) => `\`${f}\``).join(', ')}${files.length > limits.filesPerDir ? `, and ${files.length - limits.filesPerDir} more` : ''}`);
            continue;
        }
        let text = '';
        try { text = readFileSync(p, 'utf8'); } catch { lines.push(`- \`${e}\`: unreadable`); continue; }
        const n = text.split(/\r?\n/).length;
        const { shown, more } = pick(outline(text), named, limits.symbolsPerFile);
        lines.push(`- \`${e}\` (${n} lines)${shown.length ? ':' : ''}`);
        for (const s of shown) lines.push(`  - ${named.has(s.name) ? '★ ' : ''}${s.name} (line ${s.line})`);
        if (more > 0) lines.push(`  - and ${more} more`);
    }
    const capped = capLines(lines, limits.lines);
    const head = [
        '## Files in scope (from the runner)',
        'These are the files `allow:` lets you change, with line numbers. ★ marks a symbol this brief names: start there.',
        'For a file over 300 lines, Read it with an offset near the line you need, not top to bottom. You have no GitHub or web access, so work from this brief and the repo only.',
    ];
    return { text: [...head, ...capped].join('\n'), stats: { entries: entries.length, missing } };
}
