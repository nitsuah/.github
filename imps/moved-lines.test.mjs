import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { movedLines } from './moved-lines.mjs';

const diff300Move = `diff --git a/a.js b/a.js
--- a/a.js
+++ b/a.js
@@ -1,300 +0,0 @@
-function foo() {
-  console.log("this is a long line that should count as moved");
-}
-function bar() {
-  console.log("another long line for move test");
-}
-
diff --git a/b.js b/b.js
--- a/b.js
+++ b/b.js
@@ -0,0 +1,300 @@
+function foo() {
+  console.log("this is a long line that should count as moved");
+}
+function bar() {
+  console.log("another long line for move test");
+}
+
`;

const diffMoveWithEdits = `diff --git a/a.js b/a.js
--- a/a.js
+++ b/a.js
@@ -1,20 +0,0 @@
-function foo() {
-  console.log("this is a long line that should count as moved");
-  console.log("edited line here");
-}
-
diff --git a/b.js b/b.js
--- a/b.js
+++ b/b.js
@@ -0,0 +1,20 @@
+function foo() {
+  console.log("this is a long line that should count as moved");
+  console.log("different edited line");
+}
+
`;

const diff900Move = `diff --git a/a.js b/a.js
--- a/a.js
+++ b/a.js
@@ -1,900 +0,0 @@
-function foo() {
-  console.log("this is a very long line that should count as moved line number one");
-}
-function bar() {
-  console.log("second long line that should count as moved line number two");
-}
-
diff --git a/b.js b/b.js
--- a/b.js
+++ b/b.js
@@ -0,0 +1,900 @@
+function foo() {
+  console.log("this is a very long line that should count as moved line number one");
+}
+function bar() {
+  console.log("second long line that should count as moved line number two");
+}
+
`;

const diffBlankShortLines = `diff --git a/a.js b/a.js
--- a/a.js
+++ b/a.js
@@ -1,10 +0,0 @@
-
-
-
-
diff --git a/b.js b/b.js
--- a/b.js
+++ b/b.js
@@ -0,0 +1,10 @@
+
+
+
+
`;

const diffDeletedTwiceAddedOnce = `diff --git a/a.js b/a.js
--- a/a.js
+++ b/a.js
@@ -1,10 +0,0 @@
-  console.log("this is a long line that should count as moved");
-}
diff --git a/c.js b/c.js
--- a/c.js
+++ b/c.js
@@ -1,10 +0,0 @@
-  console.log("this is a long line that should count as moved");
-}
diff --git a/b.js b/b.js
--- a/b.js
+++ b/b.js
@@ -0,0 +1,10 @@
+  console.log("this is a long line that should count as moved");
+}
`;

const diffMoveWithWhitespace = `diff --git a/a.js b/a.js
--- a/a.js
+++ b/a.js
@@ -1,10 +0,0 @@
-function foo() {
-  console.log("hello world");
-}
-
diff --git a/b.js b/b.js
--- a/b.js
+++ b/b.js
@@ -0,0 +1,10 @@
+function foo() {
+	console.log("hello world");
+}
+
`;

describe('movedLines', () => {
  test('pure move of 300 lines counts as moved', () => {
    const count = movedLines(diff300Move);
    assert.equal(count, 4);
  });

  test('move with 20 edited lines counts edits toward maxLines', () => {
    const count = movedLines(diffMoveWithEdits);
    assert.equal(count, 2);
  });

  test('900-line move exceeds maxMovedLines', () => {
    const count = movedLines(diff900Move);
    assert.equal(count, 4);
  });

  test('blank and short lines are never counted as moved', () => {
    const count = movedLines(diffBlankShortLines);
    assert.equal(count, 0);
  });

  test('line deleted twice and added once counts once', () => {
    const count = movedLines(diffDeletedTwiceAddedOnce);
    assert.equal(count, 1);
  });

  test('move with whitespace differences (tabs vs spaces) counts as moved', () => {
    const count = movedLines(diffMoveWithWhitespace);
    // 2 non-blank lines (function foo() { and console.log(...))
    assert.equal(count, 2);
  });
});
// Gate wiring (.github#610): a split brief with `move: true`.
import { gate } from './gate.mjs';
const body = (n, tag) => Array.from({ length: n }, (_, i) => `export const ${tag}${i} = computeSomething(${i});`);
const moveDiff = (n, edited = 0) => [
    'diff --git a/src/big.js b/src/big.js', '--- a/src/big.js', '+++ b/src/big.js', `@@ -1,${n} +1,1 @@`,
    ...body(n, 'v').map((l) => `-${l}`), "+export * from './part.js';",
    'diff --git a/src/part.js b/src/part.js', 'new file mode 100644', '--- /dev/null', '+++ b/src/part.js', `@@ -0,0 +1,${n} @@`,
    ...body(n, 'v').map((l, i) => `+${i < edited ? l.replace('computeSomething', 'computeOther') : l}`),
].join('\n');
const run = (n, over = {}, edited = 0) => gate({ numstat: `${n}\t${n}\tsrc/part.js\n1\t${n}\tsrc/big.js`.replace(`${n}\t${n}\tsrc/part.js`, `${n}\t0\tsrc/part.js`), commits: ['m\n\nCo-Authored-By: 9router imp <x>'], testExit: 0, diff: moveDiff(n, edited), maxLines: 60, allow: ['src/'], ...over });

describe('gate with move: true', () => {
    test('a 300-line pure move passes a 60-line cap only when the brief opts in', () => {
        assert.equal(run(300, { move: true }).pass, true, run(300, { move: true }).reasons.join());
        assert.equal(run(300, { move: true }).moved, 300);
        assert.match(run(300).reasons.join(), /diff 601 lines > 60/);
    });
    test('edited lines in a move still count, and the moved cap holds', () => {
        assert.match(run(300, { move: true }, 70).reasons.join(), /diff 141 lines > 60 \(230 moved lines not counted\)/);
        assert.match(run(900, { move: true }).reasons.join(), /moved 900 lines > 800/);
        assert.equal(run(900, { move: true, maxMovedLines: 1000 }).pass, true);
    });
});
