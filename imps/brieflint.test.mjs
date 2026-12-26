// node --test imps/brieflint.test.mjs   (no deps)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gate } from './gate.mjs';
import { codeLines, extractBriefInput, globToRegExp, lintBrief, lintsWholeRepo, testIncludeGlobs } from './brieflint.mjs';
import { briefFromComments, validateBriefMeta } from './lib.mjs';

const brief = (front, body = '## Issue o/r#1\nDo the thing.\n') => `---\nrepo: r\nissue: 1\ntest: docker run x --config config/v.mjs y\nmaxLines: 100\nallow: a.js, a.test.js\n${front}---\n${body}`;
const code = (n) => `~~~js\n${'x();\n'.repeat(n)}~~~\n`;

const targetBrief = (repo, issue) => `---\nrepo: ${repo}\nissue: ${issue}\ntest: node --test imps/brieflint.test.mjs\n---\n## Issue nitsuah/.github#410\nUpdate imps/lib.mjs.\n`;

test('repo metadata accepts bare and explicit default-owner names', () => {
    assert.equal(validateBriefMeta(targetBrief('fire', 166), 'fire', 166), null);
    assert.equal(validateBriefMeta(targetBrief('nitsuah/fire', 166), 'fire', 166), null);
    assert.match(
        validateBriefMeta(targetBrief('other/fire', 166), 'fire', 166),
        /does not match the target repository/,
    );
});

test('repo metadata accepts bare and matching explicit Nitsuah-Labs names', () => {
    assert.equal(validateBriefMeta(targetBrief('nitsuah-io', 632), 'Nitsuah-Labs/nitsuah-io', 632), null);
    assert.equal(validateBriefMeta(targetBrief('Nitsuah-Labs/nitsuah-io', 632), 'Nitsuah-Labs/nitsuah-io', 632), null);
});

test('repo metadata rejects an empty owner in a two-part slug', () => {
    assert.match(
        validateBriefMeta(targetBrief('/nitsuah-io', 632), 'Nitsuah-Labs/nitsuah-io', 632),
        /does not match the target repository/,
    );
});

test('repo metadata rejects a wrong explicit owner and shows the target slug', () => {
    const error = validateBriefMeta(
        targetBrief('nitsuah/nitsuah-io', 632),
        'Nitsuah-Labs/nitsuah-io',
        632,
    );
    assert.match(error, /does not match the target repository/);
    assert.match(error, /repo: Nitsuah-Labs\/nitsuah-io/);
});

test('missing repo diagnostic shows the target owner for org repositories', () => {
    const brief = `---\nissue: 632\ntest: node --test imps/brieflint.test.mjs\n---\n## Issue nitsuah/.github#410\nUpdate imps/lib.mjs.\n`;
    const error = validateBriefMeta(brief, 'Nitsuah-Labs/nitsuah-io', 632);
    assert.match(error, /repo: Nitsuah-Labs\/nitsuah-io/);
});

test('a well-formed brief passes', () => {
    const r = lintBrief(brief(''), { exists: () => true });
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.warnings, []);
});

test('missing keys and a trailing # comment are problems', () => {
    const r = lintBrief('---\nrepo: r\nallow: a.js # why\n---\nbody\n');
    assert.ok(r.problems.includes('missing front matter: test'));
    assert.ok(r.problems.includes('missing front matter: maxLines'));
    assert.ok(r.problems.includes('trailing # comment in allow'));
});

test('a nested ``` fence would truncate the brief and is a problem', () => {
    const r = lintBrief(brief('', '## Issue o/r#1\n```js\nx\n```\n'));
    assert.ok(r.problems.some((p) => p.includes('nested ``` fence')));
});

test('codeLines counts only lines inside ~~~ blocks', () => {
    assert.equal(codeLines(`intro\n${code(3)}text\n${code(2)}`), 5);
});

test('inline code that outgrows maxLines warns with a suggested cap (vigil#359: 56 lines, 136 diff)', () => {
    const r = lintBrief(brief('', `## Issue o/r#1\n${code(56)}`));
    assert.deepEqual(r.problems, []);
    assert.match(r.warnings[0], /56 inline code lines but maxLines 100.*Suggest maxLines: 140/);
    assert.deepEqual(lintBrief(brief('', `## Issue o/r#1\n${code(10)}`)).warnings, []);
});

test('a test config missing on origin/main is a problem; a new allow file is only a warning', () => {
    const r = lintBrief(brief(''), { exists: (p) => p === 'a.js' });
    assert.deepEqual(r.problems, ['test config not on origin/main: config/v.mjs']);
    assert.deepEqual(r.warnings, ['allow path not on origin/main (new file?): a.test.js']);
});

test('a body that talks about a dependency needs a `depends:` line', () => {
    const body = '## Issue o/r#1\nThis needs the helper from #318: if the #318 PR has not merged yet, stop.\n';
    const r = lintBrief(brief('', body));
    assert.ok(r.warnings.some((w) => w.includes('depends:')));
    assert.deepEqual(lintBrief(brief('depends: #318\n', body)).warnings, []);
});

test('body describes move but no move: true warns (kryptos#488)', () => {
    const body = '## Issue o/r#1\nMove helperA from a.js into a2.js.\n';
    const r = lintBrief(brief('', body));
    assert.ok(r.warnings.some((w) => w.includes('move: true')));
});

