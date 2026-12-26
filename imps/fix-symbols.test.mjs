import { test, describe } from 'node:test';
import { strictEqual, deepEqual } from 'node:assert/strict';
import { fixSymbols, missingFixSymbols } from './fix-symbols.mjs';

describe('fixSymbols', () => {
    test('a body whose "## The fix" says `In renderDashboard() wrap the value` returns ["renderDashboard"]', () => {
        const body = `## The fix
In \`renderDashboard()\` wrap the value`;
        deepEqual(fixSymbols(body), ['renderDashboard']);
    });

    test('`Add exportJSON() to app/a.js` returns []', () => {
        const body = `## The fix
Add \`exportJSON()\` to app/a.js`;
        deepEqual(fixSymbols(body), []);
    });

    test('a function defined in a ~~~ block of the same section and mentioned in prose returns []', () => {
        const body = `## The fix
~~~js
function showPrivacy() {}
~~~
In \`showPrivacy()\` add logging`;
        deepEqual(fixSymbols(body), []);
    });

    test('a () mention outside "## The fix" returns []', () => {
        const body = `## The fix
Something else
## Other
In \`outsideFix()\` do something`;
        deepEqual(fixSymbols(body), []);
    });

    test('a name of three letters or fewer returns []', () => {
        const body = `## The fix
In \`foo()\` do something`;
        deepEqual(fixSymbols(body), []);
    });

    test('a repeated name appears once', () => {
        const body = `## The fix
In \`renderDashboard()\` first
In \`renderDashboard()\` second`;
        deepEqual(fixSymbols(body), ['renderDashboard']);
    });
});

describe('missingFixSymbols', () => {
    test('returns only the names other than a1b2c', () => {
        const body = `## The fix
In \`renderDashboard()\` first
In \`showPrivacy()\` second`;
        deepEqual(missingFixSymbols(body, (n) => n === 'showPrivacy'), ['renderDashboard']);
    });

    test('returns [] when has returns true for all', () => {
        const body = `## The fix
In \`renderDashboard()\` first
In \`showPrivacy()\` second`;
        deepEqual(missingFixSymbols(body, () => true), []);
    });
});

describe('fixSymbols review follow-ups', () => {
    test('### The fix stops at a sibling ### Done when heading', () => {
        const body = '### The fix\nIn `renderDashboard()` wrap the value\n### Done when\n`serializeData()` returns stable JSON';
        deepEqual(fixSymbols(body), ['renderDashboard']);
    });

    test('an edit to an existing function is checked even when the line says add', () => {
        const body = '## The fix\nIn `renderDashboard()` add logging';
        deepEqual(fixSymbols(body), ['renderDashboard']);
    });

    test('create a new helper `exportJSON()` is exempt', () => {
        const body = '## The fix\nCreate a new helper `exportJSON()` in app/a.js';
        deepEqual(fixSymbols(body), []);
    });
});

describe('fixSymbols declarations in ~~~ blocks', () => {
    test('export async function in a ~~~ block counts as defined', () => {
        const body = '## The fix\n~~~js\nexport async function loadTapes() {}\n~~~\nIn `loadTapes()` return the list';
        deepEqual(fixSymbols(body), []);
    });

    test('export const arrow function in a ~~~ block counts as defined', () => {
        const body = '## The fix\n~~~js\nexport const saveTape = async () => {};\n~~~\nCall `saveTape()` after edit';
        deepEqual(fixSymbols(body), []);
    });

    test('async def in a ~~~ block counts as defined', () => {
        const body = '## The fix\n~~~py\nasync def fetch_rows():\n    pass\n~~~\nIn `fetch_rows()` page the results';
        deepEqual(fixSymbols(body), []);
    });
});

describe('fixSymbols: names a sentence creates (osrs#104)', () => {
    test('everything listed after "Create x with" is new, and so is a module-level entry point', () => {
        deepEqual(fixSymbols('## The fix\nCreate `bot/loop.py` with `SkillLoop` base class: `__init__(self)`, `_main_iteration()`, pause handling.\nAdd module\u2011level `Woodcut()` entry point.'), []);
    });

    test('the next sentence, and a plain edit, are still checked', () => {
        deepEqual(fixSymbols('## The fix\nCreate `a.py` with `Loop`. In `runAll()` call it.\nChange `oldName()` to use it.'), ['runAll', 'oldName']);
    });
});
