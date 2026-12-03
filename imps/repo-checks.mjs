// Checks a repo's CI runs that a brief often leaves out. On 2026-12-02 three farm-3j PRs (#478-#480) passed the gate and
// failed CI: their briefs ran vitest and eslint, but not the type check or Prettier. loadBrief adds them, so the imp's own
// test command, the formatter and the gate all agree. Kill switch: IMPS_REPO_CHECKS=0.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { deriveFormat } from './lib.mjs';

/** Adds `extra` to a docker `sh -c "..."` command that installs the repo's packages; null when it is not that shape. */
export function appendInside(cmd, extra) {
    const c = String(cmd || '').trimEnd();
    return /\bsh -c "[^"]*\b(?:npm (?:ci|install)|pnpm install|pip install)\b[^"]*"$/.test(c) ? `${c.slice(0, -1)}${extra}"` : null;
}

/** Checks only one repo's CI runs, as `&& command` when an in-scope file matches `when`. Each passes on that
 * repo's main. gcp's pylint gets the whole tree, as in CI: it also compares files with each other (gcp#128's copied tests). */
export const REPO_CI = {
    'bb-mcp': { when: /^src\/(?:.*\.ts)?$/, has: /metrics:docs/, cmd: () => 'npm run -s metrics:docs && npm run -s metrics:complexity' },
    gcp: { when: /\.py$/, has: /\bpylint\b/, cmd: () => 'pip install -q pylint && pylint gcp tests' },
};

const SAFE_FILE = /^[\w@.][\w./@-]*$/;

/**
 * `lint:` over every in-scope script, where the repo's own lint script covers the whole tree (`eslint . ...`). A brief that
 * lints only the source lets a new test fail CI (fire#798, #799). Without a `lint:`, one is built on the test command's install step.
 */
