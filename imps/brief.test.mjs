// node --test imps/*.test.mjs   (no deps)
// Tests for brief.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBrief, validateBriefMeta, withKind, deriveFormat, parseDepends, unmetDepends, validateBriefMaxLines } from './lib.mjs';
import { lintBaseProblem, brokenCommandSignature, briefProblem, allowProblem } from './brief.mjs';

test('parseBrief reads front matter and leaves the body', () => {
    const { meta, body } = parseBrief('---\nrepo: fire\nissue: 166\nallow: app/lib/, docs/CHANGELOG.md\n---\n## Issue\nfix it');
    assert.deepEqual(meta, { repo: 'fire', issue: '166', allow: 'app/lib/, docs/CHANGELOG.md' });
    assert.equal(body, '## Issue\nfix it');
    assert.deepEqual(parseBrief('no front matter').meta, {});
});

test('validateBriefMeta: valid brief with matching repo/issue', () => {
    const brief = '---\nrepo: fire\nissue: 166\ntest: npm test\n---\nFix src/a.js';
    assert.equal(validateBriefMeta(brief, 'fire', 166), null);
    assert.equal(validateBriefMeta(brief, 'fire', '166'), null);
    assert.equal(validateBriefMeta(brief, '  fire  ', '  166  '), null); // trimming works
});

test('validateBriefMeta: missing repo field', () => {
    const brief = '---\nissue: 166\n---\nbody';
    const err = validateBriefMeta(brief, 'fire', 166);
    assert.ok(err && err.includes('missing required \`repo\`'));
});

test('validateBriefMeta: missing issue field', () => {
    const brief = '---\nrepo: fire\n---\nbody';
    const err = validateBriefMeta(brief, 'fire', 166);
    assert.ok(err && err.includes('missing required \`issue\`'));
});

test('validateBriefMeta: repo mismatch', () => {
    const brief = '---\nrepo: vhs\nissue: 166\n---\nbody';
    const err = validateBriefMeta(brief, 'fire', 166);
    assert.ok(err && err.includes('does not match the target repository'));
});

test('validateBriefMeta: issue mismatch', () => {
    const brief = '---\nrepo: fire\nissue: 999\n---\nbody';
    const err = validateBriefMeta(brief, 'fire', 166);
    assert.ok(err && err.includes('does not match the target issue number'));
});

test('validateBriefMeta: empty repo/issue values', () => {
    const brief = '---\nrepo: \nissue: 166\n---\nbody';
    const err = validateBriefMeta(brief, 'fire', 166);
    assert.ok(err && err.includes('missing required \`repo\`'));

    const brief2 = '---\nrepo: fire\nissue: \n---\nbody';
    const err2 = validateBriefMeta(brief2, 'fire', 166);
    assert.ok(err2 && err2.includes('missing required \`issue\`'));
});

test('validateBriefMeta: no front matter', () => {
    const brief = 'just body text';
    const err = validateBriefMeta(brief, 'fire', 166);
    assert.ok(err && err.includes('missing required \`repo\`'));
});

test('withKind tags bug-labelled briefs and leaves the rest alone', () => {
    assert.equal(withKind('---\nrepo: a\n---\nbody', ['bug']), '---\nkind: bug\nrepo: a\n---\nbody');
    assert.equal(withKind('body', ['bug']), '---\nkind: bug\n---\nbody');
    assert.equal(withKind('---\nrepo: a\n---\nbody', ['enhancement']), '---\nrepo: a\n---\nbody');
    assert.equal(withKind('---\nkind: docs\n---\nbody', ['bug']), '---\nkind: bug\n---\nbody'); // the bug label wins
    assert.equal(parseBrief(withKind('---\nrepo: a\n---\nbody', ['bug'])).meta.kind, 'bug');
});

