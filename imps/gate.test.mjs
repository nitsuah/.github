// node --test imps/*.test.mjs   (no deps)
// Tests for gate.mjs, imported through lib.mjs (moved unchanged out of lib.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gate, shouldPromptCommitRecovery, verifyCommitRecovery, closesIssue, duplicateImpPrs, prGuard, parseBrief, withKind, effectiveMaxLines, isSizeOnlyFailure, TEST_PATH, humanOnlyPaths, riskClass, maxRisk } from './lib.mjs';

const ok = 'fix(privacy): strip nav row\n\nFixes #166\n\nCo-Authored-By: 9router imp <noreply@anthropic.com>';

test('gate passes a small in-scope tested diff', () => {
    const g = gate({ numstat: '6\t0\tapp/lib/privacy.js\n20\t0\tapp/lib/privacy.test.js\n1\t0\tdocs/CHANGELOG.md', commits: [ok], testExit: 0, maxLines: 40, allow: ['app/lib/', 'docs/CHANGELOG.md'] });
    assert.equal(g.pass, true, g.reasons.join());
    assert.equal(g.lines, 27);
});

test('gate uses full base..HEAD numstat for size, ignoring legacy sizeNumstat', () => {
    // Small 41-line Imp diff + large formatter rewrite = 1,672 total
    const impNumstat = '20\t21\tapp/lib/feature.js';
    const formatterNumstat = '800\t831\tapp/lib/legacy.js';
    const fullNumstat = `${impNumstat}\n${formatterNumstat}`;
    const g = gate({ numstat: fullNumstat, sizeNumstat: impNumstat, commits: [ok], testExit: 0, maxLines: 150, allow: ['app/lib/'] });
    assert.equal(g.pass, false);
    assert.ok(g.reasons.includes('diff 1672 lines > 150'));
    assert.equal(g.lines, 1672);
});

test('gate fails on size, scope, deny paths, trailer and tests', () => {
    const g = gate({
        numstat: '70\t59\tapp/lib/privacy.js\n1\t0\t.github/workflows/x.yml\n3\t1\tapp/app.js',
        commits: ['fix: x'], testExit: 1, maxLines: 40, allow: ['app/lib/'],
    });
    assert.equal(g.pass, false);
    assert.ok(g.reasons.includes('diff 134 lines > 40'));
    assert.ok(g.reasons.includes('denied path .github/workflows/x.yml'));
    assert.ok(g.reasons.includes('outside scope app/app.js'));
    assert.ok(g.reasons.includes('commit missing imp trailer'));
    assert.ok(g.reasons.includes('tests exit 1'));
    assert.deepEqual(gate({ numstat: '', commits: [], testExit: null }).reasons, ['no commits', 'tests not run']);
    assert.ok(gate({ numstat: '1\t0\tyarn.lock\n1\t0\tsub/pnpm-lock.yaml', commits: [ok], testExit: 0 }).reasons.includes('denied path yarn.lock'));
    assert.ok(gate({ numstat: '1\t0\tsub/pnpm-lock.yaml', commits: [ok], testExit: 0 }).reasons.includes('denied path sub/pnpm-lock.yaml'));
    for (const path of ['Cargo.lock', 'uv.lock', 'poetry.lock', 'Pipfile.lock', 'composer.lock', 'Gemfile.lock', 'go.sum', 'mix.lock', 'pubspec.lock', 'Podfile.lock', 'gradle.lockfile', 'packages.lock.json', 'Package.resolved', 'flake.lock', 'deno.lock']) {
        const denied = gate({ numstat: `1\t0\t${path}`, commits: [ok], testExit: 0 });
        assert.ok(denied.reasons.includes(`denied path ${path}`), `${path} is not denied`);
    }
    assert.ok(gate({ numstat: '1\t0\ta.js', commits: [ok], testExit: 0, maxLines: NaN }).reasons.includes('diff 1 lines > NaN'));
    // A runner formatter commit counts for scope, not for the size budget.
    const f = gate({ numstat: '20\t0\tapp/lib/a.js\n20\t0\tapp/lib/b.js', commits: [ok], testExit: 0, maxLines: 40, allow: ['app/lib/'] });
    assert.equal(f.pass, true, f.reasons.join());
    assert.equal(f.lines, 40);
});

test('gate rejects a dirty worktree even when commits exist', () => {
    const committedDirty = gate({
        numstat: '1\t0\tapp/lib/privacy.js',
        commits: [ok],
        testExit: 0,
        dirty: true,
        maxLines: 10,
        allow: ['app/lib/'],
    });
    assert.equal(committedDirty.pass, false);
    assert.deepEqual(committedDirty.reasons, ['edits left uncommitted']);

    const noCommitDirty = gate({ numstat: '', commits: [], testExit: null, dirty: true });
    assert.deepEqual(noCommitDirty.reasons, ['edits left uncommitted']);

    const cleanNoCommit = gate({ numstat: '', commits: [], testExit: null, dirty: false });
    assert.deepEqual(cleanNoCommit.reasons, ['no commits', 'tests not run']);
});

