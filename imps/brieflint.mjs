#!/usr/bin/env node
// Lint a brief before it is posted as an issue comment, the way the dispatcher will read it.
//   node brieflint.mjs <brief.md ...> [--code-dir ~/code]
// Exits 1 on any problem. Warnings (new files, size advice) and `~` advice (the measured brief score) do not fail the run.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BRIEF_MARK, briefFromComments, parseBrief, parseDepends, isDeniedPath, dockerGitProblem, briefProblem } from './lib.mjs';
import { exactSteps, retypedSteps } from './apply-lane.mjs';
import { fitCommand } from './groom/groom-profile.mjs';

// The root and config/ files that decide how a repo installs and where its vitest config is (groom-profile.mjs reads them).
const SHAPE_FILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock',
    ...['', 'config/'].flatMap((d) => ['vitest', 'vite'].flatMap((n) => ['ts', 'mts', 'js', 'mjs'].map((e) => `${d}${n}.config.${e}`)))];

// A brief that spells out N lines of code leads to a diff of about 2.5x that once the tests and
// wiring are written (vigil#359: 56 inline lines, 136-line diff; fire#335: 107 lines, 160-line diff).
export const SIZE_FACTOR = 2.5;

// A hedged target ("or equivalent") makes the imp search for the real one until the no-edit watchdog stops it (fire#547, fire#679).
export const HEDGED_TARGET = /\bor equivalent\b|\bor similar\b|\bor whichever\b|\bor wherever\b|\bor the like\b/i;

// A body that describes moving code between files but lacks move: true in front matter
// counts every moved line twice against maxLines (kryptos#488).
export const MOVE_WORDS = /\b(?:move|moves|moving|relocate|extract)\b[^\n]{0,80}\b(?:into|to|out of)\b/i;

