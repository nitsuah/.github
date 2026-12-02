import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendInside, applyRepoChecks, withRepoChecks } from './repo-checks.mjs';

const sh = (inner) => `docker run --rm -v "/w:/app" -w /app node:22 sh -c "${inner}"`;
const meta = {
    allow: 'src/a.tsx, src/__tests__/a.test.ts',
    test: sh('pnpm install --frozen-lockfile && pnpm exec vitest run src/__tests__/a.test.ts'),
    lint: sh('pnpm install --frozen-lockfile && pnpm exec eslint src/a.tsx'),
};
const pkg = {
    devDependencies: { typescript: '^6' },
    scripts: { 'format:check': 'prettier --check "**/*.{ts,tsx}" --config config/.prettierrc --ignore-path config/.prettierignore' },
};

test('a TypeScript brief without a type check gets one in lint', () => {
    const out = withRepoChecks(meta, { pkg, tsconfig: true });
    assert.equal(out.lint, sh('pnpm install --frozen-lockfile && pnpm exec eslint src/a.tsx && npx --no-install tsc --noEmit'));
    assert.equal(out.test, meta.test);
    const noLint = withRepoChecks({ ...meta, lint: undefined }, { pkg, tsconfig: true });
    assert.match(noLint.test, /a\.test\.ts && npx --no-install tsc --noEmit"$/);
});

test('no type check when the brief has one, the repo is not TypeScript, or no .ts file is in scope', () => {
    const named = { ...meta, lint: sh('npm ci && npx eslint src/typecheck.ts') };
    assert.match(withRepoChecks(named, { pkg, tsconfig: true }).lint, /tsc --noEmit"$/, 'a file name is not a type check');
    for (const allow of ['src/', 'src']) assert.match(withRepoChecks({ ...meta, allow }, { pkg, tsconfig: true }).lint, /tsc --noEmit"$/, 'a folder can hold .ts files');
    for (const c of ['npx tsc --noEmit', 'npm run typecheck', 'pnpm run type-check']) {
        const m = { ...meta, test: sh(`npm ci && ${c}`) };
        assert.equal(withRepoChecks(m, { pkg, tsconfig: true }).lint, m.lint);
    }
    assert.equal(withRepoChecks(meta, { pkg, tsconfig: false }).lint, meta.lint);
    assert.equal(withRepoChecks(meta, { pkg: {}, tsconfig: true }).lint, meta.lint);
    assert.equal(withRepoChecks({ ...meta, allow: 'README.md' }, { pkg, tsconfig: true }).lint, meta.lint);
});

test('Prettier runs on the in-scope files after eslint --fix, with the repo config', () => {
    assert.equal(withRepoChecks(meta, { pkg, tsconfig: true }).format,
        sh('pnpm install --frozen-lockfile && pnpm exec eslint --fix src/a.tsx; npx --no-install prettier --write --no-error-on-unmatched-pattern src/a.tsx src/__tests__/a.test.ts --config config/.prettierrc --ignore-path config/.prettierignore'));
    assert.equal(withRepoChecks({ ...meta, allow: `${meta.allow}, README.md` }, { pkg }).format, withRepoChecks(meta, { pkg }).format, 'the check does not cover .md');
    assert.equal(withRepoChecks({ ...meta, format: 'mine' }, { pkg }).format, 'mine');
    assert.equal(withRepoChecks(meta, { pkg: { scripts: { 'format:check': 'prettier --check "src/*.ts"' } } }).format, undefined);
});

test('names the shell could act on are left out, and other command shapes are untouched', () => {
    assert.equal(withRepoChecks({ ...meta, allow: 'src/$(x).ts, src/a;b.ts, --x.ts' }, { pkg }).format, undefined);
    assert.equal(appendInside('docker run node:22 npx eslint a.ts', ' && x'), null);
    assert.equal(appendInside(sh('node --test a.mjs'), ' && x'), null);
    assert.equal(appendInside(null, ' && x'), null);
    const script = { ...meta, mode: 'script' };
    assert.equal(withRepoChecks(script, { pkg, tsconfig: true }), script);
});

test('applyRepoChecks reads the worktree; no package.json or the kill switch leaves the brief alone', () => {
    const wt = mkdtempSync(join(tmpdir(), 'repo-checks-'));
    try {
        assert.equal(applyRepoChecks(meta, wt, {}), meta);
        writeFileSync(join(wt, 'package.json'), JSON.stringify(pkg));
        writeFileSync(join(wt, 'tsconfig.json'), '{}');
        assert.match(applyRepoChecks(meta, wt, {}).lint, /tsc --noEmit"$/);
        assert.equal(applyRepoChecks(meta, wt, { IMPS_REPO_CHECKS: '0' }), meta);
    } finally { rmSync(wt, { recursive: true, force: true }); }
});

test('loadBrief applies it', () => {
    assert.match(readFileSync(new URL('./runner.mjs', import.meta.url), 'utf8'), /return \{ meta: applyRepoChecks\(/);
});