test('gate rejects unresolved conflict markers in added diff lines', () => {
    const ok = 'fix: test\n\nCo-Authored-By: imp <noreply@anthropic.com>';
    // Added line with <<<<<<< marker
    const diff1 = `diff --git a/app/lib/a.js b/app/lib/a.js
index 123..456 100644
--- a/app/lib/a.js
+++ b/app/lib/a.js
@@ -1,3 +1,5 @@
 function foo() {
+<<<<<<< HEAD
+    return 1;
+=======
+    return 2;
+>>>>>>> branch
 }
`;
    const g1 = gate({ numstat: '5\t0\tapp/lib/a.js', commits: [ok], testExit: 0, diff: diff1 });
    assert.equal(g1.pass, false);
    assert.ok(g1.reasons.includes('unresolved conflict marker in app/lib/a.js'));

    // Multiple markers in same file
    const diff2 = `diff --git a/app/lib/b.js b/app/lib/b.js
index 123..456 100644
--- a/app/lib/b.js
+++ b/app/lib/b.js
@@ -1,2 +1,6 @@
 function bar() {
+<<<<<<< HEAD
+    return 1;
+=======
+    return 2;
+>>>>>>> branch
 }
`;
    const g2 = gate({ numstat: '5\t0\tapp/lib/b.js', commits: [ok], testExit: 0, diff: diff2 });
    assert.equal(g2.pass, false);
    assert.ok(g2.reasons.includes('unresolved conflict marker in app/lib/b.js'));

    // Multiple files with markers
    const diff3 = `diff --git a/app/lib/a.js b/app/lib/a.js
index 123..456 100644
--- a/app/lib/a.js
+++ b/app/lib/a.js
@@ -1,3 +1,5 @@
 function foo() {
+<<<<<<< HEAD
+    return 1;
+=======
+    return 2;
+>>>>>>> branch
 }
diff --git a/app/lib/c.js b/app/lib/c.js
index 123..456 100644
--- a/app/lib/c.js
+++ b/app/lib/c.js
@@ -1,2 +1,4 @@
 function baz() {
+>>>>>>> other
 }
`;
    const g3 = gate({ numstat: '5\t0\tapp/lib/a.js\n3\t0\tapp/lib/c.js', commits: [ok], testExit: 0, diff: diff3 });
    assert.equal(g3.pass, false);
    assert.equal(g3.reasons.filter(r => r.startsWith('unresolved conflict marker')).length, 2);
    assert.ok(g3.reasons.includes('unresolved conflict marker in app/lib/a.js'));
    assert.ok(g3.reasons.includes('unresolved conflict marker in app/lib/c.js'));

    // False positive: marker text inside a normal added source string (not a conflict marker)
    const diff4 = `diff --git a/app/lib/d.js b/app/lib/d.js
index 123..456 100644
--- a/app/lib/d.js
+++ b/app/lib/d.js
@@ -1,2 +1,4 @@
 function qux() {
+    const msg = '<<<<<<< This is not a marker';
+    console.log(msg);
 }
`;
    const g4 = gate({ numstat: '3\t0\tapp/lib/d.js', commits: [ok], testExit: 0, diff: diff4 });
    assert.equal(g4.pass, true, g4.reasons.join());

    // False positive: marker in removed line (not added)
    const diff5 = `diff --git a/app/lib/e.js b/app/lib/e.js
index 123..456 100644
--- a/app/lib/e.js
+++ b/app/lib/e.js
@@ -1,4 +1,2 @@
 function quux() {
-<<<<<<< HEAD
-    return 1;
-=======
-    return 2;
 }
`;
    const g5 = gate({ numstat: '0\t4\tapp/lib/e.js', commits: [ok], testExit: 0, diff: diff5 });
    assert.equal(g5.pass, true, g5.reasons.join());

    // False positive: marker in context line (not added)
    const diff6 = `diff --git a/app/lib/f.js b/app/lib/f.js
index 123..456 100644
--- a/app/lib/f.js
+++ b/app/lib/f.js
@@ -1,5 +1,6 @@
 function corge() {
+    return 3;
     <<<<<<< HEAD
     return 1;
     =======
     return 2;
     >>>>>>> branch
 }
`;
    const g6 = gate({ numstat: '1\t0\tapp/lib/f.js', commits: [ok], testExit: 0, diff: diff6 });
    assert.equal(g6.pass, true, g6.reasons.join());

    // False positive: +++ header line that happens to contain marker-like text
    const diff7 = `diff --git a/app/lib/g.js b/app/lib/g.js
index 123..456 100644
--- a/app/lib/g.js
+++ b/app/lib/g.js<<<<<<< header
@@ -1,2 +1,3 @@
 function grault() {
+    return 1;
 }
`;
    const g7 = gate({ numstat: '1\t0\tapp/lib/g.js', commits: [ok], testExit: 0, diff: diff7 });
    assert.equal(g7.pass, true, g7.reasons.join());

    // No diff provided - should not crash
    const g8 = gate({ numstat: '1\t0\ta.js', commits: [ok], testExit: 0 });
    assert.equal(g8.pass, true);

    // Empty diff
    const g9 = gate({ numstat: '', commits: [ok], testExit: 0, diff: '' });
    assert.equal(g9.pass, true);
});