test('body describes move with move: true has no move warning', () => {
    const body = '## Issue o/r#1\nMove helperA from a.js into a2.js.\n';
    const r = lintBrief(brief('move: true\n', body));
    assert.ok(!r.warnings.some((w) => w.includes('move: true')));
});

test('default body has no move warning', () => {
    const r = lintBrief(brief(''));
    assert.ok(!r.warnings.some((w) => w.includes('move: true')));
});

test('a full marker-first comment extracts and preserves the brief body', () => {
    const source = brief('depends: none\n', '## Issue o/r#1\nPreserve this body exactly.\n');
    const comment = '<!-- imp-brief -->\n' + '\x60\x60\x60markdown\n' + source.trim() + '\n' + '\x60\x60\x60\n';
    const extracted = extractBriefInput(comment);
    assert.equal(extracted.error, null);
    assert.equal(extracted.brief, source.trim() + '\n');

    const r = lintBrief(comment, { exists: () => true });
    assert.deepEqual(r.problems, []);
    assert.equal(r.meta.repo, 'r');
    assert.equal(r.meta.issue, '1');
});

test('a raw marker-first comment matches dispatcher extraction', () => {
    const source = brief('depends: none\n', '## Issue o/r#1\nPreserve this body exactly.\n');
    const comment = '<!-- imp-brief -->\n' + source.trim() + '\n';
    const extracted = extractBriefInput(comment);
    assert.equal(extracted.error, null);
    assert.equal(extracted.brief, source.trim() + '\n');

    const r = lintBrief(comment, { exists: () => true });
    assert.deepEqual(r.problems, []);
    assert.equal(r.meta.repo, 'r');
    assert.equal(r.meta.issue, '1');
});

test('a groom-promoted comment with an intro line before the fence lints clean', () => {
    const source = brief('depends: none\n', '## Issue o/r#1\nPreserve this body exactly.\n');
    const comment = '<!-- imp-brief -->\nGroomed brief, auto-promoted to `imp:ready`. Remove `imp:ready` to stop it.\n'
        + '\x60\x60\x60markdown\n' + source.trim() + '\n' + '\x60\x60\x60\n';
    const extracted = extractBriefInput(comment);
    assert.equal(extracted.error, null);
    assert.equal(extracted.brief, source.trim() + '\n');
    assert.equal(extracted.brief, briefFromComments([{ body: comment, author: { login: 'nitsuah' } }]));
    assert.deepEqual(lintBrief(comment, { exists: () => true }).problems, []);
});

test('front matter before a later fence is still a raw brief with an inner fence', () => {
    const source = brief('', '## Issue o/r#1\n```markdown\nx\n```\n');
    const comment = '<!-- imp-brief -->\n' + source.trim() + '\n';
    assert.equal(extractBriefInput(comment).error, 'raw marker-first brief contains a triple fence; use ~~~ for inner code or wrap the whole brief');
});

test('a raw marker-first brief with an inner triple fence fails closed', () => {
    const source = brief('', '## Issue o/r#1\n```js\nx\n```\n');
    const comment = '<!-- imp-brief -->\n' + source.trim() + '\n';
    const extracted = extractBriefInput(comment);
    assert.equal(extracted.error, 'raw marker-first brief contains a triple fence; use ~~~ for inner code or wrap the whole brief');
    const r = lintBrief(comment);
    assert.deepEqual(r.problems, [extracted.error]);
});

test('a nested triple fence inside a fenced marker-first comment fails closed', () => {
    const source = brief('', '## Issue o/r#1\n```js\nx\n```\n');
    const comment = '<!-- imp-brief -->\n' + '\x60\x60\x60markdown\n' + source.trim() + '\n' + '\x60\x60\x60\n';
    const extracted = extractBriefInput(comment);
    assert.equal(extracted.error, 'nested triple fence inside outer marker-first fence; use ~~~ for inner code');
    const r = lintBrief(comment);
    assert.deepEqual(r.problems, [extracted.error]);
});

test('content after a fenced marker-first brief is rejected', () => {
    const source = brief('').trim();
    const comment = '<!-- imp-brief -->\n' + '\x60\x60\x60markdown\n' + source + '\n' + '\x60\x60\x60\nextra';
    const extracted = extractBriefInput(comment);
    assert.equal(extracted.error, 'content after outer fence');
    const r = lintBrief(comment);
    assert.deepEqual(r.problems, ['content after outer fence']);
});

test('an unclosed marker-first outer fence gets a precise diagnostic', () => {
    const source = brief('').trim();
    const comment = '<!-- imp-brief -->\n' + '\x60\x60\x60markdown\n' + source;
    const extracted = extractBriefInput(comment);
    assert.equal(extracted.error, 'unclosed outer fence');
    const r = lintBrief(comment);
    assert.deepEqual(r.problems, ['unclosed outer fence']);
    assert.equal(r.meta.repo, undefined);
});