test('deriveFormat turns a plain eslint lint command into its --fix twin and leaves anything else alone', () => {
    const lint = 'docker run --rm -v {wt}://app -w //app node:22 sh -c "npm ci >/dev/null 2>&1 && npx eslint --config config/eslint.config.mjs app/lib/a.js"';
    const fmt = deriveFormat(lint);
    assert.ok(fmt.includes('npx eslint --fix --config config/eslint.config.mjs app/lib/a.js'));
    assert.equal(fmt.replace(' --fix', ''), lint, 'the only difference is --fix');
    assert.equal(deriveFormat('npx eslint --fix src'), null, 'already fixes');
    assert.equal(deriveFormat('npm run lint'), null, 'not a plain eslint call');
    assert.equal(deriveFormat(''), null);
    assert.equal(deriveFormat(undefined), null);
    assert.equal(deriveFormat('sh -c "pnpm exec eslint a.ts && pnpm exec prettier --check --config c/.p a.ts"'), 'sh -c "pnpm exec eslint --fix a.ts && pnpm exec prettier --write --config c/.p a.ts"');
    assert.equal(deriveFormat('sh -c "pip install -q ruff && ruff check --no-cache a.py && ruff format --check a.py"'), 'sh -c "pip install -q ruff && ruff check --fix --no-cache a.py && ruff format a.py"');
    assert.equal(deriveFormat('ruff check --no-fix src'), 'ruff check --fix src');
    assert.equal(deriveFormat('npx tsc --noEmit -c x'), null, '-c belongs to another tool');
});

test('parseDepends reads #N, repo#N and owner/repo#N, defaulting to the same repo as the issue', () => {
    assert.deepEqual(parseDepends('#318', 'fire'), [{ repo: 'fire', number: 318 }]);
    assert.deepEqual(parseDepends('#318, vigil#12, nitsuah/stash#7', 'fire'), [{ repo: 'fire', number: 318 }, { repo: 'vigil', number: 12 }, { owner: 'nitsuah', repo: 'stash', number: 7 }]);
    assert.deepEqual(parseDepends('other/fire#7', 'fire'), [{ owner: 'other', repo: 'fire', number: 7 }], 'the owner survives parsing');
    assert.deepEqual(parseDepends('', 'fire'), []);
    assert.deepEqual(parseDepends(undefined, 'fire'), []);
});

test('parseDepends ignores prose after the reference list (a note naming a later issue is not a blocker)', () => {
    assert.deepEqual(parseDepends('motor-pool#124 merged as 0bb67e3; #126 follows this child', 'motor-pool'), [{ repo: 'motor-pool', number: 124 }]);
    assert.deepEqual(parseDepends('#124 closed; #126 docs follows this child', 'motor-pool'), [{ repo: 'motor-pool', number: 124 }]);
    assert.deepEqual(parseDepends('#124 (done), #125', 'motor-pool'), [{ repo: 'motor-pool', number: 124 }, { repo: 'motor-pool', number: 125 }]);
    assert.deepEqual(parseDepends('part 2 of #117', 'motor-pool'), [], 'a sentence that merely mentions an issue names no dependency');
});

test('unmetDepends: a foreign-owner reference is never satisfied by a same-named merged row in the ledger', () => {
    const rows = [{ repo: 'fire', issue: 7, outcome: 'merged' }];
    assert.equal(unmetDepends([{ owner: 'other', repo: 'fire', number: 7 }], { rows, isOpen: () => true }).length, 1);
    assert.equal(unmetDepends([{ repo: 'fire', number: 7 }], { rows, isOpen: () => true }).length, 0);
});

test('unmetDepends: open issues block unless the ledger shows them merged; a failed lookup blocks (fail closed)', () => {
    const deps = [{ repo: 'fire', number: 318 }, { repo: 'fire', number: 12 }];
    const rows = [{ repo: 'fire', issue: 12, outcome: 'merged' }];
    assert.deepEqual(unmetDepends(deps, { rows, isOpen: () => true }), [{ repo: 'fire', number: 318 }]);
    assert.deepEqual(unmetDepends(deps, { rows, isOpen: (d) => d.number === 12 }), [], '318 closed, 12 merged in the ledger');
    assert.deepEqual(unmetDepends(deps, { rows: [], isOpen: () => true }).length, 2);
    assert.deepEqual(unmetDepends([], { rows, isOpen: () => true }), []);
});

test('validateBriefMaxLines rejects malformed and non-finite caps', () => {
    assert.doesNotThrow(() => validateBriefMaxLines(undefined));
    assert.doesNotThrow(() => validateBriefMaxLines('150'));
    assert.doesNotThrow(() => validateBriefMaxLines('0'));
    for (const value of ['abc', 'NaN', 'Infinity', '-Infinity', '1e309']) {
        assert.throws(() => validateBriefMaxLines(value), /finite number/);
    }
    const { meta } = parseBrief('---\nrepo: fire\nissue: 1\nmaxLines: 60 # note\n---\n');
    assert.throws(() => validateBriefMaxLines(meta.maxLines), /finite number/);
});

