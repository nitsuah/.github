// Risk classification and the deterministic pre-push gate: denied paths, scope, high-risk paths, size and trailers.
// Also the one-shot commit-recovery check that runs before it. Pure.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.
import { DEFAULTS } from './defaults.mjs';
import { decodeGitQuotedPath, findConflictMarkers } from './git-paths.mjs';

// The kit's own defaults and each repo's guardrail config are off limits: an
// imp that can edit its own limits can widen the gate it is judged by (#57).
const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|cargo\.lock|uv\.lock|poetry\.lock|pipfile\.lock|composer\.lock|gemfile\.lock|go\.sum|mix\.lock|pubspec\.lock|podfile\.lock|gradle\.lockfile|packages\.lock\.json|package\.resolved|flake\.lock|deno\.lock)$/i;
const DENY = [/^\.github\//, /(^|\/)\.env/, /(^|\/)secrets?\//i, LOCKFILE,
    /^imps\/defaults\.mjs$/, /(^|\/)imps-config\.ya?ml$/, /(^|\/)CODEOWNERS$/];

/** True when the gate rejects this path for every brief, however `allow:` is written (so an allowlist entry that reaches it can never pass). */
export function isDeniedPath(path) {
    return DENY.some((re) => re.test(path));
}

// An unscoped brief (no `allow:`) must not reach the kit itself. Kit self-work
// briefs name the imps/ files they may touch in `allow:`, which opts them in.
const KIT = /^imps\//;

// Not a code change: docs, task/changelog bookkeeping, screenshots and other media.
// A bug-fix diff made only of these fixed nothing.
// Extension decides first: a code file is code even under docs/ (docs/build.js).
const CODE_EXT = /\.(m?[jt]sx?|cjs|py|go|rs|java|rb|php|sh|ps1|cmd|css|scss|html|vue|svelte|c|cc|cpp|h|hpp|cs|sql)$/i;
const NON_CODE_RE = /(\.(md|mdx|txt|rst|png|jpe?g|gif|webp|svg|ico|pdf)$|(^|\/)(docs?|screenshots?)\/|(^|\/)(TASKS|CHANGELOG|ROADMAP|README)(\.[a-z]+)?$)/i;
const NON_CODE = { test: (p) => !CODE_EXT.test(p) && NON_CODE_RE.test(p) };

// A dirty worktree gets one commit-only recovery prompt. The caller verifies
// a new HEAD and a clean porcelain status before allowing the normal gate to run.

export function shouldPromptCommitRecovery({ dirty, attempted = false } = {}) {
    return !!dirty && !attempted;
}

export function verifyCommitRecovery({ beforeHead, afterHead, commitCount, dirty, changed, trailerValid } = {}) {
    const newCommit = !!afterHead && afterHead !== beforeHead;
    const exactlyOneCommit = commitCount === 1;
    const clean = !dirty;
    const hasChanges = !!changed;
    const exactTrailer = trailerValid === true;
    const pass = newCommit && exactlyOneCommit && clean && hasChanges && exactTrailer;
    const reason = pass
        ? null
        : !newCommit
            ? 'no new commit'
            : !exactlyOneCommit
                ? `expected exactly one new commit, found ${commitCount}`
                : !clean
                    ? 'worktree not clean'
                    : !hasChanges
                        ? 'new commit has no changes'
                        : 'required commit trailer missing or incorrect';
    return { pass, newCommit, exactlyOneCommit, clean, hasChanges, trailerValid: exactTrailer, reason };
}

// ── risk class ────────────────────────────────────────────────────────────
// How much a change can hurt, decided from its paths alone. Merge rules key off
// it (checks.mjs riskMergeGate), so no model's opinion can lower it.
export const RISK_LEVELS = ['low', 'medium', 'high'];

/** The highest of the given levels. Blank entries are ignored; an unknown word counts as high. */
export function maxRisk(...levels) {
    let top = 0;
    for (const level of levels) {
        const word = String(level ?? '').trim().toLowerCase();
        if (!word) continue;
        const rank = RISK_LEVELS.indexOf(word);
        top = Math.max(top, rank < 0 ? RISK_LEVELS.length - 1 : rank);
    }
    return RISK_LEVELS[top];
}

