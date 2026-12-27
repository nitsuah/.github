// The answer shapes here are copied from real drafter answers that the feeder refused (2026-12-27).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { missingImports, snapFinds, tidyTitle } from './feed-repair.mjs';
import { draftProblems } from './feed-lib.mjs';
import { parseDraft } from './feed-tasks.mjs';

const head = ['TITLE: feat(rts/game): add shadow function', 'WHY: Missing shadow() that returns ellipse shadow parameters for a worker.'];
const tests = ['TESTS:', '- shadow(5, 20) gives { cx: 5, cy: 30 }', '- shadow(0, 0) gives { cx: 0, cy: 10 }'];
const body = 'export function shadow(x, y) {\n  return { cx: x, cy: y + 10 };\n}';

test('a new file written after a closed empty block is read as that file', () => {
    const text = [...head, 'FILE: a/shadow.ts', '<<<<<<< FIND', '>>>>>>> REPLACE', body, '', 'FILE: a/__tests__/shadow.test.ts', '<<<<<<< FIND', '>>>>>>> REPLACE', 'test();', '', ...tests].join('\n');
    const d = parseDraft(text);
    assert.equal(d.unread, undefined);
    assert.deepEqual(d.edits.map((e) => e.file), ['a/shadow.ts', 'a/__tests__/shadow.test.ts']);
    assert.deepEqual(d.edits[0], { file: 'a/shadow.ts', find: '', replace: body });
    d.edits.pop(); // the loop drops the test file block
    assert.deepEqual(draftProblems(d, { 'a/shadow.ts': null }), []);
});

test('a second REPLACE marker or a repeated closer around a new file is read the same way', () => {
    const d = parseDraft([...head, 'FILE: a/shadow.ts', '<<<<<<< FIND', '>>>>>>> REPLACE', '```ts', body, '```', '>>>>>>> REPLACE', ...tests].join('\n'));
    assert.deepEqual(d.edits, [{ file: 'a/shadow.ts', find: '', replace: body }]);
    assert.equal(d.unread, undefined);
});

test('<<<<<<< REPLACE as the middle line is read as =======', () => {
    const d = parseDraft([...head, 'FILE: a.js', '<<<<<<< FIND', 'const a = 1;', '<<<<<<< REPLACE', 'const a = 2;', '>>>>>>> REPLACE', ...tests].join('\n'));
    assert.deepEqual(d.edits, [{ file: 'a.js', find: 'const a = 1;', replace: 'const a = 2;' }]);
});

test('an empty block with nothing after it, and a block with no middle line, stay unread', () => {
    for (const lines of [['<<<<<<< FIND', '>>>>>>> REPLACE'], ['<<<<<<< FIND', 'const a = 1;', '>>>>>>> REPLACE']]) {
        const d = parseDraft([...head, 'FILE: a.js', ...lines, ...tests].join('\n'));
        assert.deepEqual([d.edits.length, d.unread], [0, 1], lines.join());
    }
});

test('tidyTitle fits a path or spaced scope and a long subject, and leaves other faults alone', () => {
    assert.equal(tidyTitle('feat(rts/hooks): add touch-first unit selection hook'), 'feat(hooks): add touch-first unit selection hook');
    assert.equal(tidyTitle('refactor(scripts/render.mjs): use Playwright Chromium'), 'refactor(render): use Playwright Chromium');
    assert.equal(tidyTitle('feat(rts map units): add a torso component'), 'feat(rts-map-units): add a torso component');
    const long = tidyTitle(`feat(map): ${'draw the worker body '.repeat(8)}`);
    assert.ok(long.length <= 'feat(map): '.length + 90 && long.endsWith(' draw'), long);
    assert.equal(tidyTitle('Add a thing to the game'), 'Add a thing to the game', 'no type is invented');
    assert.equal(tidyTitle('fix: short'), 'fix: short');
});

