// node --test imps/ps1-encoding.test.mjs   (no deps)
// Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI, so a non-ASCII character
// (an em dash in a string) breaks quoting and the whole script fails to parse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kitFiles } from './kit-files.mjs';

const DIR = dirname(fileURLToPath(import.meta.url));

const PS1 = kitFiles({ ext: '.ps1' });
test('every root-level .ps1 is scanned', () => {
    for (const f of readdirSync(DIR).filter((n) => n.endsWith('.ps1'))) assert.ok(PS1.includes(f), `${f} is not scanned`);
});
test('the install scripts under install/ are scanned too', () => {
    for (const f of ['doctor.ps1', 'router-env.ps1', 'setup.ps1', 'setup-wrappers.ps1', 'uninstall.ps1', 'update.ps1']) assert.ok(PS1.includes(`install/${f}`), `install/${f} is not scanned`);
});

for (const f of PS1) {
    test(`${f}: non-ASCII text needs a UTF-8 BOM`, () => {
        const b = readFileSync(join(DIR, f));
        const bom = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
        assert.ok(bom || !b.some((x) => x > 127), `${f} has non-ASCII bytes and no BOM; Windows PowerShell 5.1 will misparse it`);
    });
}