test('allow entries the gate always denies or can never match are problems (motor-pool#148 .env.example)', () => {
    const mk = (allow) => lintBrief(brief('').replace('allow: a.js, a.test.js', `allow: ${allow}`)).problems.join('|');
    assert.match(mk('a.js, .env.example'), /always denied.*\.env\.example/);
    assert.match(mk('package-lock.json'), /always denied/);
    assert.match(mk('.github/workflows/x.yml'), /always denied/);
    assert.match(mk('./src/'), /repo-relative/);
    assert.match(mk('src\\\\a.js'), /repo-relative/);
    assert.match(mk('src/**/*.js'), /glob/);
    assert.equal(mk('src/, src/a.js, docs/CHANGELOG.md'), '');
});

test('Next.js bracketed route segments in allow are literal paths, not globs (.github#647)', () => {
    const mk = (allow) => lintBrief(brief('').replace('allow: a.js, a.test.js', `allow: ${allow}`)).problems.join('|');
    assert.equal(mk('app/api/repos/[name]/fix-best-practice/route.ts'), '');
    assert.equal(mk('app/[...slug]/page.tsx, app/[[...slug]]/page.tsx, pages/[id].tsx'), '');
    assert.match(mk('src/*.ts'), /glob/);
    assert.match(mk('src/[a-z].ts'), /glob/);
    assert.match(mk('app/[name]/*.ts'), /glob/);
    assert.match(mk('app/[[id]]/page.tsx'), /glob/);
    // The gate's allow check takes the literal bracket path as written.
    const g = gate({ numstat: '3\t0\tapp/api/repos/[name]/route.ts', commits: ['abc fix'], testExit: 0, allow: ['app/api/repos/[name]/'] });
    assert.ok(!g.reasons.some((r) => r.startsWith('outside scope')), g.reasons.join('; '));
    assert.ok(gate({ numstat: '3\t0\tapp/api/repos/x/route.ts', commits: ['abc fix'], testExit: 0, allow: ['app/api/repos/[name]/'] }).reasons.includes('outside scope app/api/repos/x/route.ts'));
});

test('an unparseable depends: is a problem, a note after ; is fine', () => {
    assert.match(lintBrief(brief('depends: "fire#444"\n')).problems.join(), /no parseable reference/);
    assert.deepEqual(lintBrief(brief('depends: #444; must merge first\n')).problems, []);
});

test('depends: [] (empty YAML list) means no dependency', () => {
    assert.deepEqual(lintBrief(brief('depends: []\n')).problems, []);
    assert.deepEqual(lintBrief(brief('depends: [ ]\n')).problems, []);
    assert.match(lintBrief(brief('depends: "fire#444"\n')).problems.join(), /no parseable reference/);
});

test('test: and lint: must be docker commands', () => {
    // npm test should fail
    const r1 = lintBrief(brief('test: npm test\n'));
    assert.ok(r1.problems.some(p => p.includes('test: must be a docker command')));
    // npx eslint should fail for lint
    const r2 = lintBrief(brief('lint: npx eslint .\n'));
    assert.ok(r2.problems.some(p => p.includes('lint: must be a docker command')));
    // existing brief() helper has docker run test: and should pass
    const r3 = lintBrief(brief(''), { exists: () => true });
    assert.deepEqual(r3.problems.filter(p => p.includes('docker')), []);
    // explicit valid docker commands produce zero problems
    const r4 = lintBrief(brief('test: docker run --rm x\nlint: docker build -t y .\n'), { exists: () => true });
    assert.deepEqual(r4.problems, []);
});

test('briefScore: four measured features, advice never a problem', async () => {
    const { briefScore, BRIEF_SCORE_RATES } = await import('./brieflint.mjs');
    const good = briefScore({ allow: 'src/a.js, tests/a.test.js', test: 'docker run --rm node:22 sh -c "npm ci && npx vitest run tests/a.test.js"', maxLines: '60' }, '## The fix\nIn `src/a.js`, change x.\n## Done when\nok\n');
    assert.equal(good.score, 4);
    assert.equal(good.rate, BRIEF_SCORE_RATES[4]);
    assert.deepEqual(good.warnings, []);
    const bad = briefScore({ allow: 'src/, app/', test: 'docker run --rm node:22 sh -c "npm ci && npm test && npm run build"', maxLines: '200' }, '## The fix\nMake it better.\n');
    assert.equal(bad.score, 0);
    assert.equal(bad.warnings.length, 4);
    assert.match(bad.warnings.join('\n'), /directory/);
    assert.match(bad.warnings.join('\n'), /whole suite/);
    assert.match(bad.warnings.join('\n'), /maxLines 200/);
    const snippet = briefScore({ allow: 'a.js', test: 'docker run x', maxLines: '40' }, '## The fix\n~~~js\nx();\n~~~\n');
    assert.equal(snippet.score, 4);
    const r = lintBrief(brief(''), { exists: () => true });
    assert.equal(typeof r.score, 'number');
    assert.ok(Array.isArray(r.advice));
    assert.deepEqual(r.problems, []);
});

test('vitest file args outside config include globs are problems (motor-pool#313)', () => {
    const testBrief = brief(
        'test: docker run x sh -c "npx vitest run dashboard/tests/a.test.mjs"\n',
        '## Issue o/r#1\nFix it.\n'
    );
    const read = (p) => {
        if (p === 'vitest.config.mjs') return `export default { test: { include: ['test/**/*.test.mjs'] } }`;
        return null;
    };
    const r = lintBrief(testBrief, { read });
    assert.ok(r.problems.some(p => p.includes('test path not collected by vitest include') && p.includes('dashboard/tests/a.test.mjs')));
});

