// The parsed command line of imp.mjs, shared with imp-gate.mjs. Moved out of imp.mjs unchanged.
import { parseArgs } from 'node:util';
import { DEFAULTS } from './defaults.mjs';
import { machineModel } from './job-model.mjs';

export const [cmd, ...rest] = process.argv.slice(2);
export const { values: o, positionals: pos } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
        brief: { type: 'string' },
        model: { type: 'string', default: machineModel() },
        minutes: { type: 'string', default: String(DEFAULTS.runMinutes) },
        budget: { type: 'string', default: '15' },
        worktree: { type: 'string' },
        slack: { type: 'string', default: '0' },
        modelStrategy: { type: 'string', default: 'fallback' },
    },
});
