import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lintBrief } from './brieflint.mjs';
import { briefProblem, parseBrief } from './brief.mjs';
import { epicFiles, epicFinished, epicItem, epicPrompt, moveBrief, moveProblem, parseMove } from './feed-epic.mjs';
import { promotionVerdict, sensitiveTerm } from './groom/groom-promote.mjs';

const owner = 'nitsuah';
const run = (cmd) => `docker run --rm -v "{wt}:/app" -v imp-nm-fire:/app/node_modules -w /app node:22 sh -c "npm ci && ${cmd}"`;
const recipe = { test: run('npx vitest run {tests}'), lint: run('npx eslint {files}'), ext: '.test.mjs' };
const body = `Index of every file over 1,000 lines.

## Index
| File | Lines now | Lines Nov 1 | Commits (60 d) | Priority | Suggested split by responsibility |
|---|---:|---:|---:|---|---|
| \`app/index.html\` | 1,940 | 1,879 | 37 | P1 | needs a design decision |
| \`app/lib/side-gig.js\` | 1,688 | 1,504 | 20 | P1 | eBay sync, tax rows |
| \`app/styles.css\` | 1,200 | 1,100 | 5 | P3 (CSS) | tokens |
| \`app/lib/tables/dashboard.js\` | 1,015 | 896 | 11 | P2 | charts, tables |
| \`app/lib/gone.js\` | 1,100 | 1,100 | 2 | P1 | removed since |

Footer text.`;
const tree = ['app/index.html', 'app/lib/side-gig.js', 'app/styles.css', 'app/lib/tables/dashboard.js', 'app/lib/other.js', 'tests/unit/side-gig.test.mjs'];
const src = 'app/lib/side-gig.js';
const text = 'import { a } from "./a.js";\n\nexport function syncEbay(rows) {\n    return rows;\n}\n\nconst taxRow = (r) => r;\nexport class Ledger {}\n';
const m = parseMove('MOVE: syncEbay, taxRow, Ledger\nNEW: app/lib/side-gig-ebay.js\nTEST: tests/unit/side-gig.test.mjs');

test('epicItem takes only the owner\'s file-split epics', () => {
    const issue = (over = {}) => ({ number: 788, title: 'refactor: split files over 1,000 lines', body, author: { login: 'Nitsuah' }, labels: [{ name: 'imp:epic' }], ...over });
    assert.deepEqual(epicItem(issue(), owner), { key: 'epic-788', parent: 788, title: 'refactor: split files over 1,000 lines', text: `refactor: split files over 1,000 lines\n${body}` });
    assert.equal(epicItem(issue({ labels: [] }), owner), null);
    assert.equal(epicItem(issue({ author: { login: 'stranger' } }), owner), null, 'its text goes into a prompt');
    assert.equal(epicItem(issue({ title: 'epic: campaign mode' }), owner), null);
});

test('epicFiles lists code files still in the tree, P1 before P2, without markup, styles or P3', () => {
    assert.deepEqual(epicFiles(body, tree), ['app/lib/side-gig.js', 'app/lib/tables/dashboard.js']);
    assert.deepEqual(epicFiles('no table here', tree), []);
});

test('epicFiles on a table with File but no Priority treats missing as P2', () => {
    const body2 = `## Index
| File | Lines | Commits since 2026-10-04 | Plan |
|---|---:|---:|---|
| \`imps/a.mjs\` | 100 | 5 | split |
| \`imps/b.md\` | 200 | 3 | doc |
| \`imps/c.mjs\` | 300 | 2 | refactor |`;
    const tree2 = ['imps/a.mjs', 'imps/b.md', 'imps/c.mjs', 'imps/d.mjs'];
    assert.deepEqual(epicFiles(body2, tree2), ['imps/a.mjs', 'imps/c.mjs']);
});

test('epicFiles ignores a Completed table before the Index table', () => {
    const body3 = `## Completed
| File | Status |
|---|---|
| \`imps/x.mjs\` | done |
| \`imps/y.mjs\` | done |

## Index
| File | Lines | Priority |
|---|---:|---|
| \`imps/a.mjs\` | 100 | P1 |
| \`imps/c.mjs\` | 300 | P2 |`;
    const tree3 = ['imps/a.mjs', 'imps/b.mjs', 'imps/c.mjs', 'imps/x.mjs', 'imps/y.mjs'];
    assert.deepEqual(epicFiles(body3, tree3), ['imps/a.mjs', 'imps/c.mjs']);
});

