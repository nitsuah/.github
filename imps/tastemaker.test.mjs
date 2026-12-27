import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTasks } from './feed-tasks.mjs';
import { slicePrompt, splitItem } from './feed-slice.mjs';
import { TASTE_MARK, parseTaste, stepsProblem, tasteBody, tasteCandidates, tasteProblem, tasteRecord, tasteSkipReason } from './tastemaker.mjs';

const md = `- [ ] [2027-Q1] UI/UX interactivity improvements: micro-interactions and card layouts.
- [ ] Add a dark and light mode toggle.
- [ ] Owner decision on hosted read-only Stripe (#598).
- [ ] Retire Netlify leftovers after the site is deleted.
- [ ] Decide whether personal.json keeps its references.
- [ ] Campaign mode Phase 1: 3 hand-crafted scenarios with scripted objectives.
- [ ] Per-user login with session cookies.`;
const items = parseTasks(md);

const answer = `ITEM: 2
TITLE: Add a light and dark theme toggle to the header
DECISION: Put a sun/moon icon button at the right end of the header, after the nav links. It switches the root data-theme between "light" and "dark", starts from the system setting, and remembers the choice in localStorage under "theme". Both themes use the existing --bg and --fg tokens, so no new colours.
IN: the toggle button, the theme hook and its persistence.
OUT: per-page themes and a third high-contrast theme.
ACCEPTANCE:
- useTheme() returns "dark" when the system prefers dark and nothing is stored
- toggleTheme() flips the value and writes it to localStorage "theme"
- the header renders a button with aria-label "Toggle theme"
SLICES:
1. Add app/lib/theme.js with useTheme() and toggleTheme(), with tests.
2. Render the toggle button in app/components/Header.jsx using useTheme().`;

test('tasteSkipReason leaves product and design calls, and keeps the owner\'s own calls for the owner', () => {
    const why = items.map((i) => tasteSkipReason(i));
    assert.equal(why[0], null, 'a roadmap-quarter item is design work');
    assert.equal(why[1], null);
    assert.match(why[2], /owner/);
    assert.match(why[3], /netlify|retire/i);
    assert.match(why[4], /decide whether/i);
    assert.equal(why[5], null, 'a phase of a feature is design work');
    assert.match(why[6], /sensitive/);
});

test('tasteSkipReason additional cases for replaced owner-only phrases', () => {
    const extraItems = [
        { text: 'Add a delete button to each saved search row' },
        { text: 'Show a live preview of the card while editing' },
        { text: 'Owner decides the launch price' },
        { text: 'Delete the user account after 30 days' },
        { text: 'Family budget view groups members' },
    ];
    assert.equal(tasteSkipReason(extraItems[0]), null, 'delete button is product work');
    assert.equal(tasteSkipReason(extraItems[1]), null, 'live preview is product work');
    assert.match(tasteSkipReason(extraItems[2]), /owner/, 'owner decides matches owner');
    assert.match(tasteSkipReason(extraItems[3]), /owner/, 'delete user account is owner call');
    assert.equal(tasteSkipReason(extraItems[4]), null, 'family budget is product work');
});

test('tasteCandidates skips what was tasted, refused lately, or refused as a whole list', () => {
    const now = Date.parse('2026-12-05T00:00:00Z');
    const keys = (state) => tasteCandidates(items, { repo: 'fire', state, now }).map((i) => i.title.slice(0, 12));
    assert.deepEqual(keys({}), ['[2027-Q1] UI', 'Add a dark a', 'Campaign mod']);
    assert.deepEqual(keys({ taste: [tasteRecord('fire', items[1], 9, 'x')] }), ['[2027-Q1] UI', 'Campaign mod']);
    assert.deepEqual(keys({ taste: [tasteRecord('vhs', items[1], 9, 'x')] }), ['[2027-Q1] UI', 'Add a dark a', 'Campaign mod']);
    assert.equal(keys({ rejected: { [`fire:taste:${items[5].key}`]: { at: '2026-12-01T00:00:00Z', n: 1 } } }).length, 3, 'one refusal: tried again next pass');
    assert.deepEqual(keys({ rejected: { [`fire:taste:${items[5].key}`]: { at: '2026-12-01T00:00:00Z', n: 3 } } }), ['[2027-Q1] UI', 'Add a dark a']);
    assert.equal(keys({ rejected: { [`fire:taste:${items[5].key}`]: { at: '2026-11-01T00:00:00Z', n: 3 } } }).length, 3, 'tried again after 14 days');
    assert.deepEqual(keys({ rejected: { 'fire:taste': { at: '2026-12-04T00:00:00Z', n: 3 } } }), []);
});

test('parseTaste reads a full spec, and a bad item number or NONE as no spec', () => {
    const t = parseTaste(answer, 3);
    assert.equal(t.item, 1);
    assert.equal(t.title, 'Add a light and dark theme toggle to the header');
    assert.match(t.decision, /^Put a sun\/moon icon button/);
    assert.equal(t.out, 'per-page themes and a third high-contrast theme.');
    assert.equal(t.acceptance.length, 3);
    assert.deepEqual(t.slices.map((s) => s.slice(0, 14)), ['Add app/lib/th', 'Render the tog']);
    assert.equal(tasteProblem(t), null);
    assert.deepEqual(parseTaste('NONE: every item needs hosting', 3), { none: 'every item needs hosting' });
    assert.deepEqual(parseTaste(answer.replace('ITEM: 2', 'ITEM: 7'), 3), { none: 'no item picked' });
    assert.equal(parseTaste(`**ITEM:** 2\n${answer.split('\n').slice(1).join('\n')}`, 3).item, 1, 'markdown around a label');
});