test('gate decodes quoted UTF-8 paths and keeps added header-like lines in hunk', () => {
    const ok = 'fix: test\n\nCo-Authored-By: imp <noreply@anthropic.com>';
    const diff = `diff --git "a/app/./lib/naïve-quoted\\303\\251.js" "b/app/./lib/naïve-quoted\\303\\251.js"
--- "a/app/./lib/naïve-quoted\\303\\251.js"
+++ "b/app/./lib/naïve-quoted\\303\\251.js"
@@ -1 +1,2 @@
+<<<<<<< HEAD
+conflict
diff --git a/app/lib/active.js b/app/lib/active.js
--- a/app/lib/active.js
+++ b/app/lib/active.js
@@ -1,1 +1,4 @@
-old
\\ No newline at end of file
+--- a/app/lib/not-old.js
++++ b/app/lib/not-new.js
+>>>>>>> branch
+conflict
`;
    const g = gate({
        numstat: '2\t0\tapp/lib/naïve-quotedé.js\n4\t1\tapp/lib/active.js',
        commits: [ok],
        testExit: 0,
        diff,
    });
    assert.deepEqual(g.reasons, [
        'unresolved conflict marker in app/lib/active.js',
        'unresolved conflict marker in app/lib/naïve-quotedé.js',
    ]);
});
// Exact-seven-equals separator rule: ======= with optional trailing whitespace matches
test('gate detects exact-seven-equals conflict separator in added lines', () => {
    const ok = 'fix: test\n\nCo-Authored-By: imp <noreply@anthropic.com>';

    // ======= with trailing spaces - should match
    const diff1 = `diff --git a/app/lib/a.js b/app/lib/a.js
index 123..456 100644
--- a/app/lib/a.js
+++ b/app/lib/a.js
@@ -1,2 +1,4 @@
 function foo() {
+=======
+    return 2;
 }
`;
    const g1 = gate({ numstat: '3\t0\tapp/lib/a.js', commits: [ok], testExit: 0, diff: diff1 });
    assert.equal(g1.pass, false);
    assert.ok(g1.reasons.includes('unresolved conflict marker in app/lib/a.js'));

    // ======= with trailing tabs - should match
    const diff2 = `diff --git a/app/lib/b.js b/app/lib/b.js
index 123..456 100644
--- a/app/lib/b.js
+++ b/app/lib/b.js
@@ -1,2 +1,4 @@
 function bar() {
+=======
+    return 2;
 }
`;
    const g2 = gate({ numstat: '3\t0\tapp/lib/b.js', commits: [ok], testExit: 0, diff: diff2 });
    assert.equal(g2.pass, false);
    assert.ok(g2.reasons.includes('unresolved conflict marker in app/lib/b.js'));

    // ======= alone on line - should match
    const diff3 = `diff --git a/app/lib/c.js b/app/lib/c.js
index 123..456 100644
--- a/app/lib/c.js
+++ b/app/lib/c.js
@@ -1,2 +1,4 @@
 function baz() {
+=======
 }
`;
    const g3 = gate({ numstat: '2\t0\tapp/lib/c.js', commits: [ok], testExit: 0, diff: diff3 });
    assert.equal(g3.pass, false);
    assert.ok(g3.reasons.includes('unresolved conflict marker in app/lib/c.js'));
});