test('vitest file args inside config include globs pass', () => {
    const testBrief = brief(
        'test: docker run x sh -c "npx vitest run test/a.test.mjs"\n',
        '## Issue o/r#1\nFix it.\n'
    );
    const read = (p) => {
        if (p === 'vitest.config.mjs') return `export default { test: { include: ['test/**/*.test.mjs'] } }`;
        return null;
    };
    const r = lintBrief(testBrief, { read });
    assert.deepEqual(r.problems, []);
});

test('no read callback skips vitest include check', () => {
    const testBrief = brief(
        'test: docker run x sh -c "npx vitest run dashboard/tests/a.test.mjs"\n',
        '## Issue o/r#1\nFix it.\n'
    );
    const r = lintBrief(testBrief, { exists: () => true });
    assert.deepEqual(r.problems, []);
});

test('test file not on origin/main is a problem (skyview#326, kryptos#449, motor-pool#348/349)', () => {
    const exists = (p) => p === 'a.js' || p === 'tests/a.test.mjs' || p === 'config.mjs';
    const b = brief('test: docker run x sh -c "npx vitest run tests/new.test.mjs"\n');
    const r = lintBrief(b, { exists });
    assert.ok(r.problems.some((p) => p.includes('test file not on origin/main: tests/new.test.mjs')));
    // Existing test files pass
    const b2 = brief('test: docker run x sh -c "npx vitest run tests/a.test.mjs"\n');
    assert.deepEqual(lintBrief(b2, { exists }).problems, []);
    // --config values are not treated as test files (already checked above)
    const b3 = brief('test: docker run x sh -c "npx vitest run --config config.mjs tests/a.test.mjs"\n');
    assert.deepEqual(lintBrief(b3, { exists }).problems, []);
    // -c config values are not treated as test files
    const b4 = brief('test: docker run x sh -c "npx vitest run -c config.mjs tests/a.test.mjs"\n');
    assert.deepEqual(lintBrief(b4, { exists }).problems, []);
    // .spec files also caught
    const b5 = brief('test: docker run x sh -c "npx vitest run tests/b.spec.ts"\n');
    assert.ok(lintBrief(b5, { exists }).problems.some((p) => p.includes('test file not on origin/main: tests/b.spec.ts')));
    // -t test-name values are not files
    const b6 = brief('test: docker run x sh -c "npx vitest run tests/a.test.mjs -t missing.test.mjs"\n');
    assert.deepEqual(lintBrief(b6, { exists }).problems, []);
    // bare names are vitest substring filters: warning, not a problem
    const r7 = lintBrief(brief('test: docker run x sh -c "npx vitest run a.test.mjs"\n'), { exists });
    assert.deepEqual(r7.problems, []);
    assert.ok(r7.warnings.some((w) => w.includes('substring filter') && w.includes('a.test.mjs')));
});

test('python test files (test_*.py, *_test.py) checked for existence on origin/main', () => {
    const exists = (p) => p === 'a.py' || p === 'tests/test_module.py' || p === 'tests/other_test.py';
    // test_*.py pattern
    const b1 = brief('test: docker run x sh -c "python -m pytest tests/test_new.py"\n');
    const r1 = lintBrief(b1, { exists });
    assert.ok(r1.problems.some((p) => p.includes('test file not on origin/main: tests/test_new.py')));
    // *_test.py pattern
    const b2 = brief('test: docker run x sh -c "python -m pytest tests/new_test.py"\n');
    const r2 = lintBrief(b2, { exists });
    assert.ok(r2.problems.some((p) => p.includes('test file not on origin/main: tests/new_test.py')));
    // existing python test files pass
    const b3 = brief('test: docker run x sh -c "python -m pytest tests/test_module.py"\n');
    assert.deepEqual(lintBrief(b3, { exists }).problems, []);
    const b4 = brief('test: docker run x sh -c "python -m pytest tests/other_test.py"\n');
    assert.deepEqual(lintBrief(b4, { exists }).problems, []);
    // non-test python files not checked
    const b5 = brief('test: docker run x sh -c "python -m pytest tests/module.py"\n');
    assert.deepEqual(lintBrief(b5, { exists }).problems, []);
    // bare python test names are substring filters: warning, not problem
    const r6 = lintBrief(brief('test: docker run x sh -c "python -m pytest test_something.py"\n'), { exists });
    assert.deepEqual(r6.problems, []);
    assert.ok(r6.warnings.some((w) => w.includes('substring filter') && w.includes('test_something.py')));
});

