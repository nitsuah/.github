import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendInside, applyRepoChecks, lintAllowed, ruffFormat, ruffLint, withRepoChecks } from './repo-checks.mjs';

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
        assert.deepEqual(applyRepoChecks(meta, wt, {}), meta);
        writeFileSync(join(wt, 'package.json'), JSON.stringify(pkg));
        writeFileSync(join(wt, 'tsconfig.json'), '{}');
        assert.match(applyRepoChecks(meta, wt, {}).lint, /tsc --noEmit"$/);
        assert.equal(applyRepoChecks(meta, wt, { IMPS_REPO_CHECKS: '0' }), meta);
    } finally { rmSync(wt, { recursive: true, force: true }); }
});

test('a repo-wide eslint covers the new test file too (fire#798)', () => {
    const fire = { scripts: { lint: 'eslint . --config config/eslint.config.mjs' } };
    const allow = ['app/lib/fees.mjs', 'app/index.html', 'tests/unit/fees.test.mjs'];
    const test_ = sh('npm ci --no-audit --no-fund && npx vitest run tests/unit/fees.test.mjs');
    const lint = sh('npm ci --no-audit --no-fund && npx eslint --config config/eslint.config.mjs app/lib/fees.mjs');
    assert.equal(lintAllowed({ lint, test: test_ }, allow, fire),
        sh('npm ci --no-audit --no-fund && npx eslint --no-error-on-unmatched-pattern tests/unit/fees.test.mjs --config config/eslint.config.mjs app/lib/fees.mjs'));
    assert.equal(lintAllowed({ test: test_ }, allow, fire),
        sh('npm ci --no-audit --no-fund && npx eslint --no-error-on-unmatched-pattern --config config/eslint.config.mjs app/lib/fees.mjs tests/unit/fees.test.mjs'));
    assert.match(lintAllowed({ test: test_ }, allow, { scripts: { lint: 'eslint . --config=c/e.mjs' } }), / --config=c\/e\.mjs app\//);
    assert.equal(lintAllowed({ lint, test: test_ }, allow, { scripts: { lint: 'eslint src/server.js' } }), lint, 'CI lints less than everything');
    const tree = sh('npm ci && npx eslint .');
    assert.equal(lintAllowed({ lint: tree, test: test_ }, allow, fire), tree);
    assert.equal(lintAllowed({ test: 'docker run node:22 node --test a.mjs' }, allow, fire), undefined);
    assert.equal(lintAllowed({ lint, test: test_ }, ['app/lib/fees.mjs', 'a;rm.js', '--x.js'], fire), lint);
});

test('ruff fixes what it can before the gate, in a repo without package.json', () => {
    const py = { allow: 'a.py', lint: sh('pip install -q ruff && ruff check --no-cache a.py') };
    const out = withRepoChecks(py, {});
    assert.equal(out.format, sh('pip install -q ruff && ruff check --fix --no-cache a.py'));
    assert.equal(out.lint, sh('pip install -q ruff && ruff check --no-fix --no-cache a.py'));
    const kryptos = { ...py, lint: sh('pip install ruff && ruff check --no-fix a.py && ruff format --check a.py') };
    assert.equal(withRepoChecks(kryptos, {}).format, sh('pip install ruff && ruff check --fix a.py; ruff format a.py'));
    assert.equal(withRepoChecks({ ...py, format: 'mine' }, {}).format, 'mine');
});

test('ruff never edits while linting, and fixes only files the brief may change (osrs#86)', () => {
    const cmd = sh('pip install ruff && ruff check bot/checkpoint.py tests/test_checkpoint.py');
    const allow = ['tests/test_checkpoint.py'];
    assert.equal(ruffLint(cmd, allow), sh('pip install ruff && ruff check --no-fix tests/test_checkpoint.py'));
    assert.equal(ruffFormat(cmd, allow), sh('pip install ruff && ruff check --fix tests/test_checkpoint.py'));
    assert.equal(ruffLint(cmd, ['bot/', 'tests/']), sh('pip install ruff && ruff check --no-fix bot/checkpoint.py tests/test_checkpoint.py'));
    const tree = sh('pip install ruff && ruff check src tests');
    assert.equal(ruffLint(tree, allow), sh('pip install ruff && ruff check --no-fix src tests'));
    assert.equal(ruffFormat(tree, allow), null, 'a folder can hold files the brief may not change');
    assert.equal(ruffLint(cmd, ['README.md']), sh('pip install ruff && ruff check --no-fix bot/checkpoint.py tests/test_checkpoint.py'), 'never an empty path list, which means the whole tree');
    const both = sh('ruff check --no-fix a.py b.py && ruff format --check a.py b.py');
    assert.equal(ruffFormat(both, ['a.py']), sh('ruff check --fix a.py; ruff format a.py'));
    assert.equal(ruffLint(both, ['a.py']), sh('ruff check --no-fix a.py && ruff format --check a.py'));
    const edits = sh('ruff check --fix --config r.toml a.py && ruff format a.py');
    assert.equal(ruffLint(edits, ['a.py']), sh('ruff check --no-fix --config r.toml a.py && ruff format --check a.py'), 'a lint that edits becomes one that does not');
    assert.equal(ruffFormat(edits, ['a.py']), sh('ruff check --fix --config r.toml a.py; ruff format a.py'));
    assert.equal(ruffFormat(sh('ruff check a.py && ruff check b.py'), ['a.py']), sh('ruff check --fix a.py && ruff check --help'), 'exits 0 and reads nothing; `ruff check --version` is an error');
});

test('a check only that repo runs in CI is added once (gcp#127, bb-mcp#226)', () => {
    const gcp = { repo: 'gcp', allow: 'gcp/a.py, README.md', test: sh('pip install -e .[dev] && pytest -q tests/test_a.py'), lint: 'docker run python:3.12 python -m compileall -q gcp/a.py' };
    assert.equal(withRepoChecks(gcp, {}).test, sh('pip install -e .[dev] && pytest -q tests/test_a.py && pip install -q pylint && pylint gcp tests'));
    assert.equal(withRepoChecks({ ...gcp, repo: 'nitsuah/gcp' }, {}).test, withRepoChecks(gcp, {}).test);
    assert.equal(withRepoChecks({ ...gcp, repo: 'stash' }, {}).test, gcp.test);
    assert.equal(withRepoChecks({ ...gcp, allow: 'README.md' }, {}).test, gcp.test);
    const once = { ...gcp, test: sh('pip install pylint && pylint gcp/a.py') };
    assert.equal(withRepoChecks(once, {}).test, once.test);
    const bb = { repo: 'bb-mcp', allow: 'src/http-utils.ts, tests/http-utils.test.ts', lint: sh('npm ci && npx tsc --noEmit && npx eslint src --ext .ts') };
    assert.match(withRepoChecks(bb, {}).lint, / && npm run -s metrics:docs && npm run -s metrics:complexity"$/);
    assert.equal(withRepoChecks({ ...bb, repo: 'constructor' }, {}).lint, bb.lint);
});

test('loadBrief applies it', () => {
    assert.match(readFileSync(new URL('./runner.mjs', import.meta.url), 'utf8'), /return \{ meta: applyRepoChecks\(/);
});
