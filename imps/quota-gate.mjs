// The local model quota, read without reserving: a machine that has spent it takes no issue, so it does not
// claim and release one on every tick while another machine could run it.
import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pickModel, MODEL_POOL, HOME } from './runner.mjs';
import { isComboModel, allowedRequestModels, comboCandidates, quotaPool } from './model-pin.mjs';
import { expectedFamilies } from './served-model.mjs';
import { machineModel } from './job-model.mjs';
import { DEFAULTS } from './defaults.mjs';

/** Of the ids a run may request, those this machine still has quota for. */
export const withQuota = (ids, strategy = 'fallback', pick = pickModel) => ids.filter((id) => pick(quotaPool(id, MODEL_POOL), strategy));

/** True when no id a run could request has quota left (an unreadable quota file counts: a run would die on it). */
export function quotaSpent(config = {}, { env = process.env, pick = pickModel, strategy = 'fallback' } = {}) {
    const model = machineModel(config, env), expected = expectedFamilies(config, env);
    let ids = [model];
    if (expected.length) {
        const pinned = isComboModel(model) && config.pinModels !== false ? allowedRequestModels({ pinned: config.pinnedModels ?? DEFAULTS.pinnedModels, expected }) : [];
        ids = pinned.length ? pinned : comboCandidates(model, config.fallbackModels);
    }
    try { return !withQuota(ids, strategy, pick).length; } catch { return true; }
}

/** quotaSpent() for the dispatcher: logs once when it starts and once when it ends. */
export function quotaHold(config, log, { home = HOME, ...opts } = {}) {
    const mark = join(home, 'quota-spent'), spent = quotaSpent(config, opts);
    let was = false;
    try { was = Boolean(readFileSync(mark, 'utf8')); } catch { /* not held */ }
    if (spent === was) return spent;
    try { if (spent) writeFileSync(mark, new Date().toISOString()); else rmSync(mark, { force: true }); } catch { /* logged again next tick */ }
    log({ event: spent ? 'quota-spent' : 'quota-restored', ...(spent ? { note: 'taking no issues until the next quota window' } : {}) });
    return spent;
}