test('general test command file args not on origin/main warn (felguard brief-broken)', () => {
    const exists = (p) => p === 'a.go' || p === 'tests/b_test.go' || p === 'tests/new_test.go' || p === 'tests/new_test.rs' || p === 'NewTest.java' || p === 'missing.ini';
    // Go test file not on origin/main - should warn
    const b1 = brief('test: docker run x sh -c "go test ./tests/new_test.go"\n');
    const r1 = lintBrief(b1, { exists });
    assert.ok(r1.warnings.some((w) => w.includes('test command references path not on origin/main') && w.includes('tests/new_test.go')));
    // Existing go test file - no warning
    const b2 = brief('test: docker run x sh -c "go test ./tests/b_test.go"\n');
    assert.deepEqual(lintBrief(b2, { exists }).warnings.filter(w => w.includes('test command references path not on origin/main')), []);
    // Rust test file not on origin/main - should warn
    const b3 = brief('test: docker run x sh -c "cargo test tests/new_test.rs"\n');
    const r3 = lintBrief(b3, { exists });
    assert.ok(r3.warnings.some((w) => w.includes('test command references path not on origin/main') && w.includes('tests/new_test.rs')));
    // Java test file not on origin/main - should warn
    const b4 = brief('test: docker run x sh -c "mvn test -Dtest=NewTest.java"\n');
    const r4 = lintBrief(b4, { exists });
    assert.ok(r4.warnings.some((w) => w.includes('test command references path not on origin/main') && w.includes('NewTest.java')));
    // Plain config file not on origin/main - should warn (e.g. pytest.ini)
    const b5 = brief('test: docker run x sh -c "pytest --config=missing.ini"\n');
    const r5 = lintBrief(b5, { exists });
}
    assert.ok(r5.warnings.some((w) => w.includes('test command references path not on origin/main') && w.includes('missing.ini')));
    // Flags with = don't trigger false positives
    const b6 = brief('test: docker run x sh -c "npx vitest run tests/a.test.mjs --reporter=verbose"\n');
    assert.deepEqual(lintBrief(b6, { exists }).warnings.filter(w => w.includes('test command references path not on origin/main')), []);
});

test('vitest config with no include array skips the check', () => {
    const testBrief = brief(
        'test: docker run x sh -c "npx vitest run dashboard/tests/a.test.mjs"\n',
        '## Issue o/r#1\nFix it.\n'
    );
    const read = (p) => {
        if (p === 'vitest.config.mjs') return `export default { test: { globals: true } }`;
        return null;
    };
    const r = lintBrief(testBrief, { read });
    assert.deepEqual(r.problems, []);
});

test('globToRegExp converts globs to anchored regexes', async () => {
    const { globToRegExp } = await import('./brieflint.mjs');
    const re = globToRegExp('test/**/*.test.mjs');
    assert.ok(re.test('test/a.test.mjs'));
    assert.ok(re.test('test/x/y.test.mjs'));
    assert.ok(!re.test('dashboard/tests/a.test.mjs'));
    assert.ok(!re.test('test/a.spec.mjs'));
});

test('globToRegExp handles braces and ? without building a RegExp from input', async () => {
    const { globToRegExp } = await import('./brieflint.mjs');
    const re = globToRegExp('src/**/*.{test,spec}.?s');
    assert.ok(re.test('src/a.test.js'));
    assert.ok(re.test('src/x/b.spec.ts'));
    assert.ok(!re.test('src/a.bench.js'));
    assert.ok(globToRegExp('**/*.test.mjs').test('a.test.mjs'));
});

test('testIncludeGlobs reads test.include, not coverage.include, whatever the order', async () => {
    const { testIncludeGlobs } = await import('./brieflint.mjs');
    assert.deepEqual(testIncludeGlobs("export default { test: { coverage: { include: ['src/**'] }, include: ['test/**/*.test.mjs'] } }"), ['test/**/*.test.mjs']);
    assert.deepEqual(testIncludeGlobs("export default { test: { include: ['a/**'], coverage: { include: ['src/**'] } } }"), ['a/**']);
    assert.deepEqual(testIncludeGlobs("export default { test: { coverage: { include: ['src/**'] } } }"), []);
    assert.deepEqual(testIncludeGlobs("export default { include: ['x/**'] }"), []);
});

test('globToRegExp supports character classes', async () => {
    const { globToRegExp } = await import('./brieflint.mjs');
    assert.ok(globToRegExp('test/[abc].test.js').test('test/a.test.js'));
    assert.ok(!globToRegExp('test/[abc].test.js').test('test/d.test.js'));
    assert.ok(globToRegExp('test/[!abc].test.js').test('test/d.test.js'));
    assert.ok(globToRegExp('test/[a-c].test.js').test('test/b.test.js'));
});

test('a bare vitest file-name filter outside include is a warning, not a problem', () => {
    const b = '---\nrepo: r\nissue: 1\ntest: docker run x sh -c "npx vitest run a.test.mjs"\nmaxLines: 100\nallow: a.js\n---\n## Issue o/r#1\nDo the thing in a.js.\n';
    const read = (p) => (p === 'vitest.config.ts' ? "export default { test: { include: ['test/**/*.test.mjs'] } }" : null);
    const r = lintBrief(b, { read });
    assert.ok(!r.problems.some((p) => /not collected/.test(p)));
    assert.ok(r.warnings.some((w) => /not collected.*substring filter/.test(w)));
});