test('validateBriefMeta accepts the owner/repo slug for the same repo, not another owner', async () => {
    const { briefRepoName } = await import('./lib.mjs');
    assert.equal(briefRepoName('nitsuah/fire'), 'fire');
    assert.equal(briefRepoName('fire'), 'fire');
    assert.equal(briefRepoName('someone/fire'), 'someone/fire');
    assert.equal(validateBriefMeta('---\nrepo: nitsuah/vhs\nissue: 180\ntest: npm test\nallow: src/vhs.js\n---\nx', 'vhs', 180), null);
    assert.match(validateBriefMeta('---\nrepo: someone/vhs\nissue: 180\n---\nx', 'vhs', 180), /does not match/);
});

test('validateBriefMeta rejects git inside docker run, allows host-side git checks', async () => {
    const { dockerGitProblem } = await import('./lib.mjs');
    const nl = String.fromCharCode(10);
    const bad = ['---', 'repo: fire', 'issue: 483', "lint: docker run --rm -v {wt}:/app -w /app node:22 sh -lc 'npx eslint a.js; git diff --check'", '---', 'x'].join(nl);
    assert.match(validateBriefMeta(bad, 'fire', 483), /runs git inside `docker run`/);
    assert.equal(dockerGitProblem({ format: 'git diff --check', test: 'docker run --rm node:22 sh -c "npm test"' }), null);
    assert.equal(dockerGitProblem({ test: 'docker run --rm node:22 npm test && git diff --check' }), null);
    assert.equal(dockerGitProblem({ test: 'docker run --rm -e GIT_SHA=1 node:22 sh -c "npm test"' }), null);
});

test('shellSegments + dockerGitProblem check every container command and allow host-side git', async () => {
    const { shellSegments, dockerGitProblem } = await import('./lib.mjs');
    assert.deepEqual(shellSegments(`docker run x sh -c "a && git b" && git diff --check; echo 'c|d'`), ['docker run x sh -c "a && git b"', 'git diff --check', "echo 'c|d'"]);
    assert.equal(dockerGitProblem({ test: 'docker run --rm node:22 npm test && git diff --check' }), null);
    assert.match(dockerGitProblem({ test: 'docker run --rm node:22 npm test && docker run --rm node:22 git diff --check' }), /runs git inside/);
});

test('briefProblem: allow with only directories and no file named anywhere is rejected before a run', async () => {
    const { briefProblem } = await import('./lib.mjs');
    const fm = (allow) => `---\nrepo: x\nissue: 1\ntest: docker run --rm img sh -c "npm test"\nmaxLines: 120\nallow: ${allow}\n---\n`;
    assert.match(briefProblem(fm('e2e,src,tests') + '## Goal\nAdd a timing test using the app-ready signal.\n'), /names no exact file/);
    assert.match(briefProblem(fm('src/,docs/TASKS.md,CHANGELOG.md') + '## Goal\nTighten the loader.\n'), /names no exact file/, 'tracking docs do not count as the target');
    assert.equal(briefProblem(fm('src,tests') + '## The fix\nIn `src/lib/loader.ts`, cap the retries.\n'), null, 'a file named in the body is enough');
    assert.equal(briefProblem(fm('src/lib/loader.ts,tests/loader.test.ts') + '## The fix\nCap the retries.\n'), null);
    assert.match(briefProblem(fm('./TASKS.md,src/') + '## Goal\nTidy.\n'), /names no exact file/, './ is normalized before the tracking-doc check');
    assert.equal(briefProblem(fm('./src/loader.ts') + '## Goal\nTidy.\n'), null, './ on a real file is still a file');
    for (const dot of ['.gitignore', '.dockerignore', 'web/.prettierrc']) assert.equal(briefProblem(fm(dot) + '## Goal\nTidy.\n'), null, dot);
});

test('lintBaseProblem: a passing lint is never a problem', () => {
    assert.equal(lintBaseProblem({ status: 0, allow: ['imps/brief.mjs'], output: 'src/a.py:1:1: E501' }), null);
});

test('lintBaseProblem: a failing file outside allow: is named', () => {
    assert.equal(lintBaseProblem({ status: 1, allow: ['src/k4/beaufort.py'], output: 'src/k4/frontier_checks.py:12:5: UP017 Use datetime.UTC alias\n' }), 'lint fails on the unchanged base in src/k4/frontier_checks.py, which is not in allow:');
});

