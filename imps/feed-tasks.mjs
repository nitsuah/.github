// Feeder, part 1: read TASKS.md items, recipes from merged briefs, the model's pick and its draft.
// The model picks the item and drafts the edit. Everything that used to sink groomed briefs is decided here:
// commands come from briefs that already merged, every path must exist, and every FIND block must match the
// file exactly once. Pure (no network, no disk). Tested in feed-tasks.test.mjs; the loop is feed.mjs (.github#535).
import { createHash } from 'node:crypto';
import { repairBlocks, tidyTitle } from './feed-repair.mjs';
import { parseBrief } from './lib.mjs';
import { inScope, sensitiveTerm, unsafeCommand } from './groom/groom-promote.mjs';
export const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test_[\w-]+\.py|_test\.(?:py|go))$/;
export const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs)$/;
// Never edited by a fed brief: CI, dependencies, lockfiles, config dotfiles.
export const DENIED = /(?:^|\/)\.|(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|requirements[\w.-]*\.txt|pyproject\.toml|Dockerfile|node_modules)(?:$|\/)/i;

// Work a person has to do or decide, or that needs eyes on a screen.
const NOT_IMP = /\b(?:owner|decision|decide|blocked|deferred|parked|manual(?:ly)?|live|production|deploy\w*|visuals?|screenshots?|showcase|promo|video|diagrams?|logo|redesign|animation|hardware|GPU|upstream|once\b.*\b(?:ships?|supports?|approved)|epic|phase|waiting|investigate|evaluate|research|roadmap|netlify|cancell?ed)\b|\[20\d\d-Q\d\]/i;

// "Wire the manifest in or retire it" (motor-pool#313): the feeder picked one, and the choice was the owner's.
const CHOICE = /\b(?:either|whether)\b|(?<!\badd )\bor (?:else )?(?:retire|remove|drop|delete|deprecate|archive|keep|leave|accept|document|close|skip|add|use|move|switch|replace|rename|merge|split|build|write|make)\b/i;

/** Unchecked items with their indented detail lines: [{ title, text, key }]. */
export function parseTasks(md = '') {
    const out = [];
    let cur = null;
    for (const line of String(md).split(/\r?\n/)) {
        const m = line.match(/^(\s*)- \[( |x|X)\]\s+(.*)$/);
        if (m) {
            if (cur && m[1].length > cur.indent) {
                // A done subtask's own details are not open work (its "manual verification done" must not skip the parent).
                if (cur.skip != null && m[1].length > cur.skip) continue;
                cur.skip = m[2] === ' ' ? null : m[1].length;
                if (m[2] === ' ') cur.lines.push(line.trim());
                continue;
            }
            cur = { indent: m[1].length, lines: [m[3].trim()], open: m[2] === ' ' };
            if (cur.open) out.push(cur);
        } else if (cur && /^\s+\S/.test(line)) {
            if (cur.skip != null && line.search(/\S/) > cur.skip) continue;
            cur.skip = null;
            cur.lines.push(line.trim());
        } else if (/^\S/.test(line)) cur = null;
    }
    return out.map((i) => ({ title: i.lines[0].replace(/\*\*/g, ''), text: i.lines.join('\n'), key: taskKey(i.lines[0]) }));
}