// High wherever they sit, tests and docs included.
const HIGH_ANYWHERE = [
    [/(^|\/)security\//i, 'security/ directory'],
    [/(^|\/)\.github\/(workflows|actions)\/|(^|\/)action\.ya?ml$/i, 'CI workflow or action'],
    [/(^|\/)CODEOWNERS$/, 'CODEOWNERS'],
    [/(^|\/)\.env(\.[\w.-]+)?$/i, 'environment file'],
    [/(^|\/)(Dockerfile|Containerfile)(\.[\w.-]+)?$|\.dockerfile$/i, 'container build'],
    [/(^|\/)(docker-)?compose([.-][\w.-]+)?\.ya?ml$/i, 'compose file'],
    [/(^|\/)(wrangler[\w.-]*\.(toml|jsonc?)|netlify\.toml|vercel\.json|_headers|_redirects)$|(^|\/)[\w.-]*cloudflare[\w.-]*\.(toml|ya?ml|jsonc?)$/i, 'edge or deploy config'],
    [/(^|\/)migrations?\/|\.sql$|(^|\/)schema\.prisma$/i, 'migration or SQL'],
];
// High in source files: a word of the path names a sensitive area.
const HIGH_WORD = /^(auth|authn|authz|authentication|authorization|authenticate|authorize|sessions?|tokens?|jwt|crypto|cryptography|secrets?|payments?|billing|csp)$/;
const HIGH_FRAGMENT = /oauth|oidc|nextauth|plaid|stripe/i;
// Files that set response headers or CSP without saying so in a word of their own.
const HEADER_FILE = /(^|\/)((security[-_.]?)?headers\.\w+|next\.config\.\w+|middleware\.[cm]?[jt]s)$/i;

// Markdown that instructs an agent changes behaviour, so it is not "just docs".
const AGENT_PROMPT = /(^|\/)(CLAUDE|AGENTS|SKILL|PREAMBLE|REVIEW|BUGBOT|FIX|copilot-instructions)\.md$/i;
const DEPENDENCY_TXT = /(^|\/)(requirements|constraints)[\w.-]*\.txt$|(^|\/)requirements\/|(^|\/)CMakeLists\.txt$/i;

/** Prose and pictures only. Anything that can execute, configure a build or steer an agent is not a doc. */
export function isDocPath(path) {
    if (AGENT_PROMPT.test(path)) return false;
    if (/\.txt$/i.test(path)) return !DEPENDENCY_TXT.test(path);
    return /\.(md|rst|png|jpe?g|gif|webp|ico|pdf)$/i.test(path) || /(^|\/)(LICENSE|NOTICE|CHANGELOG|TASKS|ROADMAP|README)$/.test(path);
}

/** Why this path alone makes a change high risk, or null. */
export function highRiskReason(path) {
    const hit = HIGH_ANYWHERE.find(([re]) => re.test(path));
    if (hit) return hit[1];
    if (TEST_PATH.test(path) || isDocPath(path)) return null;
    if (HEADER_FILE.test(path)) return 'headers or CSP';
    const words = String(path).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/);
    return HIGH_FRAGMENT.test(path) || words.some((w) => HIGH_WORD.test(w)) ? 'auth, crypto, secrets or payments' : null;
}

const MANIFEST = /(^|\/)(package\.json|pyproject\.toml|Cargo\.toml|go\.mod|Gemfile|composer\.json|Pipfile|mix\.exs|pubspec\.yaml|Podfile|build\.gradle(\.kts)?|Package\.swift|deno\.jsonc?|flake\.nix|[\w.-]+\.csproj)$/i;

/**
 * `low` (tests and docs only), `medium` (other source) or `high` for a diff.
 * A brief's `risk:` can raise the class, never lower it. No paths means the diff
 * could not be read, which is high.
 */
