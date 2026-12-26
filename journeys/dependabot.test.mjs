// node --test journeys/dependabot.test.mjs   (no deps)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const template = readFileSync(new URL('./templates/dependabot/dependabot.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('the Dependabot template groups @playwright/test in an npm update', () => {
    assert.match(template, /^ {2}- package-ecosystem: npm$/m);
    assert.match(template, /^ {4}groups:\n {6}playwright:\n {8}patterns:\n {10}- "@playwright\/test"$/m);
});