test('vitest config wins over vite config whatever the extension; brace and char-class globs survive extraction (#640)', () => {
    const mk = (file) => '---\nrepo: r\nissue: 1\ntest: docker run x sh -c "npx vitest run ' + file + '"\nmaxLines: 100\nallow: a.js\n---\n## Issue o/r#1\nDo the thing in a.js.\n';
    const cfgs = {
        'vite.config.ts': "export default { test: { include: ['src/**'] } }",
        'vitest.config.mjs': "export default { test: { include: ['test/**/*.{test,spec}.mjs', 'unit/[a-c].test.js'], coverage: { include: ['src/**'] } } }",
    };
    const read = (p) => cfgs[p] ?? null;
    assert.deepEqual(lintBrief(mk('test/a.test.mjs'), { read }).problems, []);
    assert.deepEqual(lintBrief(mk('unit/b.test.js'), { read }).problems, []);
    assert.ok(lintBrief(mk('src/a.test.mjs'), { read }).problems.some((p) => p.includes('test path not collected')));
    const only = (p) => (p === 'vitest.config.ts' ? "export default { test: { include: ['test/[a-c].test.js'] } }" : null);
    assert.deepEqual(lintBrief(mk('test/b.test.js'), { read: only }).problems, []);
    assert.ok(lintBrief(mk('test/z.test.js'), { read: only }).problems.some((p) => p.includes('test path not collected')));
});

test('cd with a quoted directory resolves the vitest config there (#640)', () => {
    const b = '---\nrepo: r\nissue: 1\ntest: sh -c \'cd "my app" && npx vitest run lib/a.test.mjs\'\nmaxLines: 100\nallow: a.js\n---\n## Issue o/r#1\nDo the thing in a.js.\n';
    const seen = [];
    const read = (p) => { seen.push(p); return p === 'my app/vitest.config.mjs' ? "export default { test: { include: ['test/**'] } }" : null; };
    assert.ok(lintBrief(b, { read }).problems.some((p) => p.includes('lib/a.test.mjs')));
    assert.ok(seen.includes('my app/vitest.config.mjs'));
});

test('include arrays with spreads or extglobs skip the check instead of misjudging (#640)', () => {
    const mk = (file) => '---\nrepo: r\nissue: 1\ntest: docker run x sh -c "npx vitest run ' + file + '"\nmaxLines: 100\nallow: a.js\n---\n## Issue o/r#1\nDo the thing in a.js.\n';
    const spread = (p) => (p === 'vitest.config.mjs' ? "const unit = ['test/**/*.test.mjs'];\nexport default { test: { include: [...unit, 'integration/**/*.test.mjs'] } }" : null);
    assert.deepEqual(lintBrief(mk('test/a.test.mjs'), { read: spread }).problems, []);
    const ext = (p) => (p === 'vitest.config.ts' ? "export default { test: { include: ['**/*.{test,spec}.?(c|m)[jt]s?(x)'] } }" : null);
    assert.deepEqual(lintBrief(mk('src/a.test.ts'), { read: ext }).problems, []);
    const commented = (p) => (p === 'vitest.config.ts' ? "export default { test: { include: [\n  // unit\n  'test/**',\n] } }" : null);
    assert.ok(lintBrief(mk('src/a.test.ts'), { read: commented }).problems.some((p) => p.includes('test path not collected')));
});

test('review round 5 evidence: ** stays fast, arrays of objects in nested blocks, cd dir&& without spaces (#640)', () => {
    const deep = Array(60).fill('b').join('/');
    const t0 = Date.now();
    assert.equal(globToRegExp('**/**/**/**/a').test(deep), false);
    assert.ok(Date.now() - t0 < 200);
    assert.deepEqual(testIncludeGlobs("export default { test: { include: ['a/**'], coverage: { include: [ { nested: 1 } ] } } }"), ['a/**']);
    assert.deepEqual(testIncludeGlobs("export default { test: { coverage: { include: [ { nested: 1 } ] }, include: ['a/**'] } }"), ['a/**']);
    const b = '---\nrepo: r\nissue: 1\ntest: sh -c "cd app&&npx vitest run lib/a.test.mjs"\nmaxLines: 100\nallow: a.js\n---\n## Issue o/r#1\nDo the thing in a.js.\n';
    const seen = [];
    lintBrief(b, { read: (p) => { seen.push(p); return null; } });
    assert.ok(seen.includes('app/vitest.config.ts'));
});

test('review round 6: defineConfig, comments, test-level spreads and escaped globs (#640)', () => {
    assert.deepEqual(testIncludeGlobs("import { defineConfig } from 'vitest/config';\nexport default defineConfig({ plugins: [], test: { include: ['unit/**'] } });"), ['unit/**']);
    assert.deepEqual(testIncludeGlobs("export default { test: { include: [/* 'integration/**', */ 'unit/**', // 'e2e/**'\n] } }"), ['unit/**']);
    assert.deepEqual(testIncludeGlobs("// don't\nexport default { test: { include: ['unit/**'] } }"), ['unit/**']);
    assert.deepEqual(testIncludeGlobs("export default { test: { include: ['unit/**'], ...overrides } }"), []);
    const mk = (file) => '---\nrepo: r\nissue: 1\ntest: docker run x sh -c "npx vitest run ' + file + '"\nmaxLines: 100\nallow: a.js\n---\n## Issue o/r#1\nDo the thing in a.js.\n';
    const esc = (p) => (p === 'vitest.config.ts' ? String.raw`export default { test: { include: ['test/[\\]]x.test.js'] } }` : null);
    assert.deepEqual(lintBrief(mk('test/]x.test.js'), { read: esc }).problems, []);
    const cm = (p) => (p === 'vitest.config.ts' ? "export default { test: { include: [/* 'integration/**', */ 'unit/**'] } }" : null);
    assert.ok(lintBrief(mk('integration/a.test.mjs'), { read: cm }).problems.some((p) => p.includes('test path not collected')));
    assert.deepEqual(lintBrief(mk('unit/a.test.mjs'), { read: cm }).problems, []);
});

