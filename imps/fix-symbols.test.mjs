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
