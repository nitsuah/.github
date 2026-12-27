// Brief parsing and validation: front matter, required fields, unrunnable test commands, lint/format and depends.
// Pure.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.
import { uncoveredNewFile } from './brief-cover.mjs';
import { DEFAULTS } from './defaults.mjs';
import { exitHint } from './diagnostics.mjs';
import { isDeniedPath } from './gate.mjs';

// A brief is markdown with an optional `---` front matter of `key: value`
// lines (repo, issue, test, maxLines, allow). Returns { meta, body }.
export function parseBrief(text) {
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!m) return { meta: {}, body: text };
    const meta = {};
    for (const line of m[1].split(/\r?\n/)) {
        const kv = line.match(/^(\w+):\s*(.*)$/);
        if (kv) meta[kv[1]] = kv[2].trim();
    }
    // `allow: ["a.js", "b.js"]` (a YAML flow list) means `allow: a.js, b.js`. Every consumer splits on
    // commas, so a raw `[".github/x"` entry slipped past the denied-path check and the scope revert.
    const flow = typeof meta.allow === 'string' && meta.allow.match(/^\[(.*)\]$/);
    if (flow) {
        const items = flowItems(flow[1]);
        const scopes = (items || []).filter(Boolean);
        // Malformed quoting, a quoted path holding a comma (no comma-list form), or an empty list (reads as "no scope").
        if (!items) meta.allowInvalid = 'Brief `allow:` list has malformed or escaped quoting; write plain paths, optionally in matching quotes.';
        else if (scopes.some((x) => x.includes(','))) meta.allowInvalid = 'Brief `allow:` has a quoted entry containing a comma, which the kit cannot scope; list paths without commas.';
        else if (!scopes.length) meta.allowInvalid = 'Brief `allow: []` is empty, which would remove the scope check; list the files to change or drop the line.';
        else if (!flow[1].includes('"') && !flow[1].includes("'") && !flow[1].includes(',') && /^(\.\.\.)?[A-Za-z0-9_-]+$/.test(flow[1].trim())) {
            meta.allowInvalid = 'Brief `allow: [' + flow[1].trim() + ']` is ambiguous: a one-item list or a literal bracketed route segment. Write the full file path (e.g. app/[slug]/page.tsx) or quote the item ("slug").';
        }
        else meta.allow = scopes.join(', ');
    }
    return { meta, body: text.slice(m[0].length) };
}

