#!/usr/bin/env node
// Fails a journeys run whose Playwright image and @playwright/test version differ (browsers then fail to
// launch and the run looks like a harness failure). Reads IMAGE, SETUP and COMMAND from the environment
// and the lockfile from the directory the install runs in (`cd dir` or `--prefix dir`), else the root.
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const READERS = {
    'package-lock.json': (text) => {
        const lock = JSON.parse(text);
        const v = lock.packages?.['node_modules/@playwright/test']?.version ?? lock.dependencies?.['@playwright/test']?.version;
        return v ? [v] : [];
    },
    // Package keys: '@playwright/test@1.2.3': (v9), /@playwright/test@1.2.3: (v6), /@playwright/test/1.2.3: (v5).
    'pnpm-lock.yaml': (text) => [...new Set([...text.matchAll(/^ +'?\/?@playwright\/test[@/](\d+\.\d+\.\d+[\w.-]*)[(_':]/gm)].map((m) => m[1]))],
};

/** { version, file } from the first lockfile that names one version, else { reason }. */
export function lockedVersion(root, steps) {
    const named = steps.flatMap((s) => [...s.matchAll(/(?:\bcd\s+|--prefix[ =])["']?([\w./-]+)/g)].map((m) => m[1]));
    const reasons = [];
    for (const dir of new Set([...named, '.'])) {
        for (const [name, read] of Object.entries(READERS)) {
            const file = join(dir, name).replaceAll('\\', '/');
            if (!existsSync(join(root, file))) continue;
            let found;
            try { found = read(readFileSync(join(root, file), 'utf8')); } catch { reasons.push(`${file} could not be parsed`); continue; }
            if (found.length === 1) return { version: found[0], file };
            reasons.push(found.length ? `${file} locks several @playwright/test versions (${found.join(', ')})` : `${file} has no @playwright/test`);
        }
    }
    return { reason: reasons.join('; ') || 'no package-lock.json or pnpm-lock.yaml where the install runs or at the root' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const { IMAGE = '', SETUP = '', COMMAND = '' } = process.env;
    const want = /playwright:v(\d+\.\d+\.\d+)/.exec(IMAGE)?.[1];
    const { version, file, reason } = want ? lockedVersion(process.cwd(), [SETUP, COMMAND]) : { reason: `the image tag "${IMAGE}" has no version` };
    if (reason) console.log(`::warning::Playwright pin not checked: ${reason}.`);
    else if (version !== want) {
        console.log(`::error::bump image to v${version} (image pins v${want}, ${file} has @playwright/test ${version})`);
        process.exit(1);
    } else console.log(`Playwright image v${want} matches ${file}.`);
}