export function riskClass(diffPaths = [], briefMeta = {}) {
    const paths = diffPaths.filter(Boolean);
    const lockOnly = paths.some((p) => LOCKFILE.test(p)) && !paths.some((p) => MANIFEST.test(p));
    let found = 'low';
    if (!paths.length || lockOnly || paths.some((p) => highRiskReason(p))) found = 'high';
    else if (paths.some((p) => !TEST_PATH.test(p) && !isDocPath(p))) found = 'medium';
    return maxRisk(found, briefMeta?.risk);
}

/** Did `allow:` name this high-risk path itself? An exact entry, or a prefix that is itself a sensitive area. */
export function namedByAllow(path, allow = []) {
    return allow.some((a) => a === path || (path.startsWith(a) && highRiskReason(a)));
}

// The pre-push gate. Deterministic: numstat lines from
// `git diff --numstat <base>..HEAD`, commit messages, and the test exit code.
// sizeNumstat (optional) is the imp's own commits only, so a runner-side
// formatter commit counts toward scope but not toward the size budget.
// dirty (optional) collapses "no commits" and the uncommitted edits behind it
// into one reason, so RSI files one issue instead of three (#53).
/** A brief's size cap, never below the kit default: models draft caps too tight and the gate then rejects work that review would accept. `slack` is a fix round's allowance. */
export function effectiveMaxLines(metaMax, slack = 0) {
    const n = Number(metaMax || DEFAULTS.maxLines);
    return (Number.isNaN(n) ? n : Math.max(n, DEFAULTS.maxLines)) + Number(slack);
}

/** Test files: a `tests/`-style directory or a `.test.`/`.spec.` file name. */
export const TEST_PATH = /(^|\/)(tests?|__tests__|tests_playwright|e2e|spec)\/|\.(test|spec)\.[^/]+$/i;

/**
 * The test-file budget. Tests get their own allowance (default twice the code
 * cap) so a brief that asks for several test scenarios is not rejected for
 * size: vhs#169 wrote 125 code lines and a 224-line spec and failed a 180
 * cap that review would have accepted.
 */
export function effectiveMaxTestLines(metaMaxTest, metaMax, slack = 0) {
    if (metaMaxTest) return Number(metaMaxTest) + Number(slack);
    return 2 * effectiveMaxLines(metaMax) + Number(slack);
}

/**
 * Paths a human or the hypervisor changed on the PR branch and the imp never did,
 * which the scope check may skip (fire#527: a CHANGELOG line pushed for merge
 * failed the next fix round as "outside scope").
 *
 * `pushedLog` is `git log --no-renames --name-only --format=%x00%an <base>..origin/<branch>`:
 * only commits already on the pushed branch can be a human's. `localPaths` is
 * every path changed since that pushed head in this run, and it always counts as
 * the imp's whatever the commit author says, so `git commit --author` cannot
 * dodge scope. Fails closed: a name that does not match numstat exactly is
 * simply not exempt.
 */
export function humanOnlyPaths(pushedLog, localPaths = [], impAuthor = '9router imp') {
    const human = new Set();
    const imp = new Set(localPaths);
    for (const chunk of String(pushedLog || '').split('\0')) {
        const [author, ...files] = chunk.split('\n');
        const into = author.trim() === impAuthor ? imp : human;
        for (const f of files) if (f) into.add(f);
    }
    return [...human].filter((p) => !imp.has(p));
}