test('vitest -c short config flag skips the include check; sh -c wrapper does not (#640)', () => {
    const read = (p) => (p === 'vitest.config.mjs' ? "export default { test: { include: ['test/**/*.test.mjs'] } }" : null);
    const mk = (cmd) => brief(`test: ${cmd}\n`, '## Issue o/r#1\nFix it.\n');
    for (const cmd of ['docker run x sh -c "npx vitest run -c custom.config.ts lib/a.test.mjs"', 'docker run x sh -c "npx vitest run -c=custom.config.ts lib/a.test.mjs"']) {
        assert.deepEqual(lintBrief(mk(cmd), { read }).problems.filter((p) => p.includes('test path not collected')), []);
    }
    assert.ok(lintBrief(mk('docker run x sh -c "npx vitest run lib/a.test.mjs"'), { read }).problems.some((p) => p.includes('test path not collected')));
});

test('a later sh -c after vitest is not a vitest -c flag; several test blocks skip (#640)', () => {
    const read = (p) => (p === 'vitest.config.mjs' ? "export default { test: { include: ['test/**/*.test.mjs'] } }" : null);
    const mk = (cmd) => brief(`test: ${cmd}\n`, '## Issue o/r#1\nFix it.\n');
    assert.ok(lintBrief(mk(`docker run x sh -c "npx vitest run lib/a.test.mjs && sh -c 'echo done'"`), { read }).problems.some((p) => p.includes('test path not collected')));
    assert.deepEqual(testIncludeGlobs("const defaults = { test: { include: ['unit/**'] } };\nexport default { test: { include: ['integration/**'] } };"), []);
});

test('quoted test path does not hide a later vitest -c; defaults before export are skipped (#640)', () => {
    const mk = (cmd) => '---\nrepo: r\nissue: 1\ntest: ' + cmd + '\nmaxLines: 100\nallow: a.js\n---\n## Issue o/r#1\nDo the thing in a.js.\n';
    const read = (p) => (p === 'vitest.config.ts' ? "export default { test: { include: ['test/**'] } }" : null);
    const custom = lintBrief(mk("npx vitest run 'lib/a.test.mjs' -c custom.config.ts"), { read });
    assert.ok(!custom.problems.some((p) => p.includes('not collected')), custom.problems.join('; '));
    const wrapped = lintBrief(mk('docker run x sh -c "npx vitest run lib/a.test.mjs" && sh -c "echo -c x"'), { read });
    assert.ok(wrapped.problems.some((p) => p.includes('not collected')), 'later sh -c must not skip the check');
    assert.deepEqual(testIncludeGlobs("const defaults = { test: { include: ['unit/**'] } };\nexport default {};"), []);
    assert.deepEqual(testIncludeGlobs("module.exports = { test: { include: ['unit/**'] } };"), ['unit/**']);
    assert.deepEqual(testIncludeGlobs("{ test: { include: ['unit/**'] } }"), []);
});

test('review round 10: only the vitest invocation args and the inline exported config count (#640)', () => {
    const mk = (cmd) => '---\nrepo: r\nissue: 1\ntest: ' + cmd + '\nmaxLines: 100\nallow: a.js\n---\n## Issue o/r#1\nDo the thing in a.js.\n';
    const read = (p) => (p === 'vitest.config.ts' ? "export default { test: { include: ['test/**'] } }" : null);
    const notCollected = (r) => r.problems.some((p) => p.includes('not collected'));
    assert.ok(!notCollected(lintBrief(mk('docker run x sh -c "npx vitest run lib/a.test.mjs \'-c\' custom.config.ts"'), { read })), 'quoted -c skips');
    assert.ok(!notCollected(lintBrief(mk('docker run x sh -c "npx vitest run test/a.test.mjs && node --test scripts/b.test.mjs"'), { read })), 'node --test file is not vitest\'s');
    assert.ok(notCollected(lintBrief(mk('docker run x sh -c "npx vitest run lib/a.test.mjs && node --test scripts/b.test.mjs"'), { read })), 'vitest path still checked');
    assert.deepEqual(testIncludeGlobs("export default {};\nconst defaults = { test: { include: ['unit/**'] } };"), []);
    assert.deepEqual(testIncludeGlobs("const overrides = { a: 1 };\nexport default { test: { include: ['unit/**'] }, ...overrides };"), []);
    assert.deepEqual(testIncludeGlobs("export default defineConfig({ test: { include: ['unit/**'] } });"), ['unit/**']);
});

test('review round 11: escaped wrapper quotes skip; only a top-level test block counts (#640)', () => {
    const mk = (cmd) => '---\nrepo: r\nissue: 1\ntest: ' + cmd + '\nmaxLines: 100\nallow: a.js\n---\n## Issue o/r#1\nDo the thing in a.js.\n';
    const read = (p) => (p === 'vitest.config.ts' ? "export default { test: { include: ['test/**'] } }" : null);
    const notCollected = (r) => r.problems.some((p) => p.includes('not collected'));
    assert.ok(!notCollected(lintBrief(mk('docker run x sh -c "npx vitest run lib/a.test.mjs \\"-c\\" custom.config.ts"'), { read })), 'escaped quotes skip');
    assert.deepEqual(testIncludeGlobs("export default { define: { defaults: { test: { include: ['unit/**'] } } } };"), []);
    assert.deepEqual(testIncludeGlobs("export default { plugins: [], test: { include: ['unit/**'] } };"), ['unit/**']);
});

