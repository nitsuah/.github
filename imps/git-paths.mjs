// Paths out of `git status --porcelain` and diffs: in-scope and stray files, quoted-path decoding, conflict markers.
// Pure.
// Moved out of lib.mjs unchanged (pure move); lib.mjs re-exports the public names.
import { Buffer } from 'node:buffer';
import { posix } from 'node:path';

/**
 * Changed paths (tracked edits and untracked files) inside the brief's
 * `allow:` list, from `git status --porcelain --untracked-files=all`. A
 * `mode: script` run commits exactly these.
 */
export function inScopeChanged(porcelain = '', allow = []) {
    if (!allow.length) return [];
    return String(porcelain)
        .split('\n')
        .filter((l) => l.length > 3 && !l.startsWith('!! '))
        .flatMap((l) => {
            const raw = l.slice(3).trim();
            return raw.includes(' -> ') ? [raw.split(' -> ')[1]] : [raw];
        })
        .map(decodeGitQuotedPath)
        .filter((p) => p && allow.some((a) => p.startsWith(a)));
}

/**
 * Untracked files outside the brief's `allow:` list, from
 * `git status --porcelain --untracked-files=all`. These are never part of the
 * fix (stray scratch output, a test log written under a mangled Windows path)
 * and nothing but a clean tree may be gated, so the runner deletes them before
 * commit recovery instead of failing the run (vhs#169, 2026-11-19). Tracked
 * files are never touched, and with no allow list nothing is called stray.
 */
/**
 * Tracked files with uncommitted changes outside the brief's `allow:` list.
 * An uncommitted out-of-scope edit can never be part of a passing gate (it
 * would fail "outside scope" if committed), so the runner restores those files
 * to HEAD and gates what the imp committed. fire#483 committed its fix, then
 * left a stray `config/eslint.config.mjs` edit and commit recovery failed with
 * "no new commit" (2026-11-19). With no allow list nothing is reverted.
 */
export function outOfScopeTracked(porcelain = '', allow = []) {
    if (!allow.length) return [];
    return String(porcelain)
        .split('\n')
        .filter((l) => l.length > 3 && !l.startsWith('?? ') && !l.startsWith('!! '))
        .flatMap((l) => {
            const raw = l.slice(3).trim();
            const paths = raw.includes(' -> ') ? raw.split(' -> ') : [raw];
            return paths.map(decodeGitQuotedPath);
        })
        .filter((p) => p && !allow.some((a) => p.startsWith(a)));
}

/**
 * Tracked files outside `allow:` that the test/lint commands rewrote (a playwright or npm step touching a tracked
 * file, a formatter reaching past scope). Only when the tree was clean before the checks ran, so every path is the
 * checks' doing and never the imp's own edit. games#452 failed twice with tests and lint green on 1 such file.
 */
export function checkRewrites(dirtyBeforeChecks = '', porcelainAfter = '', allow = []) {
    return String(dirtyBeforeChecks).trim() ? [] : outOfScopeTracked(porcelainAfter, allow);
}

export function strayUntracked(porcelain = '', allow = []) {
    if (!allow.length) return [];
    return String(porcelain)
        .split('\n')
        .filter((l) => l.startsWith('?? '))
        .map((l) => decodeGitQuotedPath(l.slice(3).trim()))
        .filter((p) => p && !allow.some((a) => p.startsWith(a)));
}

/**
 * What makes a worktree dirty, by kind (paths, for the local ledger only): in-scope edits, tracked files outside
 * `allow:`, untracked files outside `allow:`. With no allow list everything is in scope. (.github#500)
 */
export function dirtyBreakdown(porcelain = '', allow = []) {
    const lines = String(porcelain).split('\n').filter((l) => l.length > 3 && !l.startsWith('!! '));
    const out = { inScope: [], trackedOutside: [], untrackedOutside: [] };
    for (const l of lines) {
        const untracked = l.startsWith('?? ');
        const raw = l.slice(3).trim();
        const p = decodeGitQuotedPath(raw.includes(' -> ') ? raw.split(' -> ').pop() : raw);
        if (!p) continue;
        const inside = !allow.length || allow.some((a) => p.startsWith(a));
        if ([...out.inScope, ...out.trackedOutside, ...out.untrackedOutside].includes(p)) continue;
        (inside ? out.inScope : untracked ? out.untrackedOutside : out.trackedOutside).push(p);
    }
    return out;
}