test('tasteProblem refuses a thin, hedging or oversized spec, and one on the owner\'s ground', () => {
    const t = parseTaste(answer, 3);
    const has = (over, re) => assert.match(tasteProblem({ ...t, ...over }), re);
    has({ decision: 'Add a toggle.' }, /too thin/);
    has({ out: '' }, /IN and OUT/);
    has({ acceptance: t.acceptance.slice(0, 2) }, /2 acceptance lines/);
    has({ slices: [t.slices[0]] }, /1 slices/);
    has({ slices: Array(9).fill("x") }, /9 slices/);
    has({ decision: `${t.decision} We could also use a dropdown, depending on feedback.` }, /hedges/);
    has({ decision: `${t.decision} Either way works.` }, /hedges \("Either"\)/);
    has({ decision: `${t.decision} Later we can see whether to add a menu.` }, /hedges \("whether to"\)/);
    assert.equal(tasteProblem({ ...t, decision: `${t.decision} The stored value decides whether the dark theme loads.` }), null);
    assert.equal(parseTaste(answer.replace('ITEM: 2', 'ITEM: #2.'), 3).item, 1);
    has({ slices: [...t.slices, 'Deploy it to production.'] }, /owner's ground \("Deploy"\)/);
    has({ decision: `${t.decision} Remember the theme in the session cookie.` }, /owner's ground \("session"\)/);
    has({ title: 'x'.repeat(91) }, /title/);
});

test('stepsProblem: every step names a file that is there, or a new one in a folder that is', () => {
    const tree = ['app/page.tsx', 'lib/theme.ts', 'tests/theme.test.ts', 'package.json'];
    const bad = (steps, re) => assert.match(stepsProblem(steps, tree), re);
    assert.equal(stepsProblem(['Add `lib/mode.ts` with `next(mode)`.', 'Call it in app/page.tsx, tested in `tests/mode.test.ts`.', 'Extend `lib/mode.ts`.'], tree), null);
    assert.equal(stepsProblem(['Import Card from "@/components/21st.dev" in `app/page.tsx`.'], tree), null, 'an import alias is not a path');
    bad(['Create `src/context/ThemeContext.tsx`.'], /step 1 .* no folder src\/context\//);
    bad(['Edit `lib/theme.ts`.', 'Create streaming options UI component for trailer view'], /step 2 names no file/);
    bad(['Edit `lib/theme.ts`.', 'Run npm test'], /step 2 names no file/);
    bad(['Add `.github/workflows/journeys.yml`.'], /may not touch/);
    const t = parseTaste(answer, 3);
    assert.match(tasteProblem(t, ['README.md']), /step 1/, 'checked when the file list is given');
});

test('the filed issue is sliced, with the calls already made, and a veto stops it', () => {
    const t = parseTaste(answer, 3);
    const body = tasteBody(t, items[1], '2026-12-05');
    assert.ok(body.startsWith(TASTE_MARK));
    assert.match(body, /- \[ \] toggleTheme\(\) flips/);
    assert.match(body, /^2\. Render the toggle/m);
    assert.doesNotMatch(body, /Filed by the imps feeder/, 'a feeder footer would stop the slicer');
    const issue = (labels) => ({ number: 12, title: t.title, body, author: { login: 'nitsuah' }, labels: labels.map((name) => ({ name })) });
    assert.equal(splitItem(issue(['taste', 'imp:split']), 'nitsuah'), null, 'a plan with its own ## Slices is the splitter\'s (split-plan.mjs)');
    // The feeder still slices a taste issue whose plan the splitter cannot read, and follows the calls already made.
    const item = splitItem({ ...issue(['taste', 'imp:split']), body: body.replace('## Slices', '## Steps') }, 'nitsuah');
    assert.equal(item.decided, true);
    assert.equal(item.key, 'issue-12');
    assert.equal(splitItem(issue(['taste', 'imp:split', 'taste:veto']), 'nitsuah'), null);
    assert.equal(splitItem(issue(['imp:split']), 'nitsuah').decided, undefined);
    const prompt = (it) => slicePrompt({ repo: 'fire', item: it, tree: 'a.js', recipe: { ext: '.test.mjs' } });
    assert.match(prompt(item), /calls are made in the work below/);
    assert.doesNotMatch(prompt(item), /No visual changes/);
    assert.match(prompt({ ...item, decided: undefined }), /No visual changes, no new dependencies/);
});

test('design tokens are not credentials, but an API token still is', () => {
    const t = parseTaste(answer, 3);
    assert.equal(tasteProblem({ ...t, decision: `${t.decision} Sizes come from the spacing tokens.` }), null);
    assert.match(tasteProblem({ ...t, decision: `${t.decision} Store the API token in the header.` }), /owner's ground/);
    assert.equal(tasteProblem({ ...t, decision: `${t.decision} The lobby lists each open game session.` }), null);
    assert.match(tasteProblem({ ...t, decision: `${t.decision} Keep the user session for a week.` }), /owner's ground/);
});