test('review round 12: option values are not test-file args (#640)', () => {
    const mk = (cmd) => '---\nrepo: r\nissue: 1\ntest: ' + cmd + '\nmaxLines: 100\nallow: a.js\n---\n## Issue o/r#1\nDo the thing in a.js.\n';
    const read = (p) => (p === 'vitest.config.ts' ? "export default { test: { include: ['test/**'] } }" : null);
    const notCollected = (r) => r.problems.some((p) => p.includes('not collected'));
    assert.ok(!notCollected(lintBrief(mk('npx vitest run test/a.test.mjs -t lib/b.test.mjs'), { read })), '-t value is a name pattern');
    assert.ok(notCollected(lintBrief(mk('npx vitest run --reporter=dot lib/a.test.mjs'), { read })), 'positional path still checked');
});

test('lint: that lints the whole repo is a problem (#704)', () => {
    const wholeRepo = (front) => lintBrief(brief(front)).problems.some((p) => p.includes('whole repo'));
    assert.ok(wholeRepo('lint: docker run --rm x sh -c "npm ci && npm run lint"\n'), 'npm run lint');
    assert.ok(wholeRepo('lint: docker run --rm x npx eslint .\n'), 'eslint .');
    assert.ok(wholeRepo('lint: docker run --rm x ruff check .\n'), 'ruff check .');
    assert.ok(!wholeRepo('lint: docker run --rm x npx eslint --config c.mjs app/a.js tests/a.test.mjs\n'), 'named files');
    assert.ok(!wholeRepo('lint: docker run --rm x npm run lint:css\n'), 'lint:css script');
    assert.ok(!wholeRepo(''), 'no lint:');
});

test('review: whole-repo lint: behind options, chains and similar script names (#704)', () => {
    assert.ok(lintsWholeRepo('docker run --rm x ruff check --fix .'), 'ruff option before .');
    assert.ok(lintsWholeRepo('docker run --rm x npx eslint --config config/eslint.config.mjs .'), 'config value is not a target');
    assert.ok(lintsWholeRepo('docker run --rm x sh -c "npx eslint .&& echo done"'), 'separator right after .');
    assert.ok(lintsWholeRepo('docker run --rm x sh -c "npx eslint app/a.js && npx eslint . app/b.js"'), 'file target does not cancel .');
    assert.ok(!lintsWholeRepo('docker run --rm x npm run lint-staged'), 'lint-staged is another script');
    assert.ok(!lintsWholeRepo('docker run --rm x npm run lint -- app/a.js'), 'npm run lint with named files');
    assert.ok(!lintsWholeRepo('docker run --rm x ruff check app/a.py'), 'ruff on a file');
    const start = Date.now();
    assert.ok(!lintsWholeRepo('docker run --rm x npx eslint' + ' --fix'.repeat(5000) + ' app/a.js'));
    assert.ok(Date.now() - start < 1000, 'bounded on long option runs');
});

test('## The fix that hedges its target is a problem (#706)', () => {
    const hedged = (body) => lintBrief(brief('', '## Issue o/r#1\nDo the thing in a.js.\n' + body)).problems.some((p) => p.includes('hedges'));
    assert.ok(hedged('## The fix\nIn `renderDashboard()` or equivalent render function, wrap the value.\n'), 'or equivalent');
    assert.ok(hedged('## The fix\nEdit app/a.js (or similar template)\n'), 'or similar');
    assert.ok(!hedged('## The fix\nEdit `app/a.js`, function `render()`.\n'), 'exact target');
    assert.ok(!hedged('## Why\nAn or equivalent fix failed.\n\n## The fix\nEdit `app/a.js`, function `render()`.\n'), 'only ## Why hedges');
});

// The brief-broken runs of 2026-12: a command shaped for another repo.
test('a command that cannot run in this repo is a problem at write time, with the command to use', () => {
    const cmd = (k, c) => `---\nrepo: r\nissue: 1\n${k}: docker run --rm node:22 sh -c "${c}"\nmaxLines: 60\nallow: a.js\n---\nx\n`;
    const has = (files) => ({ exists: (p) => files.includes(p) });
    const found = (text, o) => lintBrief(text, o).problems.join('\n');
    assert.match(found(cmd('test', 'npm ci && npm test'), has(['pnpm-lock.yaml'])), /use: .*pnpm install --frozen-lockfile && npm test/);
    assert.match(found(cmd('test', 'npm ci && npx vitest run a.test.ts'), has(['package-lock.json', 'config/vitest.config.ts'])), /vitest run --config config\/vitest\.config\.ts/);
    assert.doesNotMatch(found(cmd('test', 'npm ci && npm test'), has(['package-lock.json'])), /will not run/);
    assert.match(found(cmd('lint', 'npm ci && npx semgrep --error'), {}), /semgrep is not an npm program/);
});