// Eight or more equals - should NOT match (not a conflict separator)
test('gate does not flag eight-or-more equals as conflict marker', () => {
    const ok = 'fix: test\n\nCo-Authored-By: imp <noreply@anthropic.com>';

    // ======== (8 equals) - should NOT match
    const diff1 = `diff --git a/app/lib/a.js b/app/lib/a.js
index 123..456 100644
--- a/app/lib/a.js
+++ b/app/lib/a.js
@@ -1,2 +1,4 @@
 function foo() {
+========
 }
`;
    const g1 = gate({ numstat: '2\t0\tapp/lib/a.js', commits: [ok], testExit: 0, diff: diff1 });
    assert.equal(g1.pass, true, g1.reasons.join());

    // ========= (9 equals) - should NOT match
    const diff2 = `diff --git a/app/lib/b.js b/app/lib/b.js
index 123..456 100644
--- a/app/lib/b.js
+++ b/app/lib/b.js
@@ -1,2 +1,4 @@
 function bar() {
+=========
 }
`;
    const g2 = gate({ numstat: '2\t0\tapp/lib/b.js', commits: [ok], testExit: 0, diff: diff2 });
    assert.equal(g2.pass, true, g2.reasons.join());

    // ========== (10 equals) - should NOT match
    const diff3 = `diff --git a/app/lib/c.js b/app/lib/c.js
index 123..456 100644
--- a/app/lib/c.js
+++ b/app/lib/c.js
@@ -1,2 +1,4 @@
 function baz() {
+==========
 }
`;
    const g3 = gate({ numstat: '2\t0\tapp/lib/c.js', commits: [ok], testExit: 0, diff: diff3 });
    assert.equal(g3.pass, true, g3.reasons.join());

    // ======= with text after (not just whitespace) - should NOT match as exact separator
    // but should still match as <<<<<<< pattern (since it starts with =======)
    // Actually, our rule is: content.startsWith('=======') AND matches /^=======\s*$/
    // So ======= text would NOT match the exact separator but would match the startsWith
    // Wait - the code checks: isExactSeparator = content.startsWith('=======') && !content.startsWith('========') && /^=======\s*$/.test(content)
    // So =======text would NOT pass isExactSeparator because of the regex
    // But content.startsWith('=======') is true, so we need to check...
    // Actually the logic is: content.startsWith('<<<<<<< ') || isExactSeparator || content.startsWith('>>>>>>> ')
    // So =======text would match startsWith('=======') but NOT isExactSeparator
    // BUT wait - the old code had: content.startsWith('=======') - which would match =======text
    // The new code: content.startsWith('<<<<<<< ') || isExactSeparator || content.startsWith('>>>>>>> ')
    // where isExactSeparator requires /^=======\s*$/
    // So =======text would NOT match anymore - that's correct behavior

    const diff4 = `diff --git a/app/lib/d.js b/app/lib/d.js
index 123..456 100644
--- a/app/lib/d.js
+++ b/app/lib/d.js
@@ -1,2 +1,4 @@
 function qux() {
+======= not a separator
 }
`;
    const g4 = gate({ numstat: '2\t0\tapp/lib/d.js', commits: [ok], testExit: 0, diff: diff4 });
    assert.equal(g4.pass, true, g4.reasons.join()); // Should pass - not an exact separator
});

test('commit recovery prompts once only when the worktree is dirty', () => {
    assert.equal(shouldPromptCommitRecovery({ dirty: true }), true);
    assert.equal(shouldPromptCommitRecovery({ dirty: false }), false);
    assert.equal(shouldPromptCommitRecovery({ dirty: true, attempted: true }), false);
    assert.equal(shouldPromptCommitRecovery({}), false);
});

test('commit recovery requires exactly one non-empty commit, clean status, and the exact trailer', () => {
    assert.deepEqual(verifyCommitRecovery({ beforeHead: 'old', afterHead: 'new', commitCount: 1, dirty: false, changed: true, trailerValid: true }), {
        pass: true, newCommit: true, exactlyOneCommit: true, clean: true, hasChanges: true, trailerValid: true, reason: null,
    });
    assert.deepEqual(verifyCommitRecovery({ beforeHead: 'same', afterHead: 'same', commitCount: 0, dirty: false, changed: true, trailerValid: true }), {
        pass: false, newCommit: false, exactlyOneCommit: false, clean: true, hasChanges: true, trailerValid: true, reason: 'no new commit',
    });
    assert.deepEqual(verifyCommitRecovery({ beforeHead: 'old', afterHead: 'new', commitCount: 2, dirty: false, changed: true, trailerValid: true }), {
        pass: false, newCommit: true, exactlyOneCommit: false, clean: true, hasChanges: true, trailerValid: true, reason: 'expected exactly one new commit, found 2',
    });
    assert.deepEqual(verifyCommitRecovery({ beforeHead: 'old', afterHead: 'new', commitCount: 1, dirty: true, changed: true, trailerValid: true }), {
        pass: false, newCommit: true, exactlyOneCommit: true, clean: false, hasChanges: true, trailerValid: true, reason: 'worktree not clean',
    });
    assert.deepEqual(verifyCommitRecovery({ beforeHead: 'old', afterHead: 'new', commitCount: 1, dirty: false, changed: false, trailerValid: true }), {
        pass: false, newCommit: true, exactlyOneCommit: true, clean: true, hasChanges: false, trailerValid: true, reason: 'new commit has no changes',
    });
    assert.deepEqual(verifyCommitRecovery({ beforeHead: 'old', afterHead: 'new', commitCount: 1, dirty: false, changed: true, trailerValid: false }), {
        pass: false, newCommit: true, exactlyOneCommit: true, clean: true, hasChanges: true, trailerValid: false, reason: 'required commit trailer missing or incorrect',
    });
});

