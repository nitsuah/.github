// Checks a repo's CI runs that a brief often leaves out. On 2026-12-02 three farm-3j PRs (#478-#480) passed the gate and
// failed CI: their briefs ran vitest and eslint, but not the type check or Prettier. loadBrief adds them, so the imp's own
// test command, the formatter and the gate all agree. Kill switch: IMPS_REPO_CHECKS=0.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { deriveFormat } from './lib.mjs';

/** Adds `extra` to a docker `sh -c "..."` command that installs the repo's packages; null when it is not that shape. */
export function appendInside(cmd, extra) {
    const c = String(cmd || '').trimEnd();
    return /\bsh -c "[^"]*\b(?:npm (?:ci|install)|pnpm install)\b[^"]*"$/.test(c) ? `${c.slice(0, -1)}${extra}"` : null;
}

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
        const config = script.match(/--config [\w./-]+/)?.[0];
        return install ? `${install[1]}${install[2]}&& npx eslint ${any} ${[config, ...files].filter(Boolean).join(' ')}"` : meta.lint;
    }
    const words = meta.lint.split(/[\s"]+/);
    const missing = files.filter((f) => !words.includes(f));
    // A brief that already lints a folder or the whole tree is left alone.
    if (!missing.length || !/\bnpx eslint /.test(meta.lint) || !files.some((f) => words.includes(f))) return meta.lint;
    return meta.lint.replace(/\bnpx eslint /, `npx eslint ${any} ${missing.join(' ')} `);
}

/** Pure: `meta` with a type check in `lint:` (or `test:`) and Prettier in `format:`, where the repo uses them. */
export function withRepoChecks(meta, { pkg = {}, tsconfig = false } = {}) {
    if (String(meta.mode || '').trim() === 'script') return meta;
    const out = { ...meta };
    const allow = String(meta.allow || '').split(',').map((s) => s.trim()).filter(Boolean);
    const lintCmd = lintAllowed(meta, allow, pkg);
    if (lintCmd) out.lint = lintCmd;
    // Import order and unused imports are mechanical, so ruff fixes them, not the model (stash#526).
    if (!meta.format && /\bruff check /.test(out.lint || '') && !/--fix\b/.test(out.lint)) out.format = out.lint.replace(/\bruff check /g, 'ruff check --fix ');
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