export function decodeGitQuotedPath(raw) {
    if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
    const input = raw.slice(1, -1);
    const bytes = [];
    const escapes = {
        a: 7,
        b: 8,
        t: 9,
        n: 10,
        v: 11,
        f: 12,
        r: 13,
        '\\': 92,
        '"': 34,
    };

    for (let i = 0; i < input.length;) {
        if (input[i] !== '\\') {
            const literal = String.fromCodePoint(input.codePointAt(i));
            bytes.push(...Buffer.from(literal, 'utf8'));
            i += literal.length;
            continue;
        }

        const next = input[i + 1];
        if (next === undefined) return null;
        if (Object.hasOwn(escapes, next)) {
            bytes.push(escapes[next]);
            i += 2;
            continue;
        }
        if (/[0-7]/.test(next)) {
            let octal = next;
            i += 2;
            while (octal.length < 3 && /[0-7]/.test(input[i] || '')) {
                octal += input[i];
                i += 1;
            }
            const value = parseInt(octal, 8);
            if (value > 0xff) return null;
            bytes.push(value);
            continue;
        }
        return null;
    }

    return Buffer.from(bytes).toString('utf8');
}

function pathFromPlusHeader(line) {
    const raw = line.slice(4).trimStart();
    if (raw.startsWith('"')) {
        const match = raw.match(/^("(?:[^"\\]|\\.)*")/);
        return match ? decodeGitQuotedPath(match[1]) : null;
    }
    const tab = raw.indexOf('\t');
    return (tab < 0 ? raw : raw.slice(0, tab)).trimEnd();
}

function normalizeDiffPath(raw) {
    if (!raw || raw === '/dev/null') return null;
    const withoutPrefix = raw.replace(/^[ab]\//, '');
    const normalized = posix.normalize(withoutPrefix);
    if (
        !normalized ||
        normalized === '.' ||
        normalized === '..' ||
        normalized.startsWith('../') ||
        normalized.startsWith('/')
    ) {
        return null;
    }
    return normalized;
}

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$/i;
const NOT_TEST = /(?:^|\/)fixtures?\/|(?:helper|fixture|setup|util)[^/]*$/i;
// A call, or a Python assert statement.
const TEST_CALL = /\b(?:\w*test\w*|it|describe|suite|spec|assert|expect|process\.exit)\s*(?:\.\w+\s*)*[(<`]|^[ \t]*assert\b/im;
// Only comments that start a line or follow a space, so a URL or a glob in a string is not cut.
const COMMENT = /^[ \t]*\/\*[\s\S]*?\*\/|(?:^|[ \t])(?:\/\/|#).*$/gm;

/** A file that a test runner collects, not a helper or fixture beside it. */
export const isTestFile = (path) => TEST_FILE.test(path) && !NOT_TEST.test(path);

/** New test files in the diff that hold no test: node and pytest pass them, so the test exit code cannot tell (security-program#258, 2026-12-27). */
export function emptyTestFiles(diff) {
    return String(diff ?? '').split(/^(?=diff --git )/m).flatMap((part) => {
        const [head, ...hunks] = part.split(/^(?=@@ )/m);
        if (!/^new file mode/m.test(head) || /^Binary files /m.test(head)) return [];
        const names = head.split('\n')[0].slice('diff --git '.length).trimEnd(); // a new file has the same name on both sides
        const path = normalizeDiffPath(decodeGitQuotedPath(names.slice((names.length + 1) / 2)));
        const added = hunks.join('').split('\n').filter((l) => l.startsWith('+')).map((l) => l.slice(1)).join('\n').replace(COMMENT, '');
        return path && isTestFile(path) && !TEST_CALL.test(added) ? [path] : [];
    });
}

export function findConflictMarkers(diff) {
    const paths = new Set();
    let currentPath = null;
    let inHunk = false;

    for (const line of diff.split('\n')) {
        if (line.startsWith('diff --git ')) {
            currentPath = null;
            inHunk = false;
            continue;
        }
        if (!inHunk && line.startsWith('+++ ')) {
            currentPath = normalizeDiffPath(pathFromPlusHeader(line));
            continue;
        }
        if (!inHunk && line.startsWith('--- ')) continue;
        if (/^@@+ /.test(line)) {
            inHunk = true;
            continue;
        }
        if (!inHunk || line.startsWith('\\ No newline at end of file')) {
            continue;
        }

        if (line.startsWith('+')) {
            const content = line.slice(1);
            const isExactSeparator = /^=======(?:\s*)$/.test(content);
            if (
                content.startsWith('<<<<<<< ') ||
                isExactSeparator ||
                content.startsWith('>>>>>>> ')
            ) {
                if (currentPath) paths.add(currentPath);
            }
        } else if (!line.startsWith(' ') && !line.startsWith('-')) {
            inHunk = false;
        }
    }

    return [...paths].sort();
}
