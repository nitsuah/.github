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

/** Pure: `meta` with a type check in `lint:` (or `test:`) and Prettier in `format:`, where the repo uses them. */
export function withRepoChecks(meta, { pkg = {}, tsconfig = false } = {}) {
    if (String(meta.mode || '').trim() === 'script') return meta;
    const out = { ...meta };
    const allow = String(meta.allow || '').split(',').map((s) => s.trim()).filter(Boolean);
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const checked = /\btsc\b|\btype-?check\b/.test(`${meta.test || ''} ${meta.lint || ''}`);
    if (tsconfig && deps.typescript && !checked && allow.some((f) => /\.tsx?$/.test(f))) {
        const tsc = ' && npx --no-install tsc --noEmit';
        const lint = appendInside(meta.lint, tsc);
        const test = lint ? null : appendInside(meta.test, tsc);
        if (lint) out.lint = lint;
        else if (test) out.test = test;
    }
    // Only a repo whose check covers every file: elsewhere this would reformat files CI never looks at.
    const check = String(pkg.scripts?.['format:check'] || '');
    const files = allow.filter((f) => /^[\w@-][\w./@-]*\.(?:[jt]sx?|json|css|md)$/.test(f));
    if (!meta.format && files.length && /^prettier --check "\*\*\//.test(check)) {
        const flags = (check.match(/--(?:config|ignore-path) [\w./-]+/g) || []).join(' ');
        const write = `; npx --no-install prettier --write --no-error-on-unmatched-pattern ${files.join(' ')}${flags ? ` ${flags}` : ''}`;
        const format = appendInside(deriveFormat(meta.lint), write);
        if (format) out.format = format;
    }
    return out;
}

/** The same for a worktree on disk. An unreadable package.json leaves the brief as written. */
export function applyRepoChecks(meta, wt, env = process.env) {
    if (env.IMPS_REPO_CHECKS === '0') return meta;
    try {
        return withRepoChecks(meta, { pkg: JSON.parse(readFileSync(join(wt, 'package.json'), 'utf8')), tsconfig: existsSync(join(wt, 'tsconfig.json')) });
    } catch { return meta; }
}