test('lintBaseProblem: a failing file inside allow: is not a problem', () => {
    assert.equal(lintBaseProblem({ status: 1, allow: ['imps/brief.mjs'], output: 'imps/brief.mjs:3:1: F401 unused import\n' }), null);
});

test('lintBaseProblem: output that names no file is not a problem', () => {
    assert.equal(lintBaseProblem({ status: 1, allow: ['imps/brief.mjs'], output: 'Found 1 error.\n' }), null);
});

test('lintBaseProblem: skips allowed files and names the first unchanged one', () => {
    assert.equal(lintBaseProblem({ status: 1, allow: ['imps/brief.mjs'], output: 'imps/brief.mjs:3: error: x\nsrc/a.py:9:1: E1\n' }), 'lint fails on the unchanged base in src/a.py, which is not in allow:');
});

test('brokenCommandSignature detects "no tests ran" and "No test files found" patterns', async () => {
    const { brokenCommandSignature } = await import('./lib.mjs');
    assert.match(brokenCommandSignature(5, '\n=== no tests ran in 0.10s ===\n'), /selects no tests/);
    assert.match(brokenCommandSignature(1, 'No test files found, exiting with code 1'), /selects no tests/);
    assert.equal(brokenCommandSignature(1, 'FAILED tests/test_x.py::test_a\n1 failed in 0.2s'), null);
    assert.equal(brokenCommandSignature(0, 'no tests ran in 0.1s'), null);
    assert.match(brokenCommandSignature(1, 'ok\n/usr/local/bin/python: No module named pytest\n'), /never installs/);
    assert.equal(brokenCommandSignature(1, "E   ModuleNotFoundError: No module named 'bot.skills.loop'"), null);
});

test('brokenCommandSignature detects npx tsc stub and spaced pytest prefix', async () => {
    const { brokenCommandSignature } = await import('./lib.mjs');
    const tscOut = 'npm warn exec The following package was not found and will be installed: tsc@2.0.4\nThis is not the tsc command you are looking for';
    assert.match(brokenCommandSignature(1, tscOut), /tsc/);
    const pytestSpaced = 'python -m pytest: error: unrecognized arguments: --cov=. --cov-report=';
    assert.ok(brokenCommandSignature(4, pytestSpaced));
    const pytestSimple = 'pytest: error: unrecognized arguments: x';
    assert.ok(brokenCommandSignature(4, pytestSimple));
    assert.equal(brokenCommandSignature(1, 'FAIL tests/a.test.js\nAssertionError: 1 !== 2'), null);
});

test('briefProblem rejects __init__.py in test:', async () => {
    const { briefProblem } = await import('./lib.mjs');
    const fm = (test) => `---\nrepo: x\nissue: 1\nallow: src/a.py\ntest: ${test}\nmaxLines: 120\n---\n`;
    assert.match(briefProblem(fm('docker run --rm x pytest tests/__init__.py') + '## Goal\nAdd test\n'), /__init__/);
    assert.equal(briefProblem(fm('docker run --rm x pytest tests/test_a.py') + '## Goal\nAdd test\n'), null);
});


test('allowProblem: depends: [] means no dependency, like none', () => {
    assert.equal(allowProblem({ depends: '[]' }), null);
    assert.equal(allowProblem({ depends: '[ ]' }), null);
    assert.match(allowProblem({ depends: '"fire#444"' }), /no parseable reference/);
});

test('allowProblem: deny-listed paths are rejected', () => {
    assert.match(allowProblem({ allow: 'src/a.js,.github/workflows/ci.yml' }), /\.github\/workflows\/ci\.yml/);
    assert.match(allowProblem({ allow: 'package-lock.json' }), /always denies/);
    assert.match(allowProblem({ allow: 'src\\a.js' }), /backslashes/);
    assert.match(allowProblem({ allow: './src/a.js' }), /repo-relative POSIX/);
    assert.equal(allowProblem({ allow: 'src/a.js,docs/b.md', depends: '#12, other#3' }), null);
    assert.match(allowProblem({ depends: '"#12"' }), /no parseable reference/);
    assert.equal(allowProblem({ depends: 'none' }), null);
    assert.equal(allowProblem({}), null);
});

test('validateBriefMeta rejects allow with denied path', async () => {
    const { validateBriefMeta } = await import('./lib.mjs');
    const brief = `---\nrepo: fire\nissue: 5\ntest: npm test\nallow: .github/workflows/x.yml\n---\n## Goal\nx`;
    assert.match(validateBriefMeta(brief, 'fire', 5), /always denies/);
});