/** Entries of a YAML flow list body (between the brackets), trimmed; null when quoting is malformed or escaped. */
function flowItems(raw) {
    const items = [];
    let i = 0;
    const ws = () => { while (raw[i] === ' ' || raw[i] === '\t') i++; };
    while (i < raw.length) {
        ws();
        let item;
        if (raw[i] === '"' || raw[i] === "'") {
            const end = raw.indexOf(raw[i], i + 1);
            if (end < 0) return null;
            item = raw.slice(i + 1, end);
            if (item.includes('\\')) return null;
            i = end + 1;
            ws();
            if (i < raw.length && raw[i] !== ',') return null;
        } else {
            const end = raw.indexOf(',', i);
            item = raw.slice(i, end < 0 ? raw.length : end);
            if (/['"]/.test(item)) return null;
            i = end < 0 ? raw.length : end;
        }
        i++; // past the comma
        items.push(item.trim());
    }
    return items;
}

/**
 * A brief's `repo:` as a bare repo name. Brief writers often put the full slug
 * (`nitsuah/fire`); that names the same repo, so it is accepted instead of
 * failing the issue (vhs#180, fire#483 on 2026-11-19). Any other owner stays
 * as written, so it still fails the match.
 */
export function briefRepoName(repo, owner = DEFAULTS.owner) {
    const s = String(repo ?? '').trim();
    const i = s.indexOf('/');
    return i > 0 && s.slice(0, i).toLowerCase() === String(owner).toLowerCase() ? s.slice(i + 1) : s;
}

/**
 * Checks whether a brief's repo field matches the target repository.
 * Accepts a bare name or an Owner/name slug whose owner matches the target.
 * @param {string} providedRepo - The repo value from the brief front matter
 * @param {string} expectedRepo - The target repository slug
 * @returns {boolean} True if the provided repo matches the target.
 */
function briefRepoMatchesTarget(providedRepo, expectedRepo) {
    const provided = String(providedRepo ?? '').trim().split('/');
    const expected = String(expectedRepo ?? '').trim().split('/');
    if (provided.length < 1 || provided.length > 2 || expected.length < 1 || expected.length > 2) return false;

    const providedName = provided.at(-1);
    const expectedName = expected.at(-1);
    if (!providedName || !expectedName || providedName.toLowerCase() !== expectedName.toLowerCase()) return false;

    // A bare name inherits the target owner. An explicit owner must match it;
    // the default-owner shorthand remains compatible with legacy queue refs.
    const targetOwner = expected.length === 2 ? expected[0] : DEFAULTS.owner;
    if (provided.length === 2 && !provided[0]) return false;
    const providedOwner = provided.length === 2 ? provided[0] : '';
    return !providedOwner || providedOwner.toLowerCase() === targetOwner.toLowerCase();
}

/**
 * Validates that a brief's front matter has required `repo` and `issue`
 * fields matching the expected repository and issue number.
 * Returns an error string or null if valid.
 * @param {string} brief - The brief text
 * @param {string} expectedRepo - Expected repository slug (e.g., "fire")
 * @param {number|string} expectedIssue - Expected issue number
 * @returns {string|null} Error message or null if valid
 */
export function validateBriefMeta(brief, expectedRepo, expectedIssue) {
    const { meta } = parseBrief(brief);
    const targetRepo = String(expectedRepo).trim();
    const targetRepoName = targetRepo.split('/').at(-1);
    if (!meta.repo || String(meta.repo).trim() === '') {
        return 'Brief front matter is missing required `repo` field (e.g., `repo: ' + targetRepo + '`)';
    }
    if (!meta.issue || String(meta.issue).trim() === '') {
        return 'Brief front matter is missing required `issue` field (e.g., `issue: 166`)';
    }
    if (!briefRepoMatchesTarget(meta.repo, targetRepo)) {
        const example = targetRepo.includes('/') ? `${targetRepo} (or bare ${targetRepoName})` : targetRepo;
        return 'Brief repo (' + meta.repo + ') does not match the target repository (' + targetRepo + '); use repo: ' + example + '.';
    }
    if (String(meta.issue).trim() !== String(expectedIssue).trim()) {
        return 'Brief `issue` (' + meta.issue + ') does not match the target issue number (' + expectedIssue + ')';
    }
    return dockerGitProblem(meta) || allowProblem(meta) || briefProblem(brief);
}

// A concrete file the brief points at: a path with a directory, a bare file name with an extension
// (`foo.c`, `notes.txt`), or a well-known extensionless file. "e.g." and "i.e." are not files.
const NAMED_FILE = /[\w.@-]+\/[\w./@-]*\.\w{1,6}\b|(?<![\w.])(?!(?:e\.g|i\.e)\b)[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,7}\b|\b(?:Dockerfile|Containerfile|Makefile|Procfile|Gemfile|Rakefile|Justfile|Caddyfile|Vagrantfile|LICENSE|CODEOWNERS)\b/;

/**
 * Structural problems that make a brief unrunnable, whatever the model does.
 * Half of 2026-11-19's failures were briefs like these (vhs#180 had no
 * `test:`, ats-fill#176 was a review epic naming no file), and each burned a
 * model run to learn it. Returns an error string or null.
 */
export function briefProblem(brief) {
    const { meta, body } = parseBrief(String(brief || ''));
    if (!String(meta.test || '').trim()) {
        return 'Brief has no `test:` command. Every brief needs one: the gate runs it, and without it the run ends "tests not run".';
    }
    if (/__init__\.py/.test(String(meta.test))) {
        return 'Brief `test:` names an `__init__.py` file, and pytest collects no tests from it. Name a `test_*.py` file.';
    }
    if (meta.mode && !['agent', 'script'].includes(String(meta.mode).trim())) {
        return `Brief \`mode:\` must be \`agent\` (default) or \`script\`, not \`${meta.mode}\`.`;
    }
    if (String(meta.mode).trim() === 'script' && !String(meta.allow || '').trim()) {
        return 'A `mode: script` brief needs an `allow:` list: the runner commits only changed files inside it.';
    }
    if (!String(meta.allow || '').trim() && !NAMED_FILE.test(body)) {
        return 'Brief names no file to change (no `allow:` and no file path in the body). Reviews, audits and epics are not imp work: split out a concrete fix first.';
    }
    // Directories only, and no file named anywhere: the imp has to search for its target and
    // ends at the no-edit watchdog (2026-11-30: darkmoon#604-608 and vigil#611/612, all
    // `allow: src,tests` with a "## Goal" and no file). Name the file and function to change.
    // A leading ./ is normalized first, so ./TASKS.md is a tracking doc like TASKS.md. An exact
    // dotfile (.gitignore, .prettierrc) is a named file even though NAMED_FILE needs a stem.
    const DOTFILE = /(?:^|\/)\.[\w-][\w.-]*$/;
    const allowFiles = String(meta.allow || '').split(',').map((s) => s.trim().replace(/^(\.\/)+/, ''))
        .filter((p) => p && !p.endsWith('/') && (NAMED_FILE.test(p) || DOTFILE.test(p)) && !/^(docs\/)?(TASKS|CHANGELOG|ROADMAP)\.md$/i.test(p));
    if (String(meta.allow || '').trim() && !allowFiles.length && !NAMED_FILE.test(body)) {
        return 'Brief names no exact file: `allow:` lists only directories (or tracking docs) and the body names no file path. Name the file and the function or line to change (STANDARD "A brief": "## The fix"); a directory-only brief makes the imp search until the no-edit watchdog stops it.';
    }
    const untested = process.env.IMPS_BRIEF_COVER !== '0' && uncoveredNewFile(meta, body);
    if (untested) return `Brief creates \`${untested}\`, but its \`test:\` does not name it and \`allow:\` has no test file, so the gate would pass whatever is written. Add a test file to \`allow:\` and run it in \`test:\`.`;
    const ask = process.env.IMPS_BRIEF_GHREAD !== '0' && briefAsksGitHubRead(body);
    if (ask) return `Brief asks the imp to read GitHub items it cannot open ("${ask}"). Imps have no GitHub or web access; paste the evidence (reasons, records, comments) into the brief instead.`;
    return null;
}

// Readiness hold: briefs that send the imp to issues, PRs, comments or imp-run records. Imps have no gh or web, so
// these runs explore until the no-edit watchdog stops them (.github#511/#512/#517, Dec 2). Matched 20 of 517 past
// briefs, all RSI "sample issues' gate reasons" briefs; no false positives. Kill switch: IMPS_BRIEF_GHREAD=0.
const GH_READ = new RegExp([
    String.raw`<!--\s*imp-run\s*-->`,
    String.raw`\bsample (?:issues|items|runs)'?s?'? (?:gate reasons|records|comments|logs|threads)`,
    String.raw`\b(?:read(?!-)|open|fetch|check|look at|review|inspect|consult)\b[^.\n]{0,60}\b(?:issues?|pull requests?|PRs?|comments?|records?|threads?|gate reasons|run logs?|transcripts?)\b\s+(?:on|of|in|from|for)\s+(?:each (?:sample|issue|item|PR|run)|every (?:sample|issue|item)|the samples?\b|the sample (?:issues|items|runs)|[\w.-]*#\d+|https?://github\.com)`,
].join('|'), 'i');
/** The phrase that sends the imp to GitHub, or null. */
export function briefAsksGitHubRead(body = '') {
    const m = String(body).match(GH_READ);
    return m ? m[0].slice(0, 80) : null;
}

/**
 * A test command that cannot run at all, read from one run on the unchanged
 * base before any model is spent (vhs#178's `--update-snapshots <spec>` was
 * rejected by Playwright's argument parser; 2026-11-19). Only signatures that
 * mean "the command itself is wrong" count: an ordinary failing or missing
 * test is expected on a bug's base. Launcher errors come first and start a
 * line, so the phrases are anchored to a line start and read only from the
 * first lines of output; a failing test that prints one mid-output is not a
 * broken command. Docker build failures are specific enough to match anywhere.
 * Returns a short category (never the raw output, which can carry arguments
 * and is posted on the issue) or null.
 */
export const SIGNATURE_HEAD_LINES = 20;
export function brokenCommandSignature(status, output = '') {
    if (status === 0) return null;
    if (status === 127 || status === 126 || status === 125) return exitHint(status);
    const lines = String(output || '').split(/\r?\n/);
    const head = lines.slice(0, SIGNATURE_HEAD_LINES).join('\n');
    const all = lines.join('\n');
    const patterns = [
        [head, /^error: option '[^'\n]*' argument '[^'\n]*' is invalid/im, 'the test command passes an invalid option argument'],
        [head, /^(?:[\w./-]+: )?error: (?:unknown|invalid) option\b/im, 'the test command uses an unknown option'],
        [head, /^(?:[^\n:]+: )?(?:error: )?unrecognized (?:option|arguments?)\b/im, 'the test command uses an unrecognized option'],
        [head, /^npm (?:ERR!|error) Missing script:/im, 'the test command names an npm script that does not exist'],
        [head, /^'[^'\n]+' is not recognized as an internal or external command/im, 'the test command names a program that does not exist'],
        [head, /^[\w./-]+: (?:line \d+: )?[^\s:]+: command not found$/im, 'the test command names a program that does not exist'],
        // skyview#253 (2026-11-23): a Playwright test run in plain node:22 has no browsers, so the base never
        // passes and every imp attempt dies at the gate with "tests exit 1".
        [all, /^\s*(?:Error: )?browserType\.launch(?:PersistentContext)?: Executable doesn't exist at \S+/im, 'the test command runs Playwright without its browsers installed (use mcr.microsoft.com/playwright:<version>, or install them into the configured PLAYWRIGHT_BROWSERS_PATH)'],
        // kryptos#381 (2026-12-01): pytest could not load conftest.py for a missing package, so 9 attempts had no chance.
        // Only pytest's own exit 4: a failing test (exit 1) may print the same line from a nested pytest.
        [status === 4 ? all : '', /^ImportError while loading conftest /m, 'pytest cannot load conftest.py on the unchanged base (the test command does not install a package it imports)'],
        // osrs#104 (2026-12-26): the command installed the app's requirements but not pytest, and an imp spent 15 minutes on it.
        [all, /^\S*python[\d.]*: No module named (?:pytest|unittest|ruff)\s*$/im, 'the test command runs a Python tool it never installs'],
        // farm-3j#551-#565 (2026-12-25): `npm ci` in a pnpm repo. skyview#349, ats-fill#393: `npx semgrep`, which is not an npm program.
        [all, /^npm (?:ERR!|error) The `npm ci` command can only install with an existing package-lock/m, 'the test command runs `npm ci` but the repo has no package-lock.json (install with the package manager whose lockfile it has, e.g. `pnpm install --frozen-lockfile`)'],
        [all, /^npm (?:ERR!|error) could not determine executable to run\b/m, 'the test command runs `npx` on a package that provides no program'],
        [all, /^(?:#\d+ )?ERROR: failed to solve\b/im,'the docker build in the test command fails on the unchanged base'],
        [all, /^(?:ERROR: )?(?:unable to prepare context|failed to read dockerfile)\b/im, 'the docker build context or Dockerfile path is wrong'],
        [all, /^npm warn exec The following package was not found and will be installed: tsc@/im, 'the test command runs `npx tsc` but the repo does not depend on typescript, so npx fetched the unrelated `tsc` stub (add typescript as a dev dependency, or call the repo script that runs tsc)'],
        [all, /^(?:=+ )?no tests ran in [\d.]+s\b|^\s*(?:Error: )?No test files found\b/im, 'the test command selects no tests (point it at a test file that exists)'],
    ];
    for (const [text, re, why] of patterns) if (re.test(text)) return why;
    return null;
}

/**
 * A lint command that fails on the unchanged base in a file the brief may not
 * change: no imp can pass that lint, so the brief cannot pass (.github#560).
 * Reads `path:line` at the start of each output line; the first such file that
 * is not in `allow` decides. `allow` is an array of paths. Returns a reason, or null.
 */
export function lintBaseProblem({ status, allow = [], output = '' } = {}) {
    if (status === 0) return null;
    const allowed = new Set(allow);
    for (const line of String(output || '').split(/\r?\n/)) {
        const m = line.match(/^([\w./-]+\.(?:py|mjs|cjs|js|ts|tsx|jsx)):\d+/);
        if (m && !allowed.has(m[1])) return `lint fails on the unchanged base in ${m[1]}, which is not in allow:`;
    }
    return null;
}

/**
 * A `git` command inside a brief's `docker run` always fails in an imp
 * worktree: the worktree's `.git` file points at a host path the container
 * cannot see, so git exits 128 (fire#483's lint, 2026-11-19). Run git checks
 * such as `git diff --check` as their own host-side `format:` instead.
 */
export function dockerGitProblem(meta = {}) {
    for (const key of ['test', 'lint', 'format']) {
        // Every top-level command (split on unquoted &&, ||, ; and |) is checked
        // on its own: host-side git after a container is fine, git inside any
        // container (including its quoted sh -c script) is not.
        for (const segment of shellSegments(String(meta[key] || ''))) {
            const at = segment.search(/\bdocker\s+run\b/);
            if (at >= 0 && /(^|[\s;&|('"])git\s/.test(segment.slice(at))) {
                return `Brief \`${key}:\` runs git inside \`docker run\`; a worktree's .git points at a host path the container cannot see, so it exits 128. Move git checks (e.g. \`git diff --check\`) to a host-side \`format:\` line.`;
            }
        }
    }
    return null;
}

/** Split a shell line into its top-level commands on unquoted `&&`, `||`, `;` and `|`. */
export function shellSegments(cmd = '') {
    const out = [];
    let quote = null;
    let start = 0;
    for (let i = 0; i < cmd.length; i++) {
        const ch = cmd[i];
        if (quote) {
            if (ch === quote && cmd[i - 1] !== '\\') quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') { quote = ch; continue; }
        const two = cmd.slice(i, i + 2);
        if (two === '&&' || two === '||') { out.push(cmd.slice(start, i)); start = i + 2; i++; continue; }
        if (ch === ';' || ch === '|') { out.push(cmd.slice(start, i)); start = i + 1; }
    }
    out.push(cmd.slice(start));
    return out.map((s) => s.trim()).filter(Boolean);
}

// Validate the optional brief cap before it reaches effectiveMaxLines/gate.
// Number.isFinite rejects Infinity and overflow strings (for example 1e309).
export function validateBriefMaxLines(value) {
    if (value && !Number.isFinite(Number(value)))
        throw new Error('Brief maxLines must be a finite number');
}

// Mark a brief as a bug fix (the issue carries the `bug` label) so the gate can
// refuse a docs-only diff. Adds `kind: bug` to the front matter; no-op otherwise.
export function withKind(brief, labels = []) {
    const { meta } = parseBrief(brief);
    if (!labels.includes('bug') || meta.kind === 'bug') return brief;
    // The bug label wins over a brief's own kind: it must not opt out of the code-change gate.
    if (meta.kind) return brief.replace(/^kind:.*$/m, 'kind: bug');
    if (/^---\r?\n/.test(brief)) return brief.replace(/^---\r?\n/, '---\nkind: bug\n');
    return `---\nkind: bug\n---\n${brief}`;
}

// A brief that has a `lint:` but no `format:` still gets the free auto-format step: the same command with eslint,
// prettier and ruff in write mode. Nothing to rewrite, or already writing, gets none.
export function deriveFormat(lint) {
    if (!lint) return null;
    let next = lint;
    if (!/--fix\b/.test(lint)) {
        next = next.replace(/(^|\s)eslint(?=\s)/g, '$1eslint --fix').replace(/\bruff check\b( --no-fix\b)?/g, 'ruff check --fix');
    }
    next = next.replace(/\b(prettier\b[^&;|"']*?\s)(?:--check|-c)(?=\s)/g, '$1--write').replace(/\bruff format --check\b/g, 'ruff format');
    return next === lint ? null : next;
}

// A brief may name the issues it cannot start before, as `depends: #318, vigil#12, nitsuah/fire#7` in its front
// matter. fire#319 was queued next to fire#318 (whose helper it needs), correctly stopped with "no commits" and
// counted as a failure that cooled the whole repo. This reads the list; the dispatcher holds the issue until each
// dependency is closed or merged.
export function parseDepends(value, defaultRepo) {
    const out = [];
    // Only the reference list counts: stop at `;` and read one reference at the start of each comma item, so a note like
    // `motor-pool#124 merged as abc; #126 follows this child` does not make #126 a blocker (it deadlocked motor-pool#125).
    for (const item of String(value || '').split(';')[0].split(',')) {
        const m = item.trim().match(/^(?:(?:([\w.-]+)\/)?([\w.-]+))?#(\d+)/);
        if (m) out.push({ ...(m[1] ? { owner: m[1] } : {}), repo: m[2] || defaultRepo, number: Number(m[3]) });
    }
    return out;
}

/** The dependencies that still block: open on GitHub and not merged according to the ledger (ledger rows carry no owner, so an `owner/` reference is always looked up on GitHub). */
export function unmetDepends(deps = [], { isOpen, rows = [] }) {
    return deps.filter((d) => {
        if (!d.owner && rows.some((r) => r.repo === d.repo && Number(r.issue) === d.number && r.outcome === 'merged')) return false;
        return isOpen(d); // unknown counts as open: wait rather than run too early
    });
}

/** An `allow:` entry the gate can never accept, or a `depends:` that parses to nothing. Returns an error string or null. */
export function allowProblem(meta = {}) {
    if (meta.allowInvalid) return meta.allowInvalid;
    for (const p of String(meta.allow || '').split(',').map((x) => x.trim()).filter(Boolean)) {
        if (isDeniedPath(p)) return `Brief \`allow:\` names ${p}, which the gate always denies (.github/, .env*, secrets/, lockfiles, CODEOWNERS, imps/defaults.mjs): no imp can change it. Remove it; a human makes that change.`;
        if (/^\.\/|^\/|^[A-Za-z]:|\\/.test(p)) return `Brief \`allow:\` entry must be a repo-relative POSIX path without ./, a leading / or backslashes: ${p}`;
    }
    const dep = String(meta.depends || '').trim();
    if (dep && !/^(none|n\/a|-|\[\s*\])\s*(;|$)/i.test(dep) && !parseDepends(dep, meta.repo || '').length) {
        return `Brief \`depends:\` has no parseable reference (start with #N or repo#N, no quotes; notes go after a ;): ${dep}`;
    }
    return null;
}