test('gate collapses uncommitted edits into one reason (#53)', () => {
    assert.deepEqual(gate({ numstat: '', commits: [], testExit: 0, dirty: true }).reasons, ['edits left uncommitted']);
    assert.deepEqual(gate({ numstat: '', commits: [], testExit: 0 }).reasons, ['no commits']);
    assert.deepEqual(gate({ numstat: '', commits: [], testExit: null, dirty: false }).reasons, ['no commits', 'tests not run']);
    const g = gate({ numstat: '1\t0\ta.js', commits: [], testExit: 0, dirty: true });
    assert.equal(g.pass, false);
    assert.deepEqual(g.reasons, ['edits left uncommitted']);
});

test('gate denies the kit defaults and imps-config at any depth (#57)', () => {
    const ok = 'fix: x\n\nCo-Authored-By: 9router imp <noreply@anthropic.com>';
    for (const p of ['.github/imps-config.yml', 'imps/defaults.mjs', 'config/imps-config.yaml']) {
        const g = gate({ numstat: `1\t1\t${p}`, commits: [ok], testExit: 0 });
        assert.ok(g.reasons.includes(`denied path ${p}`), `${p} not denied: ${g.reasons.join()}`);
        assert.equal(g.pass, false);
    }
    // Kit files other than defaults need a brief that names them in `allow:`.
    assert.equal(gate({ numstat: '1\t1\timps/lib.mjs', commits: [ok], testExit: 0 }).pass, false);
    assert.equal(gate({ numstat: '1\t1\timps/lib.mjs', commits: [ok], testExit: 0, allow: ['imps/lib.mjs'] }).pass, true);
});

test('gate denies CODEOWNERS and, for an unscoped brief, the kit itself', () => {
    const run = (path, allow = []) => gate({ numstat: `1\t0\t${path}`, commits: [ok], testExit: 0, allow }).reasons;
    assert.ok(run('CODEOWNERS').includes('denied path CODEOWNERS'));
    assert.ok(run('docs/CODEOWNERS').includes('denied path docs/CODEOWNERS'));
    assert.ok(run('.github/workflows/ci.yml').includes('denied path .github/workflows/ci.yml'));
    assert.ok(run('.github/imps-config.yml', ['.github/']).includes('denied path .github/imps-config.yml'));
    assert.ok(run('imps/dispatch.mjs').includes('denied path imps/dispatch.mjs'));
    assert.ok(run('imps/defaults.mjs', ['imps/']).includes('denied path imps/defaults.mjs')); // never, even with allow
    assert.deepEqual(run('imps/lib.mjs', ['imps/lib.mjs']), []); // kit self-work names its files in allow
});

test('gate refuses a docs- or screenshot-only diff for a bug fix', () => {
    const run = (numstat, bugfix = true) => gate({ numstat, commits: [ok], testExit: 0, bugfix }).reasons;
    const why = 'no code change (docs/screenshot-only diff) for a bug fix';
    assert.ok(run('5\t0\tTASKS.md\n3\t0\tdocs/CHANGELOG.md').includes(why));
    assert.ok(run('0\t0\ttests/shots/home.png').includes(why));
    assert.ok(!run('5\t0\tTASKS.md\n3\t1\tsrc/app.js').includes(why));
    assert.ok(!run('3\t1\tsrc/app.test.js').includes(why));
    assert.ok(!run('5\t0\tTASKS.md', false).includes(why)); // not a bug fix: docs-only is fine
});