// humanOnlyPaths (optional, see above) are skipped by the scope check only.
// Deny paths still apply to the whole diff.
export function gate({ numstat, commits, testExit, dirty = false, diff, maxLines = DEFAULTS.maxLines, maxTestLines = null, allow = [], bugfix = false, humanOnlyPaths: humanOnly = [], briefRisk = null, move = false, maxMovedLines = 800 }) {
    const parse = (s) => s
        .split('\n')
        .filter(Boolean)
        .map((l) => {
            const [a, d, raw = ''] = l.split('\t');
            // numstat quotes non-ASCII and special paths ("caf\303\251.js"): decode, or the deny, scope and
            // high-risk checks below would compare against the quoted form. Malformed quoting stays as-is.
            // Kill switch: IMPS_GATE_DECODE_PATHS=0.
            const path = process.env.IMPS_GATE_DECODE_PATHS === '0' ? raw : (decodeGitQuotedPath(raw) ?? raw);
            return { path, lines: (Number(a) || 0) + (Number(d) || 0) };
        });
    const files = parse(numstat);
    const lines = parse(numstat).reduce((n, f) => n + f.lines, 0);
    // With a test budget, test files are measured on their own and the code cap
    // applies to the rest. Without one, everything counts against maxLines.
    const split = maxTestLines != null;
    const testLines = split ? files.filter((f) => TEST_PATH.test(f.path)).reduce((n, f) => n + f.lines, 0) : 0;
    const codeLines = lines - testLines;

    // Move detection: when move=true and diff provided, identify lines that are
    // deleted from one file and added unchanged in another. Those lines count
    // toward maxMovedLines instead of maxLines. Everything else (imports,
    // re-exports, glue, edits) counts toward maxLines.
    let movedLines = 0;
    let nonMovedCodeLines = codeLines;
    if (move && diff) {
        const moveResult = detectMoves(diff, files, split);
        movedLines = moveResult.movedLines;
        nonMovedCodeLines = moveResult.nonMovedCodeLines;
    }

    const reasons = [];
    if (dirty) reasons.push('edits left uncommitted');
    else if (!commits.length) reasons.push('no commits');
    for (const f of files) {
        if (DENY.some((re) => re.test(f.path)) || (!allow.length && KIT.test(f.path))) reasons.push(`denied path ${f.path}`);
        if (allow.length && !humanOnly.includes(f.path) && !allow.some((p) => f.path.startsWith(p))) reasons.push(`outside scope ${f.path}`);
        if (!humanOnly.includes(f.path) && highRiskReason(f.path) && !namedByAllow(f.path, allow))
            reasons.push(`high-risk path ${f.path} (${highRiskReason(f.path)}) is not named in allow:`);
    }
    if (bugfix && files.length && files.every((f) => NON_CODE.test(f.path))) reasons.push('no code change (docs/screenshot-only diff) for a bug fix');
    // Written so a non-numeric maxLines (NaN) fails instead of disabling the check.
    if (!(nonMovedCodeLines <= maxLines)) reasons.push(`diff ${nonMovedCodeLines} lines > ${maxLines}`);
    if (move && !(movedLines <= maxMovedLines)) reasons.push(`moved diff ${movedLines} lines > ${maxMovedLines}`);
    if (split && !(testLines <= maxTestLines)) reasons.push(`diff ${testLines} lines > ${maxTestLines} (tests)`);
    if (commits.length && !commits.every((c) => /Co-Authored-By: .*imp/i.test(c))) reasons.push('commit missing imp trailer');
    // "tests not run" is not a second fact when there was nothing to run them
    // on: it is the same uncommitted-edit cause wearing another name (#53).
    if (testExit !== 0 && !(testExit == null && dirty && !commits.length))
        reasons.push(testExit == null ? 'tests not run' : `tests exit ${testExit}`);
    // Reject unresolved conflict markers in added diff lines.
    if (diff) {
        const markerPaths = findConflictMarkers(diff);
        for (const path of markerPaths) reasons.push(`unresolved conflict marker in ${path}`);
    }
    const paths = files.map((f) => f.path);
    return { pass: reasons.length === 0, reasons, lines, ...(split ? { codeLines: nonMovedCodeLines, testLines, movedLines } : { movedLines }), files: paths, risk: riskClass(paths, { risk: briefRisk }) };
}

/**
 * Detect moved lines in a diff.
 * A move is content deleted from one file and added unchanged in another file.
 * Returns { movedLines, nonMovedCodeLines }.
 * Only counts non-test file moves toward movedLines (test files have their own cap).
 */