export function lintAllowed(meta, allow, pkg = {}) {
    const script = String(pkg.scripts?.lint || '');
    const files = allow.filter((f) => SAFE_FILE.test(f) && /\.(?:[cm]?js|[jt]sx?)$/.test(f));
    if (!/^eslint \.(?: |$)/.test(script) || !files.length) return meta.lint;
    const any = '--no-error-on-unmatched-pattern';
    if (!meta.lint) {
        const install = String(meta.test || '').match(/^(.*\bsh -c ")((?:[^"&]+&& )*?(?:npm ci|npm install|pnpm install)[^"&]*)&& /);
        const config = script.match(/--config[= ][\w./-]+/)?.[0];
        return install ? `${install[1]}${install[2]}&& npx eslint ${any} ${[config, ...files].filter(Boolean).join(' ')}"` : meta.lint;
    }
    const words = meta.lint.split(/[\s"]+/);
    const missing = files.filter((f) => !words.includes(f));
    // A brief that already lints a folder or the whole tree is left alone.
    if (!missing.length || !/\bnpx eslint /.test(meta.lint) || !files.some((f) => words.includes(f))) return meta.lint;
    return meta.lint.replace(/\bnpx eslint /, `npx eslint ${any} ${missing.join(' ')} `);
}

/**
 * Every `ruff check|format` in `cmd` with `edit(args, inScope)` applied to its arguments; `inScope` are the .py files `allow:` covers.
 * osrs sets `fix = true`, so a lint of bot/checkpoint.py rewrote a file osrs#86 may not touch, and the gate blamed the imp.
 */
const eachRuff = (cmd, allow, edit) => cmd.replace(/\bruff (check|format) ([^"&;|]*?)(?=\s*(?:["&;|]|$))/g, (_all, sub, rest) => {
    const args = rest.trim().split(/\s+/);
    return `ruff ${sub} ${edit(args, args.filter((a) => a.endsWith('.py') && allow.some((p) => a.startsWith(p))), sub).join(' ')}`;
});

const RUFF_MODE = /^--(?:no-fix|fix|fix-only|check|diff)$/;
const RUFF_VALUE = /^--(?:config|select|ignore|extend-select|extend-ignore|target-version|line-length|exclude|extend-exclude)$/;

/** Linting never edits, and skips the named files the brief may not change: their old errors are not the imp's to fix. */
export const ruffLint = (cmd, allow) => eachRuff(cmd, allow, (args, inScope, sub) => {
    const kept = inScope.length ? args.filter((a) => !a.endsWith('.py') || inScope.includes(a)) : args;
    return [sub === 'check' ? '--no-fix' : '--check', ...kept.filter((a) => !RUFF_MODE.test(a))];
});

/** The fixing twin: only on named in-scope files, or null when there are none. `;` before the formatter: what ruff cannot fix must not stop it. */
export const ruffFormat = (cmd, allow) => {
    let files = 0;
    const out = eachRuff(cmd, allow, (args, inScope, sub) => {
        files += inScope.length;
        // Nothing in scope here: an empty path list would mean the whole tree, and `--help` exits 0 without reading a file.
        if (!inScope.length) return ['--help'];
        const flags = args.filter((a, i) => (a.startsWith('-') && !RUFF_MODE.test(a)) || RUFF_VALUE.test(args[i - 1] || ''));
        return [...(sub === 'check' ? ['--fix'] : []), ...flags, ...inScope];
    });
    return files ? out.replace(/ && ruff format /g, '; ruff format ') : null;
};

const repoName = (repo) => String(repo || '').split('/').pop();

/** Pure: `meta` with a type check in `lint:` (or `test:`) and Prettier in `format:`, where the repo uses them. */
export function withRepoChecks(meta, { pkg = {}, tsconfig = false } = {}) {
    if (String(meta.mode || '').trim() === 'script') return meta;
    const out = { ...meta };
    const allow = String(meta.allow || '').split(',').map((s) => s.trim()).filter(Boolean);
    const lintCmd = lintAllowed(meta, allow, pkg);
    if (lintCmd) out.lint = lintCmd;
    // Import order and unused imports are mechanical, so ruff fixes them, not the model (stash#526).
    if (/\bruff check /.test(out.lint || '')) {
        const format = meta.format ? null : ruffFormat(out.lint, allow);
        if (format) out.format = format;
        out.lint = ruffLint(out.lint, allow);
    }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    // A whole word of the command, so `eslint src/typecheck.ts` is not mistaken for a type check.
    const checked = /(?:^|[\s"';&|])(?:tsc|type-?check)(?=$|[\s"';&|])/.test(`${meta.test || ''} ${meta.lint || ''}`);
    // `allow:` entries are path prefixes: a folder can hold .ts files, a file with another extension cannot.
    const mayHoldTs = (f) => /\.tsx?$/.test(f) || !/\.\w+$/.test(f);
    if (tsconfig && deps.typescript && !checked && allow.some(mayHoldTs)) {
        const tsc = ' && npx --no-install tsc --noEmit';
        const lint = appendInside(out.lint, tsc);
        const test = lint ? null : appendInside(meta.test, tsc);
        if (lint) out.lint = lint;
        else if (test) out.test = test;
    }
    // gcp#127 and bb-mcp#226 passed the gate, then failed a check their briefs never mention.
    const ci = Object.hasOwn(REPO_CI, repoName(meta.repo)) ? REPO_CI[repoName(meta.repo)] : null;
    const ciFiles = ci ? allow.filter((f) => SAFE_FILE.test(f) && ci.when.test(f)) : [];
    if (ciFiles.length && !ci.has.test(`${out.test || ''} ${out.lint || ''}`)) {
        const extra = ` && ${ci.cmd(ciFiles)}`;
        const lint = appendInside(out.lint, extra);
        if (lint) out.lint = lint;
        else out.test = appendInside(out.test, extra) || out.test;
    }
    // Only a repo-wide check, and only the extensions it names: anything else would reformat files CI never looks at.
    const check = String(pkg.scripts?.['format:check'] || '');
    const glob = check.match(/^prettier --check "\*\*\/\*\.(?:\{([\w,]+)\}|(\w+))"/);
    const exts = glob ? (glob[1] || glob[2]).split(',') : [];
    const files = allow.filter((f) => SAFE_FILE.test(f) && exts.includes(f.split('.').pop()));
    if (!out.format && files.length) {
        const flags = (check.match(/--(?:config|ignore-path) [\w./-]+/g) || []).join(' ');
        const write = `; npx --no-install prettier --write --no-error-on-unmatched-pattern ${files.join(' ')}${flags ? ` ${flags}` : ''}`;
        const format = appendInside(deriveFormat(lintCmd), write);
        if (format) out.format = format;
    }
    return out;
}

/** The same for a worktree on disk. Without a readable package.json only the ruff step can apply. */
export function applyRepoChecks(meta, wt, env = process.env) {
    if (env.IMPS_REPO_CHECKS === '0') return meta;
    let pkg = {};
    try { pkg = JSON.parse(readFileSync(join(wt, 'package.json'), 'utf8')) || {}; } catch { /* not a JS repo */ }
    return withRepoChecks(meta, { pkg, tsconfig: existsSync(join(wt, 'tsconfig.json')) });
}
