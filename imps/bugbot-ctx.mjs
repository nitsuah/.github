// bugbot: startup state shared by bugbot.mjs and its sibling modules: arguments, config, the event log and gh.
// Moved out of bugbot.mjs unchanged. Importing it parses process.argv, so only bugbot.mjs's own modules do.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { BUGBOT_DEFAULTS, alwaysEnabled } from './bugbot-lib.mjs';
import { DEFAULTS } from './defaults.mjs';
import { resolveQueueOwners } from './checkout.mjs';
import { jobModel } from './job-model.mjs';
import { HOME, sh } from './runner.mjs';

const LOG = join(HOME, 'bugbot.jsonl');
export const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        'dry-run': { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        max: { type: 'string' },
        'skip-imp': { type: 'boolean', default: false },
        model: { type: 'string', default: jobModel('review') },
    },
});

const cfg = (() => {
    try {
        return JSON.parse(readFileSync(join(HOME, 'config.json'), 'utf8')).bugbot || {};
    } catch {
        return {};
    }
})();
export const C = { ...BUGBOT_DEFAULTS, ...cfg };
export const always = alwaysEnabled(C);
export const owner = (() => {
    try {
        return JSON.parse(readFileSync(join(HOME, 'config.json'), 'utf8')).owner || DEFAULTS.owner || 'nitsuah';
    } catch {
        return DEFAULTS.owner || 'nitsuah';
    }
})();

/** Every owner the imps work for: PRs outside the main account got no backup review (nitsuah-io, 2026-12-25). */
export const sweepOwners = (() => {
    let config = {};
    try { config = JSON.parse(readFileSync(join(HOME, 'config.json'), 'utf8')); } catch { /* defaults */ }
    return resolveQueueOwners(config, null, owner);
})();

export const log = (e) => {
    const line = { at: new Date().toISOString(), ...e };
    try {
        appendFileSync(LOG, JSON.stringify(line) + '\n');
    } catch { /* logging is best effort */ }
    console.log(JSON.stringify(line));
};

export const events = () => {
    if (!existsSync(LOG)) return [];
    return readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => {
        try {
            return JSON.parse(l);
        } catch {
            return null;
        }
    }).filter(Boolean);
};
export const gh = (args, opts) => sh('gh', args, opts);
export const ghJson = (args) => {
    const r = gh(args);
    if (r.code) throw new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${r.err.slice(0, 200)}`);
    return JSON.parse(r.out || 'null');
};
