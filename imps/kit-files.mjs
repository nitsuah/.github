// Shared directory walk for the kit's own tests and checks. `imps/` is growing subfolders
// (imps/docs/LAYOUT.md), and a scan of the flat directory silently drops whatever moves into one.
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const KIT_DIR = dirname(fileURLToPath(import.meta.url));

/** Folders that hold data, fixtures or prose rather than kit code. */
export const SKIP_DIRS = new Set(['node_modules', 'fixtures', 'memory', 'docs']);

/**
 * Every file under the kit directory, as POSIX paths relative to it (`x.mjs`, `feed/x.mjs`), sorted.
 *   ext:   only names ending in this (`'.mjs'`, `'.ps1'`); default: any file.
 *   tests: true = only `*.test.mjs`; false = no `*.test.mjs`; omitted = both.
 *   dir:   the tree to walk (default: the kit directory).
 */
export function kitFiles({ ext, tests, dir = KIT_DIR } = {}) {
    const out = [];
    const walk = (abs, rel) => {
        for (const e of readdirSync(abs, { withFileTypes: true })) {
            if (e.isDirectory()) {
                if (!SKIP_DIRS.has(e.name)) walk(join(abs, e.name), rel ? `${rel}/${e.name}` : e.name);
            } else if (e.isFile()) {
                const isTest = e.name.endsWith('.test.mjs');
                if (ext && !e.name.endsWith(ext)) continue;
                if (tests === true && !isTest) continue;
                if (tests === false && isTest) continue;
                out.push(rel ? `${rel}/${e.name}` : e.name);
            }
        }
    };
    walk(dir, '');
    return out.sort();
}