test('snapFinds rewrites a FIND that differs only in indentation, and only when one place fits', () => {
    const py = 'class A:\n    def f(self):\n        return 1\n';
    const [e] = snapFinds([{ file: 'a.py', find: 'def f(self):\n    return 1', replace: 'def f(self):\n    return 2' }], { 'a.py': py });
    assert.deepEqual(e, { file: 'a.py', find: '    def f(self):\n        return 1', replace: '    def f(self):\n        return 2' });
    const same = (find, text, replace = 'x') => assert.deepEqual(snapFinds([{ file: 'a', find, replace }], { a: text }), [{ file: 'a', find, replace }]);
    same('return 1', '  return 1;\n'); // other text, not only spacing
    same('go();', '  go();\n    go();\n'); // two places
    same('if x:\nreturn 1', '  if x:\n      return 1\n'); // the indent is not one shift
    same('  a();', 'a();\n', 'b();'); // the new code is indented less than the block it came from
});

test('a second block without its FILE line goes to the one file that holds its FIND once', () => {
    const contents = { 'a.js': 'const a = 1;\nconst b = 1;\n', 'b.js': 'const c = 1;\n' };
    const block = (find, to) => ['<<<<<<< FIND', find, '=======', to, '>>>>>>> REPLACE'];
    const d = parseDraft([...head, 'FILE: a.js', ...block('const a = 1;', 'const a = 2;'), ...block('const c = 1;', 'const c = 2;'), ...tests].join('\n'), contents);
    assert.deepEqual(d.edits.map((e) => e.file), ['a.js', 'b.js']);
    assert.equal(d.unread, undefined);
    for (const find of ['const', 'const z = 1;']) {
        const bad = parseDraft([...head, ...block(find, 'x'), ...tests].join('\n'), contents);
        assert.deepEqual([bad.edits.length, bad.unread], [0, 1], find);
    }
});

test('a missing end line is supplied before the test list or the next file, and SEARCH reads as FIND', () => {
    const d = parseDraft([...head, 'FILE: a.js', '```js', '<<<<<<< SEARCH', 'const a = 1;', '=======', 'const a = 2;', '```', '', 'FILE: b.js', '<<<<<<< FIND', 'const c = 1;', '<<<<<<< REPLACE', 'const c = 2;', '```', ...tests].join('\n'));
    assert.deepEqual(d.edits, [{ file: 'a.js', find: 'const a = 1;', replace: 'const a = 2;' }, { file: 'b.js', find: 'const c = 1;', replace: 'const c = 2;' }]);
    assert.equal(d.unread, undefined);
    assert.equal(d.tests.length, 2);
    const cut = parseDraft([...head, 'FILE: a.js', '<<<<<<< FIND', 'const a = 1;', '=======', 'const a ='].join('\n'));
    assert.deepEqual([cut.edits.length, cut.unread], [0, 1], 'an answer that just stops is not closed');
});

test('the === heading copied into a FILE line is dropped', () => {
    const d = parseDraft([...head, 'FILE: === a/shadow.ts', '<<<<<<< FIND', '>>>>>>> REPLACE', body, ...tests].join('\n'));
    assert.deepEqual(d.edits, [{ file: 'a/shadow.ts', find: '', replace: body }]);
});

test('a kept <type> placeholder in the title is read as the type', () => {
    assert.equal(tidyTitle('<fix>(rsi): remove the early exit'), 'fix(rsi): remove the early exit');
});

test('missingImports refuses a new relative import with no file behind it, and only that', () => {
    const tree = ['imps/ci-guard.mjs', 'imps/guards/ci-guard.mjs', 'app/[id]/page.tsx', 'app/lib/index.ts', 'app/a.ts'];
    const add = (file, replace, find = '') => missingImports([{ file, find, replace }], tree, 'app/new.ts');
    assert.match(add('imps/ci-guard.mjs', "import { config } from './config.mjs';")[0], /imports \.\/config\.mjs/);
    assert.equal(add('imps/ci-guard.mjs', "const x = require('../gone');").length, 1);
    assert.deepEqual(add('imps/ci-guard.mjs', "import { main } from './guards/ci-guard.mjs';\nimport fs from 'node:fs';"), []);
    assert.deepEqual(add('app/[id]/page.tsx', "import '../lib';\nimport a from '../a.js';\nimport n from '../new';"), []);
    assert.deepEqual(add('app/a.ts', "import x from './was';", "import x from './was';"), [], 'it was there before the edit');
});