test('review fixes: code under docs/, cross-repo refs, bug label precedence', () => {
    const run = (numstat) => gate({ numstat, commits: [ok], testExit: 0, bugfix: true }).reasons;
    const why = 'no code change (docs/screenshot-only diff) for a bug fix';
    assert.ok(!run('3\t1\tdocs/build.js').includes(why));
    assert.ok(!run('3\t1\tsrc/docs/renderer.js').includes(why));
    assert.ok(run('3\t1\tdocs/guide.md\n1\t0\tdocs/data.json').includes(why));
    // cross-repo refs never match this repo's issue
    assert.ok(!closesIssue('Fixes other/repo#54', 54, 'nitsuah/x'));
    assert.ok(closesIssue('Fixes nitsuah/x#54', 54, 'nitsuah/x'));
    assert.ok(closesIssue('Fixes #54', 54, 'nitsuah/x'));
    assert.deepEqual(duplicateImpPrs([{ repo: 'a', owner: 'o', url: 'u', body: 'Fixes #5' }], [{ repo: 'a', owner: 'o', url: 'm', body: 'Fixes other/a#5' }]), []);
    assert.equal(duplicateImpPrs([{ repo: 'a', owner: 'o', url: 'u', body: 'Fixes #5' }], [{ repo: 'a', owner: 'o', url: 'm', body: 'Fixes o/a#5' }]).length, 1);
    assert.equal(prGuard({ issueState: 'OPEN', issue: 54, slug: 'o/r', mergedPrs: [{ number: 3, body: 'Fixes o/r#54' }] }).ok, false);
    assert.equal(prGuard({ issueState: 'OPEN', issue: 54, slug: 'o/r', mergedPrs: [{ number: 3, body: 'Fixes z/q#54' }] }).ok, true);
    // the bug label wins over a brief's own kind
    assert.equal(parseBrief(withKind('---\nkind: docs\nrepo: a\n---\nbody', ['bug'])).meta.kind, 'bug');
});

test('effectiveMaxLines: a brief cap never goes below the default, and slack is added on top', () => {
    assert.equal(effectiveMaxLines('45'), 180, 'a too-tight cap is lifted to the default');
    assert.equal(effectiveMaxLines(undefined), 180);
    assert.equal(effectiveMaxLines('250'), 250, 'a higher cap is kept');
    assert.equal(effectiveMaxLines('45', '20'), 200, 'slack applies after the floor');
    assert.ok(Number.isNaN(effectiveMaxLines('abc')), 'a non-numeric cap still fails the gate instead of passing');
});

test('gate measures test files against their own budget when one is given', () => {
    // vhs#169: 125 code lines + a 224-line spec failed a 180 cap as one 349-line diff.
    const numstat = '123\t2\tpublic/js/modules/detail-modal.js\n224\t0\ttests_playwright/artwork-link.spec.js';
    const legacy = gate({ numstat, commits: [ok], testExit: 0, maxLines: 180, allow: ['public/', 'tests_playwright/'] });
    assert.equal(legacy.pass, false);
    assert.ok(legacy.reasons.includes('diff 349 lines > 180'));
    const split = gate({ numstat, commits: [ok], testExit: 0, maxLines: 180, maxTestLines: 360, allow: ['public/', 'tests_playwright/'] });
    assert.equal(split.pass, true, split.reasons.join());
    assert.equal(split.codeLines, 125);
    assert.equal(split.testLines, 224);
    const tight = gate({ numstat, commits: [ok], testExit: 0, maxLines: 100, maxTestLines: 200, allow: ['public/', 'tests_playwright/'] });
    assert.deepEqual(tight.reasons, ['diff 125 lines > 100', 'diff 224 lines > 200 (tests)']);
    assert.equal(isSizeOnlyFailure({ pass: false, reasons: tight.reasons }), true);
});

test('effectiveMaxTestLines defaults to twice the code cap and honours a brief value', async () => {
    const { effectiveMaxTestLines } = await import('./lib.mjs');
    assert.equal(effectiveMaxTestLines(undefined, 180), 360);
    assert.equal(effectiveMaxTestLines('90', 180), 360);
    assert.equal(effectiveMaxTestLines('500', 180), 500);
    assert.equal(effectiveMaxTestLines(undefined, 180, 20), 380);
    assert.ok(Number.isNaN(effectiveMaxTestLines('abc', 180)));
});

test('TEST_PATH recognizes test/spec files across languages but not ordinary source files', () => {
    for (const path of ['app/main.test.py', 'src/foo.spec.rb', 'lib/a.test.ts', 'tests/unit/thing.go']) assert.equal(TEST_PATH.test(path), true, path);
    for (const path of ['app/main.py', 'src/foo.js', 'lib/test-helper.ts']) assert.equal(TEST_PATH.test(path), false, path);
});

