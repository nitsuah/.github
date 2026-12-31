// On Windows, a console program started by a process with no console (a detached sweep or feeder) opens a visible
// window on the desktop unless the caller passes windowsHide (seen on a windows-latest runner).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Never started unattended on a desktop: CI steps, commands a person types, and a lane that needs bash.
const BY_HAND = new Set(['auto-update-branch.mjs', 'guards/size-ratchet.mjs', 'swarm.mjs', 'update-snapshots.mjs']);

test('every process the kit starts unattended asks Windows for no window', () => {
    const root = fileURLToPath(new URL('.', import.meta.url));
    const missing = [];
    for (const name of readdirSync(root, { recursive: true }).map((f) => f.replaceAll('\\', '/'))) {
        if (!name.endsWith('.mjs') || name.endsWith('.test.mjs') || /(^|\/)(fixtures|memory|node_modules)\//.test(name) || BY_HAND.has(name)) continue;
        const text = readFileSync(root + name, 'utf8');
        for (const m of text.matchAll(/(?<![.\w])(?:spawn|spawnSync|execFile|execFileSync|execSync)\(/g)) {
            let depth = 0;
            let end = m.index + m[0].length - 1;
            for (; end < text.length; end++) {
                depth += text[end] === '(' ? 1 : text[end] === ')' ? -1 : 0;
                if (!depth) break;
            }
            if (!text.slice(m.index, end).includes('windowsHide')) missing.push(`${name}:${text.slice(0, m.index).split('\n').length}`);
        }
    }
    assert.deepEqual(missing, []);
});