test('the prompt asks for MOVE, NEW and TEST about the file, with line numbers', () => {
    const p = epicPrompt({ repo: 'fire', file: src, text, epic: body, recipe });
    for (const s of ['MOVE: <the names', 'NEW: <path', 'TEST: <an existing test file', 'ending in .test.mjs', '`app/lib/side-gig.js` in fire is too big', '3: export function syncEbay(rows) {']) assert.ok(p.includes(s), s);
});

test('parseMove reads names, the new path and the test, and NONE', () => {
    assert.deepEqual(m, { names: ['syncEbay', 'taxRow', 'Ledger'], create: 'app/lib/side-gig-ebay.js', test: 'tests/unit/side-gig.test.mjs' });
    assert.deepEqual(parseMove('**MOVE:** `syncEbay()`\nNEW: x.js\nTEST: t.test.mjs').names, ['syncEbay']);
    assert.deepEqual(parseMove('NONE: the file is one class'), { none: 'the file is one class' });
});

test('moveProblem checks every name is declared, the new file sits beside the old one, and the test fits', () => {
    const why = (over) => moveProblem({ ...m, ...over }, tree, src, recipe, text);
    assert.equal(why({}), null);
    assert.match(why({ create: 'app/lib/other.js' }), /exists already/);
    assert.match(why({ create: 'app/side-gig-ebay.js' }), /beside app\/lib\/side-gig\.js/);
    assert.match(why({ create: 'app/lib/side-gig-ebay.ts' }), /same extension/);
    assert.match(why({ names: ['syncEbay', 'makeUp'] }), /not declared at top level in app\/lib\/side-gig\.js: makeUp/);
    assert.match(moveProblem({ ...m, names: ['inner'] }, tree, src, recipe, `${text}export function outer() {\n    const inner = 1;\n}\n`), /not declared at top level.*: inner/);
    assert.match(why({ test: 'tests/unit/side-gig.test.ts' }), /does not fit/);
    assert.match(why({ test: 'spec/new.test.mjs' }), /no tests live beside/);
    assert.equal(moveProblem({ none: 'one class' }, tree, src, recipe, text), 'one class');
});

test('epicFinished only when every listed file was read and is at or under the threshold', () => {
    assert.equal(epicFinished(['a.js', 'b.js'], { 'a.js': 900, 'b.js': 1000 }, 1000), true);
    assert.equal(epicFinished(['a.js', 'b.js'], { 'a.js': 900, 'b.js': 1001 }, 1000), false);
    assert.equal(epicFinished(['a.js', 'b.js'], { 'a.js': 900, 'b.js': null }, 1000), false, 'an unreadable file is not finished');
    assert.equal(epicFinished(['a.js', 'b.js'], { 'a.js': 900 }, 1000), false, 'a file never read is not finished');
    assert.equal(epicFinished([], {}, 1000), false, 'an epic with no listed code files is not closed');
});

test('moveBrief is a move brief the kit accepts, with the recipe commands and the three files', () => {
    const b = moveBrief({ repo: 'fire', issue: 812, src, m, recipe });
    const { meta } = parseBrief(b);
    assert.equal(meta.move, 'true');
    assert.equal(meta.maxMovedLines, '800');
    assert.equal(meta.allow, 'app/lib/side-gig.js,app/lib/side-gig-ebay.js,tests/unit/side-gig.test.mjs');
    assert.equal(meta.test, run('npx vitest run tests/unit/side-gig.test.mjs'));
    assert.equal(meta.lint, run('npx eslint app/lib/side-gig.js app/lib/side-gig-ebay.js tests/unit/side-gig.test.mjs'));
    assert.match(b, /`syncEbay`, `taxRow`, `Ledger`/);
    assert.match(b, /from `\.\/side-gig-ebay`/);
    assert.equal(briefProblem(b), null);
    assert.deepEqual(lintBrief(b).problems, []);
});

test('moveBrief passes promotionVerdict with ownerKeywordHold: true (no "signature" trigger)', () => {
    const b = moveBrief({ repo: 'fire', issue: 812, src, m, recipe });
    const issue = { number: 812, title: 'refactor: split files over 1,000 lines', body: '', author: 'Nitsuah', labels: [{ name: 'imp:epic' }], repo: 'fire' };
    const verdict = promotionVerdict({ briefText: b, issue, owner: 'nitsuah', trustedAuthors: ['nitsuah'], ownerKeywordHold: true, maxLines: 180, enabled: true, poster: 'nitsuah', briefAuthors: ['nitsuah'], exists: () => true, read: () => '' });
    assert.ok(!sensitiveTerm(b), 'brief contains no sensitive terms');
    assert.ok(verdict.promote, `brief should be promotable: ${verdict.reasons.join(', ')}`);
});