test('gate exempts human-only paths from scope but not from deny (fire#527)', () => {
    // Pushed branch: the imp's first commit, then two maintainer commits.
    const pushedLog = '\0' + '9router imp\n\napp/lib/tables/dashboard.js\napp/index.html\n\0nitsuah\n\napp/lib/css/layout.css\n\0nitsuah\n\ndocs/CHANGELOG.md\n';
    const humanOnly = humanOnlyPaths(pushedLog, ['app/lib/tables/dashboard.js']);
    assert.deepEqual(humanOnly.sort(), ['app/lib/css/layout.css', 'docs/CHANGELOG.md']);
    const numstat = '1\t0\tapp/index.html\n3\t91\tapp/lib/tables/dashboard.js\n5\t6\tapp/lib/css/layout.css\n2\t0\tdocs/CHANGELOG.md';
    const base = { numstat, commits: [ok], testExit: 0, allow: ['app/lib/tables/', 'app/index.html'] };
    // Nothing exempt (first run, before any push): every path is scoped, as before.
    assert.ok(gate(base).reasons.includes('outside scope docs/CHANGELOG.md'));
    assert.equal(gate({ ...base, humanOnlyPaths: humanOnly }).pass, true);
    // A path the imp changed locally this round counts as the imp's, whoever the
    // commit claims as author: `git commit --author` cannot dodge scope.
    const touched = humanOnlyPaths(pushedLog, ['docs/CHANGELOG.md']);
    assert.deepEqual(touched, ['app/lib/css/layout.css']);
    assert.ok(gate({ ...base, humanOnlyPaths: touched }).reasons.includes('outside scope docs/CHANGELOG.md'));
    // A path the imp also touched on the pushed branch is never exempt.
    assert.deepEqual(humanOnlyPaths(pushedLog + '\0' + '9router imp\n\ndocs/CHANGELOG.md\n'), ['app/lib/css/layout.css']);
    // Fails closed: a name that does not match numstat exactly is not exempt.
    assert.ok(gate({ ...base, numstat: '1\t0\t stray.js', humanOnlyPaths: ['stray.js'] }).reasons.includes('outside scope  stray.js'));
    // A human commit to a denied path still fails the gate.
    assert.ok(gate({ ...base, numstat: numstat + '\n1\t0\tpackage-lock.json', humanOnlyPaths: [...humanOnly, 'package-lock.json'] }).reasons.includes('denied path package-lock.json'));
});

const risk = (...paths) => riskClass(paths);

test('riskClass high: every sensitive path rule', () => {
    for (const path of [
        'src/auth.ts', 'src/mcp-auth.ts', 'app/api/OAuthClient.ts', 'lib/oidc.py', 'lib/useSession.ts', 'src/tokens/refresh.js',
        'src/crypto/hash.go', 'app/secrets.py', 'app/api/payments/route.ts', 'lib/plaidLink.ts', 'server/stripe-webhook.js', 'lib/billing.ts',
        'db/migrations/001_init.py', 'queries/report.sql', 'prisma/schema.prisma',
        '.github/workflows/ci.yml', 'templates/.github/workflows/x.yml', '.github/actions/setup/index.js', 'tools/action.yml',
        'Dockerfile', 'config/Dockerfile.playwright', 'app.dockerfile', 'docker-compose.yml', 'compose.override.yaml',
        'wrangler.toml', 'wrangler.jsonc', 'netlify.toml', 'vercel.json', 'public/_headers', 'public/_redirects', 'infra/cloudflare-tunnel.yml',
        'next.config.mjs', 'src/middleware.ts', 'server/security-headers.js', 'lib/csp.ts',
        '.env', 'api/.env.production', 'security/policy.md', 'tests/security/fixture.test.js', 'CODEOWNERS',
    ]) assert.equal(risk(path), 'high', path);
});

test('riskClass medium: other source, and files that only look sensitive', () => {
    for (const path of [
        'src/app.ts', 'lib/author.ts', 'src/tokenizer.py', 'components/Authorship.tsx', 'src/compose.ts', 'package.json',
        'requirements.txt', 'requirements/base.txt', 'docs/build.js', 'docs/config.yaml', 'assets/logo.svg', 'site/page.mdx',
        'CLAUDE.md', 'imps/PREAMBLE.md', 'skills/imp/SKILL.md', 'tsconfig.json',
    ]) assert.equal(risk(path), 'medium', path);
    assert.equal(risk('docs/README.md', 'src/app.ts'), 'medium', 'the riskiest file decides');
});

test('riskClass low: tests, docs, CHANGELOG and TASKS only, even about sensitive code', () => {
    assert.equal(risk('tests/auth.test.ts', 'src/session.spec.js', 'tests_playwright/oauth.py'), 'low');
    assert.equal(risk('README.md', 'docs/CHANGELOG.md', 'TASKS.md', 'docs/auth-tokens.md', 'docs/shot.png', 'LICENSE', 'notes.txt'), 'low');
});

test('riskClass: lockfile-only dependency changes are high, with a manifest they are medium', () => {
    assert.equal(risk('package-lock.json'), 'high');
    assert.equal(risk('uv.lock', 'docs/CHANGELOG.md'), 'high');
    assert.equal(risk('package.json', 'package-lock.json'), 'medium');
});