function detectMoves(diff, files, split) {
    // Parse diff into file hunks
    const fileHunks = parseDiffByFile(diff);

    // Track deleted content per file and added content per file
    const deletedByFile = new Map(); // file -> Map<content, count>
    const addedByFile = new Map();   // file -> Map<content, count>

    for (const [file, hunks] of fileHunks) {
        const isTestFile = split && TEST_PATH.test(file);
        if (isTestFile) continue; // test files have their own budget, don't count moves

        const deleted = new Map();
        const added = new Map();

        for (const hunk of hunks) {
            for (const line of hunk.lines) {
                if (line.startsWith('-')) {
                    const content = line.slice(1);
                    deleted.set(content, (deleted.get(content) || 0) + 1);
                } else if (line.startsWith('+')) {
                    const content = line.slice(1);
                    added.set(content, (added.get(content) || 0) + 1);
                }
            }
        }

        if (deleted.size) deletedByFile.set(file, deleted);
        if (added.size) addedByFile.set(file, added);
    }

    // Match deletions in one file to additions in another
    let movedLines = 0;

    for (const [delFile, delMap] of deletedByFile) {
        // Snapshot entries to avoid iterator invalidation when deleting
        const delEntries = [...delMap.entries()];
        for (const [content, delCount] of delEntries) {
            let remaining = delCount;
            // Look for same content added in a different file
            for (const [addFile, addMap] of addedByFile) {
                if (addFile === delFile) continue; // same file = edit, not move
                const addCount = addMap.get(content) || 0;
                if (addCount > 0) {
                    const matched = Math.min(remaining, addCount);
                    movedLines += matched;
                    remaining -= matched;
                    addMap.set(content, addCount - matched);
                    if (addMap.get(content) === 0) addMap.delete(content);
                    if (remaining === 0) break;
                }
            }
            // Update or delete from delMap after inner loop
            if (remaining === 0) {
                delMap.delete(content);
            } else {
                delMap.set(content, remaining);
            }
        }
    }

    // Total code lines from numstat (non-test)
    const totalCodeLines = files
        .filter(f => !(split && TEST_PATH.test(f.path)))
        .reduce((n, f) => n + f.lines, 0);

    // Non-moved code lines = total - 2*moved (each move counted twice in numstat: once as add, once as del)
    // numstat counts added + deleted, so a pure move of N lines shows as N added + N deleted = 2N in numstat
    // Subtract 2*movedLines to get actual new/changed code lines
    const nonMovedCodeLines = totalCodeLines - 2 * movedLines;

    return { movedLines, nonMovedCodeLines };
}

/**
 * Parse a unified diff into a Map of file -> array of hunks,
 * each hunk having an array of lines (with +/-/ prefix).
 */
function parseDiffByFile(diff) {
    const result = new Map();
    const lines = diff.split('\n');
    let currentFile = null;
    let currentHunk = null;
    let inHunk = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        // File header: --- a/file or +++ b/file
        if (line.startsWith('--- ') || line.startsWith('+++ ')) {
            const raw = line.slice(4).trim();
            const file = normalizeDiffPath(raw);
            if (file && line.startsWith('+++ ')) {
                currentFile = file;
                if (!result.has(currentFile)) result.set(currentFile, []);
                currentHunk = { lines: [] };
                result.get(currentFile).push(currentHunk);
                inHunk = true;
            }
            continue;
        }

        // Hunk header: @@ -start,count +start,count @@
        if (line.startsWith('@@ ')) {
            if (currentFile) {
                currentHunk = { lines: [] };
                result.get(currentFile).push(currentHunk);
            }
            inHunk = true;
            continue;
        }

        if (inHunk && currentFile && currentHunk) {
            if (line.startsWith(' ') || line.startsWith('+') || line.startsWith('-')) {
                currentHunk.lines.push(line);
            } else {
                // End of hunk
                inHunk = false;
                currentHunk = null;
            }
        }
    }

    return result;
}

/**
 * Normalize a diff path from ---/+++ header.
 */
function normalizeDiffPath(raw) {
    if (!raw || raw === '/dev/null') return null;
    const withoutPrefix = raw.replace(/^[ab]\//, '');
    // Simple normalization without posix import to avoid circular deps
    const normalized = withoutPrefix.replace(/\/+/g, '/').replace(/^\.\//, '');
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
        return null;
    }
    return normalized;
}