/** Stable id for an item: its first line without markup, links or issue numbers. */
export function taskKey(title = '') {
    const t = String(title).toLowerCase().replace(/\(?#\d+\)?|https?:\S+/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    return createHash('sha1').update(t).digest('hex').slice(0, 12);
}

/** Why an item is not imp work, or null. */
export function taskSkipReason(item) {
    const m = item.text.match(NOT_IMP);
    if (m) return `needs a person or a screen ("${m[0].slice(0, 40)}")`;
    const c = item.text.match(CHOICE);
    if (c) return `offers a choice ("${c[0]}")`;
    const s = sensitiveTerm(inScope(item.text));
    if (s) return `sensitive ("${s}")`;
    return null;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** `cmd` with the one contiguous run of `files` replaced by `slot`; null when they are absent or scattered. */
function slotIn(cmd, files, slot) {
    const one = files.map(escapeRe).sort((a, b) => b.length - a.length).join('|');
    if (!one) return null;
    const runs = cmd.match(new RegExp(`(?<![\\w./-])(?:${one})(?: (?:${one}))*(?![\\w./-])`, 'g')) || []; // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- file names are escaped with escapeRe
    return runs.length === 1 ? cmd.replace(runs[0], () => slot) : null;
}

// A name filter belongs to the tests of the brief it came from: with it, a new test file would run nothing (kryptos#386, `-k bearing`).
const NAME_FILTER = /\s-k[\s=]|\s--(?:grep|testNamePattern)\b|\b(?:vitest|jest)\b.*\s-t[\s=]/;

/** Command templates from a brief that merged: { test, lint, ext }, or null when it has no single-file shape. */
export function recipeFrom(briefText, repo) {
    const { meta } = parseBrief(String(briefText));
    const allow = String(meta.allow || '').split(',').map((s) => s.trim()).filter(Boolean);
    const tests = allow.filter((f) => TEST_FILE.test(f));
    const test = tests.length && meta.test ? slotIn(meta.test, tests, '{tests}') : null;
    if (!test || NAME_FILTER.test(meta.test) || unsafeCommand(meta.test, repo)) return null;
    let lint = '';
    if (meta.lint && !unsafeCommand(meta.lint, repo)) lint = slotIn(meta.lint, allow, '{files}') || (/\b(?:typecheck|tsc)\b/.test(meta.lint) ? meta.lint : '');
    return { test, lint, ext: tests[0].match(/\.\w+$/)[0] };
}

/** A recipe that also lints wins; otherwise the newest. `briefs` are newest first; `broken` are test templates that no longer run. */
export function bestRecipe(briefs, repo, broken = []) {
    const all = briefs.map((b) => recipeFrom(b, repo)).filter((r) => r && !broken.includes(r.test));
    return all.find((r) => r.lint) || all[0] || null;
}

export const field = (text, name) => (String(text).match(new RegExp(`^\\W*${name}\\W*:\\**[ \\t]*(.+)$`, 'mi')) || [])[1]?.replace(/[`*]/g, '').trim() || ''; // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- name is a constant label at every caller

/** The picker's answer: { item, sources, test } or { none: reason }. */
export function parsePick(text, count) {
    const n = Number((field(text, 'ITEM').match(/\d+/) || [])[0]);
    if (!Number.isInteger(n) || n < 1 || n > count) return { none: field(text, 'REASON') || 'no item picked' };
    return { item: n - 1, sources: field(text, 'SOURCE').split(/[,\s]+/).filter(Boolean), test: field(text, 'TEST') };
}

/** A command that ran a .ts test also runs a .tsx one where such tests exist (vigil, 2026-12-03: three slices refused for it); same for .js and .jsx. */
const fitsCommand = (test, ext, tree) => test.endsWith(ext) || (/^\.[jt]s$/.test(ext) && test.endsWith(`${ext}x`) && tree.some((f) => TEST_FILE.test(f) && f.endsWith(`${ext}x`)));

/** Why the picked files cannot carry a fed brief, or null. `tree` is the repo's file list. */
export function pickProblem(pick, tree, recipe) {
    const files = new Set(tree);
    if (!pick.sources.length || pick.sources.length > 2) return `picked ${pick.sources.length} source files (1 or 2 allowed)`;
    for (const f of pick.sources) {
        if (DENIED.test(f) || !SOURCE_FILE.test(f) || TEST_FILE.test(f)) return `${f} is not an editable source file`;
        if (!files.has(f)) return `${f} does not exist`;
    }
    if (!/^[\w./@-]+$/.test(pick.test) || pick.test.includes('..') || DENIED.test(pick.test) || !TEST_FILE.test(pick.test)) return `${pick.test || '(none)'} is not a test file path`;
    if (!fitsCommand(pick.test, recipe.ext, tree)) return `${pick.test} does not match the repo's ${recipe.ext} test command`;
    const dir = pick.test.slice(0, pick.test.lastIndexOf('/') + 1);
    if (!files.has(pick.test) && !tree.some((f) => f.startsWith(dir) && !f.slice(dir.length).includes('/') && TEST_FILE.test(f))) return `no tests live in ${dir || 'the repo root'}`;
    return null;
}

const stem = (p) => p.slice(p.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Small source files that no test file is named after, with the test path each would get: [{ path, test }]. */
export function untestedModules(tree, recipe) {
    const tests = tree.filter((f) => TEST_FILE.test(f) && f.endsWith(recipe.ext));
    if (!tests.length) return [];
    const count = {};
    for (const t of tests) { const d = t.slice(0, t.lastIndexOf('/') + 1); count[d] = (count[d] || 0) + 1; }
    const dir = Object.entries(count).sort((a, b) => b[1] - a[1])[0][0];
    const like = tests.find((t) => t.startsWith(dir) && !t.slice(dir.length).includes('/'));
    const python = like.endsWith('.py');
    const suffix = python ? '.py' : (like.match(/\.(?:test|spec)\.\w+$/) || [])[0];
    if (!suffix) return [];
    const covered = tree.filter((f) => TEST_FILE.test(f)).map((t) => squash(stem(t)));
    return tree.filter((f) => SOURCE_FILE.test(f) && !TEST_FILE.test(f) && !DENIED.test(f)
        && /\.(?:[cm]?[jt]s|py)$/.test(f) && f.endsWith('.py') === python
        && /^(?:src|lib|app|server|packages|agent)\//.test(f)
        && !/(?:^|\/)(?:tests?|__tests__|e2e|promo|scripts|migrations|types|vendor|public|dist|fixtures?|generated)\/|\.(?:d|config|stories|min|browser)\.|(?:^|\/)(?:index|types|constants|config|main|server|setup|__init__)\.\w+$/i.test(f)
        && !sensitiveTerm(f.replace(/[^A-Za-z]+|(?<=[a-z])(?=[A-Z])/g, ' ')) && !covered.some((c) => c.includes(squash(stem(f)))))
        .map((path) => ({ path, test: python ? `${dir}test_${stem(path).replace(/-/g, '_')}.py` : `${dir}${stem(path)}${suffix}` }));
}

/** Why a module cannot get a test-only brief, or null: it must be small, export something and run without a browser. */
export function moduleProblem(text = '') {
    const n = text.split('\n').length;
    if (n < 20 || n > 250) return `${n} lines (20 to 250 allowed)`;
    if (!/^export (?:async )?(?:function|const|class)\b|\bmodule\.exports\b|^def \w/m.test(text)) return 'exports nothing testable';
    if (/\b(?:document|window|localStorage|process\.exit|spawn\w*|execSync)\b|from ['"](?:react|next)/.test(text)) return 'needs a browser, a framework or a process';
    return sensitiveTerm(text) ? `sensitive ("${sensitiveTerm(text)}")` : null;
}

/** The drafter's answer: { title, why, edits: [{ file, find, replace }], tests }. */
export function parseDraft(text = '', contents = {}) {
    // A new file has an empty FIND, with or without a blank line in it.
    const src = repairBlocks(String(text).replace(/\r\n/g, '\n'), contents).replace(/^(<{5,} FIND)\n(={5,})$/gm, '$1\n\n$2');
    const edits = [];
    // One block per match: neither part may run across another block's FIND/REPLACE marker or FILE header,
    // so a malformed block is dropped without swallowing the valid one after it.
    const part = '((?:(?!^<{5,} FIND|^>{5,} REPLACE|^\\W*FILE\\W*:)[\\s\\S])*?)';
    const re = new RegExp(`^\\W*FILE\\W*:\\**[ \\t]*\`?([^\\s\`*]+)\`?\\**[ \\t]*\\n(?:(?:\`\`\`|~~~)\\w*\\n)?<{5,} FIND\\n${part}\\n={5,}\\n${part}\\n?>{5,} REPLACE`, 'gm');
    for (const m of src.matchAll(re)) edits.push({ file: m[1], find: m[2], replace: m[3] });
    const tail = src.split(/^\W*TESTS\W*:\**[ \t]*$/m)[1] || '';
    const tests = tail.split('\n').map((l) => l.trim()).filter((l) => /^[-*] \S/.test(l)).map((l) => `- ${l.slice(2)}`);
    // A block whose markers are off is dropped above. Filing the rest would be half a change.
    const unread = Math.max((src.match(/^\W*FILE\W*:/gm) || []).length, (src.match(/^<{5,} FIND/gm) || []).length) - edits.length;
    return { title: tidyTitle(field(src, 'TITLE')), why: field(src, 'WHY'), edits, tests, ...(unread > 0 ? { unread } : {}) };
}