test('riskClass: a brief can raise the class, never lower it', () => {
    assert.equal(riskClass(['README.md'], { risk: 'high' }), 'high');
    assert.equal(riskClass(['README.md'], { risk: 'Medium' }), 'medium');
    assert.equal(riskClass(['src/auth.ts'], { risk: 'low' }), 'high');
    assert.equal(riskClass(['src/app.ts'], { risk: 'low' }), 'medium');
    assert.equal(riskClass(['README.md'], { risk: 'hgih' }), 'high', 'an unknown word fails closed');
    assert.equal(riskClass(['README.md'], { risk: '' }), 'low');
    assert.equal(riskClass([]), 'high', 'no paths means the diff is unknown');
    assert.equal(maxRisk(null, undefined), 'low');
});

const gateFor = (paths, allow, extra = {}) => gate({
    numstat: paths.map((p) => `1\t0\t${p}`).join('\n'), commits: ['x\n\nCo-Authored-By: 9router imp <noreply@anthropic.com>'], testExit: 0, allow, ...extra,
});
const unnamed = (g) => g.reasons.filter((r) => r.startsWith('high-risk path'));

test('gate fails a high-risk path that allow: did not name, and reports the class', () => {
    assert.equal(unnamed(gateFor(['src/auth.ts'], ['src/'])).length, 1);
    assert.equal(gateFor(['src/auth.ts'], ['src/']).pass, false);
    assert.equal(unnamed(gateFor(['src/auth.ts'], [])).length, 1, 'no allow list names nothing');
    assert.equal(unnamed(gateFor(['Dockerfile.dev'], ['Dockerfile'])).length, 0, 'the prefix is itself a sensitive area');
    for (const allow of ['src/auth.ts', 'src/auth/', 'src/auth']) {
        const path = allow.endsWith('/') ? 'src/auth/login.ts' : 'src/auth.ts';
        assert.deepEqual(unnamed(gateFor([path], [allow])), [], allow);
    }
    const named = gateFor(['src/auth.ts'], ['src/auth.ts']);
    assert.equal(named.pass, true);
    assert.equal(named.risk, 'high');
    assert.equal(gateFor(['tests/auth.test.ts'], ['tests/']).risk, 'low');
    assert.equal(gateFor(['src/a.ts'], ['src/'], { briefRisk: 'high' }).risk, 'high');
    assert.deepEqual(unnamed(gateFor(['src/auth.ts'], ['src/'], { humanOnlyPaths: ['src/auth.ts'] })), [], 'a human push is not the imp\u2019s doing');
});

test('gate fails a new test file that holds no test', () => {
    const add = (path, lines, mode = 'new file mode 100644\n') => `diff --git a/${path} b/${path}\n${mode}--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => '+' + l).join('\n')}\n`;
    const run = (diff) => gate({ numstat: '9\t0\ta.test.mjs', commits: [ok], testExit: 0, diff }).reasons;
    const setup = ["import test from 'node:test';", "const dir = mkdtempSync(join(tmpdir(), 'lib-test-'));"];
    assert.deepEqual(run(add('a.test.mjs', setup)), ['no test in new test file a.test.mjs']);
    assert.deepEqual(run(add('a.test.mjs', setup) + add('b.mjs', ["test('x', () => {});"])), ['no test in new test file a.test.mjs']);
    assert.deepEqual(run(add('tests/test_a.py', ['import a'])), ['no test in new test file tests/test_a.py']);
    for (const line of ["test('x', () => {});", "it.each(rows)('x', f);", "test.describe('x', () => {", 'def test_a():', 'class TestA(TestCase):', "Deno.test('x', f);", "describe.each`", 'assert.equal(a, 1);', 'if (bad) process.exit(1);'])
        assert.deepEqual(run(add('a.test.mjs', [...setup, line])), [], line);
    assert.deepEqual(run(add('test_a.py', ['x = 1', 'assert x == 1'])), [], 'a Python assert statement');
    assert.deepEqual(run(add('a.test.mjs', ['test', "('x', () => {});"])), [], 'a call over two lines');
    for (const line of ["// TODO: test('x', () => {});", "/* test('x', f); */", '# assert(x)']) assert.equal(run(add('a.test.mjs', [line])).length, 1, line);
    assert.deepEqual(run(add('space b/a.test.mjs', ['x();'])), ['no test in new test file space b/a.test.mjs']);
    assert.deepEqual(run(add('a.test.mjs', ['x();']).replace('a/a.test.mjs b/a.test.mjs', '"a/na\\303\\257ve.test.mjs" "b/na\\303\\257ve.test.mjs"')), ['no test in new test file na\u00efve.test.mjs']);
    assert.deepEqual(run(add('a.test.mjs', ['const a = 1;'], '')), [], 'an existing test file');
    assert.deepEqual(run(add('tests/test_queue_helpers.py', ['import a'])), [], 'a helper named like a test');
    assert.deepEqual(run(add('tests/helpers.mjs', ['export const a = 1;'])), [], 'a helper');
});