// A lint command that scans the whole repo: `npm run lint`, `eslint .`, `ruff check .`. The gate runs it on every change, so any
// error in a file outside allow: fails the run and no imp can fix it (motor-pool#149). Scanned as tokens per shell segment, not
// one regex, so the check stays linear on any input (CodeQL js/redos) and `.` cannot hide behind options or a chained command.
export const LINTS_A_FILE = /^[\w./-]+\.(?:m?[jt]sx?|py)$/;
export function lintsWholeRepo(cmd) {
    for (const seg of String(cmd || '').split(/&&|\|\||[;|&\n]/)) {
        const t = seg.replace(/[\\"']/g, ' ').trim().split(/\s+/);
        const npm = t.findIndex((x, i) => x === 'npm' && t[i + 1] === 'run' && t[i + 2] === 'lint');
        if (npm >= 0 && !t.slice(npm + 3).some((x) => LINTS_A_FILE.test(x))) return true;
        const tool = t.findIndex((x, i) => /(?:^|\/)eslint$/.test(x) || (x === 'ruff' && t[i + 1] === 'check'));
        if (tool >= 0 && t.slice(tool + 1).some((x) => x === '.' || x === './')) return true;
    }
    return false;
}

/**
 * Accept the standalone brief file or the marker-first comment as posted to GitHub.
 * Match the documented optional outer fence, but reject nested or malformed
 * fences before a truncated brief can pass preflight.
 */
export function extractBriefInput(text) {
    const input = String(text);
    const trimmed = input.trimStart();
    if (!trimmed.startsWith(BRIEF_MARK)) return { brief: input, error: null };

    const commentBody = trimmed.slice(BRIEF_MARK.length).replace(/\r\n/g, '\n');
    // A short prose intro may sit before the outer fence, as groom-promote posts it
    // ("Groomed brief, auto-promoted …"); briefFromComments takes the fenced block too.
    // An intro that already holds front matter is a raw brief with an inner fence.
    const opening = commentBody.match(/^(?:\s*|[\s\S]*?\n)```(?:markdown|md)?\n/);
    const intro = opening ? opening[0].slice(0, opening[0].lastIndexOf('```')) : '';
    if (opening && !/^---\s*$/m.test(intro)) {
        const closingIndex = commentBody.lastIndexOf('\n```');
        if (closingIndex < opening[0].length) return { brief: '', error: 'unclosed outer fence' };
        const inner = commentBody.slice(opening[0].length, closingIndex);
        const trailing = commentBody.slice(closingIndex + 4).trim();
        if (trailing) return { brief: '', error: 'content after outer fence' };
        if (/```/.test(inner)) {
            return { brief: '', error: 'nested triple fence inside outer marker-first fence; use ~~~ for inner code' };
        }
        return { brief: inner.trim() + '\n', error: null };
    }
    if (/^\s*```/.test(commentBody)) return { brief: '', error: 'unsupported or unclosed outer fence' };
    if (/```/.test(commentBody)) {
        return { brief: '', error: 'raw marker-first brief contains a triple fence; use ~~~ for inner code or wrap the whole brief' };
    }
    return { brief: commentBody.trim() + '\n', error: null };
}

export function codeLines(body) {
    let inside = false;
    let n = 0;
    for (const line of body.split(/\r?\n/)) {
        if (/^~~~/.test(line)) inside = !inside;
        else if (inside) n++;
    }
    return n;
}

// Four brief features that predicted whether a paid-route Nemotron run opened a PR, measured on 282
// single-model runs 2026-11-17..12-01 (imps/docs/archive/FAILURE-STUDY-2026-12-01.md). PR rate by how many hold:
// 1 → 14%, 2 → 30%, 3 → 54%, 4 → 77% (in-sample; re-measure). Advisory: they become warnings, never problems.
export const BRIEF_SCORE_RATES = { 0: 0, 1: 14, 2: 30, 3: 54, 4: 77 };
const FULL_SUITE = /\bnpm (?:run )?test\b(?!\s+--\s+\S+\.(?:test|spec)\.)|\bnpm run build\b|\bplaywright\b|\bnpx vitest run\s*(?:&&|"|'|$)|\bpytest\s*(?:&&|"|'|$)/;

/** Score a parsed brief on the four measured features; returns { score, rate, warnings }. */
export function briefScore(meta = {}, body = '') {
    const warnings = [];
    const allow = String(meta.allow || '').split(',').map((x) => x.trim()).filter(Boolean);
    const dirs = allow.filter((p) => p.endsWith('/'));
    if (dirs.length) warnings.push(`allow: names a directory (${dirs.join(', ')}); briefs with a directory prefix opened a PR 14% of the time vs 54% with exact files. List the files`);
    if (FULL_SUITE.test(String(meta.test || ''))) warnings.push('test: runs a whole suite, build or Playwright; those briefs opened a PR 26% of the time vs 57% for one focused test file. Run the one test file that proves the fix (CI runs the rest)');
    const max = Number(meta.maxLines);
    if (max > 150) warnings.push(`maxLines ${max}: briefs over 150 opened a PR 28% of the time vs 74% at 80 or less. Split the issue or narrow the change`);
    const fix = (String(body).match(/## The fix([\s\S]*?)(?=\n## |$)/) || [])[1] || '';
    const namesFile = /`[\w./-]+\.\w{1,5}`/.test(fix);
    const hasCode = /^~~~/m.test(fix);
    if (!namesFile && !hasCode) warnings.push('## The fix names no file in backticks and shows no code; briefs that did opened a PR 63% of the time vs 36%. Name `path/file.ext`, the function, and the exact change (a ~~~ snippet helps most: 79%)');
    const score = [!dirs.length, !FULL_SUITE.test(String(meta.test || '')), !(max > 150), namesFile || hasCode].filter(Boolean).length;
    return { score, rate: BRIEF_SCORE_RATES[score], warnings };
}

/** @param exists (path) => boolean, whether the path is on origin/main (omit to skip path checks) */
/** @param read (path) => string|null, file text from origin/main (omit to skip file content checks) */
export function lintBrief(text, { exists, read } = {}) {
    const problems = [];
    const warnings = [];
    const extracted = extractBriefInput(text);
    if (extracted.error) return { meta: {}, problems: [extracted.error], warnings: [] };
    const { meta, body } = parseBrief(extracted.brief);
    for (const k of ['repo', 'issue', 'test', 'maxLines', 'allow']) if (!meta[k]) problems.push(`missing front matter: ${k}`);
    for (const k of ['allow', 'maxLines', 'repo', 'issue']) if (/\s#\s/.test(meta[k] || '')) problems.push(`trailing # comment in ${k}`);
    const dockerGit = dockerGitProblem(meta);
    if (dockerGit) problems.push(dockerGit);
    // test: and lint: must be docker commands (the runner host cannot be assumed to have node/npm)
    for (const k of ['test', 'lint']) {
        const v = (meta[k] || '').trim();
        if (v && !v.startsWith('docker ')) {
            problems.push(`${k}: must be a docker command: the gate runs it on the runner host, which cannot be assumed to have node or npm`);
        }
    }
    if (lintsWholeRepo(meta.lint)) {
        problems.push('lint: lints the whole repo; any error outside allow: fails the gate and no imp can fix it. Pass the changed files (for example `npx eslint --config config/eslint.config.mjs app/lib/a.js tests/a.test.mjs`)');
    }
    // The dispatcher's own structural check (no test, bad mode, no named file): fail here, before an attempt is spent.
    const structural = meta.test ? briefProblem(extracted.brief) : null;
    if (structural) problems.push(structural);
    const fixText = (body.match(/## The fix([\s\S]*?)(?=\n## |$)/) || [])[1] || '';
    const hedge = fixText.match(HEDGED_TARGET);
    if (hedge) problems.push(`## The fix hedges its target ("${hedge[0]}"): name the exact file and function; the imp searches for the real one until the no-edit watchdog stops it`);
    const retyped = retypedSteps(body);
    if (retyped.length) warnings.push(`step ${retyped.join(', ')} shows code in a form the runner cannot apply, so a model retypes it. Write "N. In \`file\`, find:" ~~~ block "and replace it with:" ~~~ block, or "N. Create \`file\` with exactly this content:" ~~~ block, then check with prove-brief.mjs`);
    const max = Number(meta.maxLines);
    if (meta.maxLines && !(max >= 20)) problems.push(`maxLines ${meta.maxLines} is not a number >= 20`);
    if (/^```/m.test(body)) problems.push('nested ``` fence in the body (use ~~~)');
    const posted = briefFromComments([{ author: { login: 'nitsuah' }, body: `${BRIEF_MARK}\n\`\`\`markdown\n${extracted.brief.trim()}\n\`\`\`` }]);
    if (!posted || parseBrief(posted).body.trim() !== body.trim()) problems.push('briefFromComments does not return the whole brief');
    if (!meta.depends && /depends on|has not merged|not merged yet|must be merged|after #\d+ (?:is )?merged|child \d of \d/i.test(body)) {
        warnings.push('the body mentions a dependency but the front matter has no `depends:` line (e.g. `depends: #318`); without it the dispatcher can run this issue before its dependency has merged');
    }
    // Only move: true (case-insensitive) enables moved-line accounting in the runner and gate.
    // move: false, move: yes, etc. do not enable it. This matches the runner check (imp.mjs:526).
    const moveEnabled = /^true$/i.test(String(meta.move || '').trim());
    if (!moveEnabled && MOVE_WORDS.test(body)) warnings.push('the body describes moving code between files but the front matter has no move: true; without it the gate counts every moved line twice against maxLines (~2N for N moved lines, kryptos#488). A large move should be split into pieces of 80 lines or fewer. Add move: true and maxMovedLines:');
    // The gate matches `allow` with startsWith on repo-relative paths and always denies some paths (friction #29: a brief that
    // named .env.example could never pass). Catch both before an attempt is spent.
    for (const p of (meta.allow || '').split(',').map((x) => x.trim()).filter(Boolean)) {
        if (/^\.\/|^\/|^[A-Za-z]:|\\/.test(p)) problems.push(`allow entry must be a repo-relative POSIX prefix without ./, a leading / or backslashes: ${p}`);
        else if (/[*?{}[\]]/.test(p.replace(LITERAL_BRACKET_SEGMENT, '$1'))) problems.push(`allow entry is a glob but the gate matches plain path prefixes (use a directory prefix or exact file): ${p}`);
        else if (isDeniedPath(p)) problems.push(`allow entry is always denied by the gate (.github/, .env*, secrets/, lockfiles, CODEOWNERS, imps/defaults.mjs): ${p}`);
    }
    if (meta.depends && !/^(none|n\/a|-|\[\s*\])\s*(;|$)/i.test(meta.depends.trim()) && !parseDepends(meta.depends, meta.repo || '').length) problems.push(`depends: has no parseable reference (start with #N or repo#N, no quotes; notes go after a ;): ${meta.depends}`);
    const code = codeLines(body);
    if (max >= 20 && code * SIZE_FACTOR > max) warnings.push(`${code} inline code lines but maxLines ${max}; expect a diff near ${Math.round(code * SIZE_FACTOR)}. Suggest maxLines: ${Math.ceil((code * SIZE_FACTOR) / 10) * 10}, or split the issue`);
    // skyview#349, ats-fill#393: semgrep is a Python tool, so `npx semgrep` fails before it runs.
    for (const k of ['test', 'lint']) if (/\bnpx (?:--yes |-y )?semgrep\b/.test(meta[k] || '')) problems.push(`${k}: semgrep is not an npm program; run it from the semgrep/semgrep image`);
    if (exists) {
        const created = new Set(exactSteps(body).creates.map((c) => c.file)); // the brief itself writes these, tests included
        // farm-3j#551-#565 (`npm ci` in a pnpm repo) and darkmoon#642 (vitest without config/) failed on the base every time.
        const tree = SHAPE_FILES.filter(exists);
        for (const k of ['test', 'lint']) {
            const fitted = fitCommand(meta[k] || '', tree);
            if (fitted !== (meta[k] || '')) problems.push(`${k}: will not run in this repo (package manager or vitest config); use: ${fitted}`);
        }
        for (const p of (meta.allow || '').split(',').map((s) => s.trim()).filter(Boolean)) if (!exists(p)) warnings.push(`allow path not on origin/main (new file?): ${p}`);
        for (const m of (meta.test || '').matchAll(/--config\s+(\S+)/g)) if (!exists(m[1])) problems.push(`test config not on origin/main: ${m[1]}`);
        // Test files explicitly named in the test command must exist on origin/main;
        // a command like "vitest run tests/new.test.mjs" fails on the unchanged base if the file doesn't exist.
        // Same argv rules as the vitest include check below: a flag without = may take the next token as its value
        // (-t name, --config x, -c x), so that token is skipped; a bare name (no /) is a substring filter, so only warn.
        const toks = String(meta.test || '').replace(/["']/g, ' ').split(/\s+|&&|\|\||[;|\x60]/).filter(Boolean);
        for (let i = 0; i < toks.length; i++) {
            let checkPath = null;
            if (toks[i].startsWith('-')) { if (!toks[i].includes('=') && toks[i + 1] && !toks[i + 1].startsWith('-')) i++; continue; }
            const f = toks[i].replace(/^\.\//, ""); // strip leading ./
            const isJsTsTest = /^[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f);
            const isPyTest = /^[\w./-]*test_[\w/-]+\.py$/.test(f) || /^[\w./-]+_test\.py$/.test(f);
            if (!(isJsTsTest || isPyTest) || exists(f) || created.has(f)) continue;
            if (f.includes('/')) problems.push('test file not on origin/main: ' + f);
            else warnings.push('test file not on origin/main (bare name is a substring filter; check it matches a path): ' + f);
        }
        // Any other file-like argument in the test command (go, rust, java, etc.) that doesn't exist
        // on origin/main will cause the test to fail on the unchanged base (felguard brief-broken).
        for (let i = 0; i < toks.length; i++) {
            let checkPath = null;
            if (toks[i].startsWith('-')) { 
                if (!toks[i].includes('=') && toks[i + 1] && !toks[i + 1].startsWith('-')) i++; 
                // Check flag value after = for test file patterns (e.g., -Dtest=NewTest.java, --config=missing.ini)
                const eqIdx = toks[i].indexOf('=');
                if (eqIdx >= 0) {
                    const flagVal = toks[i].slice(eqIdx + 1).replace(/^\.\//, '');
                    const isGoTest = /^[\w./-]+_test\.go$/.test(flagVal);
                    const isRustTest = /^[\w./-]+_test\.rs$/.test(flagVal);
                    const isJavaTest = /^[\w./-]+Test\.java$/.test(flagVal);
                    if (isGoTest || isRustTest || isJavaTest) {
                        if (exists(flagVal)) continue; // known test file that exists - skip
                        checkPath = flagVal; // known test file that doesn't exist - fall through to check
                    } else {
                        // Other flag values that look like paths (e.g., --config=missing.ini) - check them
                        if (!flagVal.includes('/') && !/\.[a-z0-9]+$/i.test(flagVal)) continue;
                        checkPath = flagVal; // path-like flag value - fall through to check
                    }
                } else {
                    continue; // flag without = - skip
                }
            }
            const f = (checkPath !== null) ? checkPath : toks[i].replace(/^\.\//, ""); // strip leading ./
            // If checkPath was set from a flag value, go straight to existence check
            if (checkPath !== null) {
                if ((f.includes('/') || /\.[a-z0-9]+$/i.test(f)) && !exists(f)) {
                    warnings.push(`test command references path not on origin/main (will fail on unchanged base): ${f}`);
                }
                continue;
            }
            // Otherwise skip tokens already handled above (test files for any language) ONLY if they exist
            const isJsTsTest = /^[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f);
            const isPyTest = /^[\w./-]*test_[\w/-]+\.py$/.test(f) || /^[\w./-]+_test\.py$/.test(f);
            const isGoTest = /^[\w./-]+_test\.go$/.test(f);
            const isRustTest = /^[\w./-]+_test\.rs$/.test(f);
            const isJavaTest = /^[\w./-]+Test\.java$/.test(f);
            // Skip JS/TS and Python test files - handled by first loop (in exists block)
            if (isJsTsTest || isPyTest) continue;
            const isKnownTestFile = isGoTest || isRustTest || isJavaTest;
            if (isKnownTestFile) {
                if (exists(f)) continue;
                // fall through to warn
            } else {
                // Check other path-like arguments (config files, etc.)
                if (!f.includes('/') && !/\.[a-z0-9]+$/i.test(f)) continue;
                // fall through to warn if it doesn't exist
            }
            // Looks like a path (has / or .ext) and doesn't exist
            if ((f.includes('/') || /\.[a-z0-9]+$/i.test(f)) && !exists(f)) {
                warnings.push(`test command references path not on origin/main (will fail on unchanged base): ${f}`);
            }
        }
    }
    if (read) {
        const testCmd = String(meta.test || '');
        // --config or vitest's -c alias (only after "vitest run", so sh -c wrappers don't count) means a custom config: skip.
        // The vitest args end at the closing quote of an sh -c "..." wrapper (if vitest sits inside one) or the first shell
        // separator, so a later "&& sh -c ..." or "&& node --test x.test.mjs" isn't read as vitest's. Any quote left inside
        // the args (a quoted path or '-c' flag) makes vitest's argv ambiguous, so the check is skipped.
        const vi = testCmd.indexOf('vitest run');
        const before = vi < 0 ? '' : testCmd.slice(0, vi);
        const wrap = (before.split('"').length - 1) % 2 ? '"' : (before.split("'").length - 1) % 2 ? "'" : '';
        let rest = vi < 0 ? '' : testCmd.slice(vi + 10);
        if (wrap && rest.includes(wrap)) rest = rest.slice(0, rest.indexOf(wrap));
        const vitestArgs = rest.split(/&&|\|\||[;|`]/)[0];
        // A backslash anywhere (escaped wrapper quotes like \"-c\") also makes the argv ambiguous: skip.
        if (vi >= 0 && !/["']/.test(vitestArgs) && !testCmd.includes('\\') && !testCmd.includes('--config') && !/(?:^|\s)-c(?:=|\s)/.test(vitestArgs)) {
            // Only positional args are file filters. A flag without = may take the next token as its value (-t name,
            // --reporter x), so that token is skipped too: missing a check beats rejecting a test-name pattern.
            const fileArgs = [];
            const toks = vitestArgs.trim().split(/\s+/).filter(Boolean);
            for (let i = 0; i < toks.length; i++) {
                if (toks[i].startsWith('-')) { if (!toks[i].includes('=') && toks[i + 1] && !toks[i + 1].startsWith('-')) i++; continue; }
                if (/^[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(toks[i])) fileArgs.push(toks[i]);
            }
            // Resolve the working directory from the command (cd <dir> && ... or cd <dir>; ...)
            let workdir = '';
            const cdMatch = testCmd.match(/cd\s+("[^"]*"|'[^']*'|[^\s&|;]+)\s*(?:&&|;)/);
            if (cdMatch) workdir = cdMatch[1].replace(/^(["'])(.*)\1$/, '$2');
            // Vitest prefers vitest.config.* over vite.config.*, whatever the extension: names first, then extensions.
            const configPaths = ['vitest.config', 'vite.config'].flatMap((name) => ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map((ext) => `${name}.${ext}`));
            let includeGlobs = [];
            for (const cp of configPaths) {
                const cfg = read(workdir ? posix.join(workdir, cp) : cp); // a repo path for git: / on Windows too
                if (!cfg) continue;
                includeGlobs = testIncludeGlobs(cfg);
                break;
            }
            // Extglobs (?(a|b), *(..), +(..), @(..), !(..)) and backslash escapes are beyond the hand-rolled matcher: skip rather than misjudge.
            if (includeGlobs.length && !includeGlobs.some((g) => /[?*+@!]\(|\\/.test(g))) {
                const matchers = includeGlobs.map(globToRegExp);
                for (const f of fileArgs) {
                    if (matchers.some((m) => m.test(f))) continue;
                    // Vitest args are substring filters: a bare file name (no /) may still select a collected file
                    // deeper in the tree, so only a path-like arg that no include glob matches is a hard problem.
                    const msg = `test path not collected by vitest include (${includeGlobs.join(', ')}): ${f}`;
                    if (f.includes('/')) problems.push(msg);
                    else warnings.push(`${msg} (bare file name is a substring filter; check it matches a collected path)`);
                }
            }
        }
    }
    // Measured-risk advice is kept apart from warnings: it never fails a run and callers opt in to showing it.
    const scored = briefScore(meta, body);
    return { meta, problems, warnings, advice: scored.warnings, score: scored.score, scoreRate: scored.rate };
}

/** Next.js route folders and files ([id], [...slug], [[...slug]]) are literal names that the gate's startsWith matches as-is.
 * Only a bracketed identifier that opens a path segment counts, so ranges like src/[a-z].ts stay globs (src/[ab].ts reads as literal);
 * [[id]] and other unpaired forms stay globs. */
export const LITERAL_BRACKET_SEGMENT = /(^|\/)(?:\[\[\.\.\.[A-Za-z_$][\w$]*\]\]|\[\.\.\.[A-Za-z_$][\w$]*\]|\[[A-Za-z_$][\w$]*\])(?=\/|\.|$)/g;

/** The string globs in a vitest config's `test.include` array, ignoring nested blocks such as `test.coverage.include`.
 * Returns [] when there is no `test: { ... include: [...] }` (vitest's defaults then collect everything) or the array holds
 * anything but string literals (spreads, variables), since a partial list would wrongly reject collected paths. */
export function testIncludeGlobs(cfg) {
    // One left-to-right pass: drop comments and mask string literals, so commented-out entries vanish and braces or
    // brackets inside globs ({test,spec}, [a-c]) never count as structure.
    const strs = [];
    const masked = String(cfg).replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (lit) => (lit[0] === '/' ? ' ' : '"\u0001' + (strs.push(lit.slice(1, -1)) - 1) + '\u0001"'));
    // More than one test: { ... } block (e.g. shared defaults beside the exported config) can't be told apart safely: skip.
    if ((masked.match(/\btest\s*:\s*\{/g) || []).length > 1) return [];
    const t = /\btest\s*:\s*\{/.exec(masked);
    if (!t) return [];
    // Only a test block inside an inline exported object (export default { ... }, defineConfig({ ... }) or module.exports = { ... })
    // is trusted. A block declared elsewhere, or any spread in the file (which can replace test), skips the check rather
    // than reject paths vitest's own defaults would collect.
    if (masked.includes('...')) return [];
    const ex = /\b(?:export\s+default|module\.exports\s*=)\s*(?:defineConfig\s*\(\s*)?\{/.exec(masked);
    if (!ex || t.index < ex.index) return [];
    // test must be a top-level property of that object (depth 1); a nested one (define: { defaults: { test } }) isn't vitest's.
    let depth = 0, close = -1, tDepth = -1;
    for (let i = ex.index + ex[0].length - 1; i < masked.length; i++) {
        if (i === t.index) tDepth = depth;
        if (masked[i] === '{') depth++;
        else if (masked[i] === '}' && --depth === 0) { close = i; break; }
    }
    if (close < 0 || t.index > close || tDepth !== 1) return [];
    let body = masked.slice(t.index + t[0].length);
    // Drop nested {...} blocks inside test (coverage, typecheck, ...), innermost first, then cut at test's closing brace.
    for (let prev = ''; prev !== body; ) { prev = body; body = body.replace(/\{[^{}]*\}/g, ''); }
    const end = body.indexOf('}');
    const level = end < 0 ? body : body.slice(0, end);
    const m = /\binclude\s*:\s*\[([^\]]*)\]/.exec(level);
    // A spread at test level (...overrides) may replace include, so the literal array isn't authoritative: skip.
    if (!m || level.includes('...')) return [];
    // Only a plain list of string literals is fully understood; a spread (...unit) or expression means unknown, so skip the check.
    if (m[1].replace(/"\u0001\d+\u0001"/g, '').replace(/[\s,]/g, '')) return [];
    return [...m[1].matchAll(/"\u0001(\d+)\u0001"/g)].map((x) => strs[Number(x[1])]);
}

/** Compile a vitest include glob into a matcher with .test(path). Hand-rolled instead of new RegExp(input) so a config glob
 * can't cause ReDoS (Semgrep detect-non-literal-regexp). Supports **, *, ? and {a,b} alternatives (nested braces expand inside-out). */
export function globToRegExp(glob) {
    const alts = expandBraces(String(glob).replace(/\*{3,}/g, '**'));
    return { test: (p) => alts.some((g) => globSegs(g.split('/'), String(p).split('/'))) };
}

function expandBraces(g) {
    const m = /\{([^{}]*)\}/.exec(g);
    if (!m) return [g];
    return m[1].split(',').flatMap((a) => expandBraces(g.slice(0, m.index) + a + g.slice(m.index + m[0].length)));
}

// Memoized on (glob index, path index) so several ** segments stay O(globs x paths), never exponential.
function globSegs(gs, ps, gi = 0, pi = 0, memo = new Map()) {
    const key = gi * (ps.length + 1) + pi;
    if (memo.has(key)) return memo.get(key);
    let ok;
    if (gi === gs.length) ok = pi === ps.length;
    else if (gs[gi] === '**') ok = globSegs(gs, ps, gi + 1, pi, memo) || (pi < ps.length && globSegs(gs, ps, gi, pi + 1, memo));
    else ok = pi < ps.length && segMatch(gs[gi], 0, ps[pi], 0) && globSegs(gs, ps, gi + 1, pi + 1, memo);
    memo.set(key, ok);
    return ok;
}

function segMatch(g, i, s, j) {
    for (; i < g.length; i++, j++) {
        if (g[i] === '*') {
            for (let k = j; k <= s.length; k++) if (segMatch(g, i + 1, s, k)) return true;
            return false;
        }
        if (j >= s.length) return false;
        if (g[i] === '[') {
            const close = g.indexOf(']', i + 2);
            if (close > 0) {
                const neg = g[i + 1] === '!' || g[i + 1] === '^';
                const set = g.slice(i + (neg ? 2 : 1), close);
                let hit = false;
                for (let k = 0; k < set.length; k++) {
                    if (set[k + 1] === '-' && k + 2 < set.length) { if (s[j] >= set[k] && s[j] <= set[k + 2]) hit = true; k += 2; }
                    else if (set[k] === s[j]) hit = true;
                }
                if (hit === neg) return false;
                i = close;
                continue;
            }
        }
        if (g[i] !== '?' && g[i] !== s[j]) return false;
    }
    return j === s.length;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    const args = process.argv.slice(2);
    const i = args.indexOf('--code-dir');
    const codeDir = i >= 0 ? args.splice(i, 2)[1] : join(homedir(), 'code');
    let bad = 0;
    for (const file of args) {
        const text = readFileSync(file, 'utf8');
        const repo = parseBrief(text).meta.repo;
        const exists = repo ? (p) => spawnSync('git', ['-C', join(codeDir, repo), 'cat-file', '-e', `origin/main:${p.replace(/\/$/, '')}`], { windowsHide: true }).status === 0 : undefined;
        const read = repo ? (p) => {
            const r = spawnSync('git', ['-C', join(codeDir, repo), 'show', `origin/main:${p}`], { windowsHide: true, encoding: 'utf8' });
            return r.status === 0 ? r.stdout : null;
        } : undefined;
        const r = lintBrief(text, { exists, read });
        console.log(`${r.problems.length ? 'FAIL' : 'ok  '} ${file}${r.score != null ? `  (brief score ${r.score}/4: ~${r.scoreRate}% of such briefs opened a PR)` : ''}`);
        for (const p of r.problems) console.log(`  - ${p}`);
        for (const w of r.warnings) console.log(`  ! ${w}`);
        for (const a of r.advice || []) console.log(`  ~ ${a}`);
        bad += r.problems.length;
    }
    process.exit(bad ? 1 : 0);
}