test('parseBrief: a YAML flow-list allow is read as a comma list', () => {
    const b = '---\nrepo: games\nissue: 465\nallow: [".github/workflows/journeys.yml", \'src/a.js\']\n---\nbody';
    assert.equal(parseBrief(b).meta.allow, '.github/workflows/journeys.yml, src/a.js');
    assert.equal(parseBrief('---\nallow: src/a.js, src/b.js\n---\n').meta.allow, 'src/a.js, src/b.js');
});

test('allowProblem: a denied path in a flow-list allow is caught', () => {
    const { meta } = parseBrief('---\nrepo: games\nissue: 465\nallow: [".github/workflows/journeys.yml"]\n---\n');
    assert.match(allowProblem(meta), /gate always denies/);
});

test('parseBrief: an empty or comma-quoted flow-list allow is rejected, not widened', () => {
    assert.match(allowProblem(parseBrief('---\nallow: []\n---\n').meta), /is empty/);
    assert.match(allowProblem(parseBrief('---\nallow: ["src/report, tests/, final.js"]\n---\n').meta), /containing a comma/);
    assert.equal(allowProblem(parseBrief('---\nallow: ["src/a.js", "src/b.js"]\n---\n').meta), null);
});

test('parseBrief: flow-list allow rejects malformed quoting and keeps only nonempty scopes', () => {
    assert.match(allowProblem(parseBrief('---\nallow: ["src/a.js"x, "b.js"]\n---\n').meta), /malformed/);
    assert.match(allowProblem(parseBrief('---\nallow: ["src/a.js]\n---\n').meta), /malformed/);
    assert.match(allowProblem(parseBrief('---\nallow: [src/"a.js"]\n---\n').meta), /malformed/);
    assert.match(allowProblem(parseBrief('---\nallow: ["a\\"b.js"]\n---\n').meta), /malformed/);
    assert.match(allowProblem(parseBrief('---\nallow: ["  ", ""]\n---\n').meta), /is empty/);
    assert.equal(parseBrief('---\nallow: ["  src/a.js ", "", b.js]\n---\n').meta.allow, 'src/a.js, b.js');
});

test('parseBrief: ambiguous bare name in flow-list allow is rejected (slug)', () => {
    const fm = (allow) => '---\nrepo: x\nissue: 1\nallow: ' + allow + '\n---\nbody';
    const meta = parseBrief(fm('[slug]')).meta;
    assert.ok(meta.allowInvalid && meta.allowInvalid.includes('ambiguous'), JSON.stringify(meta));
    assert.equal(allowProblem(meta), meta.allowInvalid);
});

test('parseBrief: ambiguous bare name in flow-list allow is rejected (...id)', () => {
    const fm = (allow) => '---\nrepo: x\nissue: 1\nallow: ' + allow + '\n---\nbody';
    const meta = parseBrief(fm('[...id]')).meta;
    assert.ok(meta.allowInvalid && meta.allowInvalid.includes('ambiguous'), JSON.stringify(meta));
    assert.equal(allowProblem(meta), meta.allowInvalid);
});

test('parseBrief: [a.js] -> meta.allow === a.js, no allowInvalid', () => {
    const fm = (allow) => '---\nrepo: x\nissue: 1\nallow: ' + allow + '\n---\nbody';
    const meta = parseBrief(fm('[a.js]')).meta;
    assert.equal(meta.allow, 'a.js');
    assert.equal(meta.allowInvalid, undefined);
});

test('parseBrief: ["slug"] -> meta.allow === slug, no allowInvalid', () => {
    const fm = (allow) => '---\nrepo: x\nissue: 1\nallow: ' + allow + '\n---\nbody';
    const meta = parseBrief(fm('["slug"]')).meta;
    assert.equal(meta.allow, 'slug');
    assert.equal(meta.allowInvalid, undefined);
});

test('parseBrief: [src/a.js, src/b.js] -> meta.allow === src/a.js, src/b.js', () => {
    const fm = (allow) => '---\nrepo: x\nissue: 1\nallow: ' + allow + '\n---\nbody';
    const meta = parseBrief(fm('[src/a.js, src/b.js]')).meta;
    assert.equal(meta.allow, 'src/a.js, src/b.js');
    assert.equal(meta.allowInvalid, undefined);
});
