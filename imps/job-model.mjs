// Which model a job asks 9router for. Reviews and briefs may go to a model on one of the owner's own machines (a motor-pool
// model node); imps that write code ask for the machine's model (`"model"`, default MAX). Off unless ~/.imps/config.json names one:
//   { "reviewModel": "desktop/flint", "briefModel": "desktop/flint" }
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The router combo a machine asks for unless it names its own model. */
const KIT_MODEL = 'MAX';

const readConfig = () => {
    try { return JSON.parse(readFileSync(join(process.env.IMPS_HOME || join(homedir(), '.imps'), 'config.json'), 'utf8')); } catch { return {}; }
};

const isModelName = (name) => typeof name === 'string' && /^[\w./:@-]+$/.test(name);

/**
 * The model this machine runs: IMPS_MODEL, else config.json `"model"`, else MAX. A worker with only a local model has no
 * 9router and no combo called MAX, so nothing it runs may ask for one.
 */
export function machineModel(config = readConfig(), env = process.env) {
    return [env.IMPS_MODEL, config?.model].find(isModelName) || KIT_MODEL;
}

/** machineModel() of this process: what a request that names no model asks for. */
export const DEFAULT_MODEL = machineModel();

/** The model for `job` ('review' or 'brief'); the machine's model when none is set or the setting is not a model name. */
export function jobModel(job, config = readConfig(), env = process.env) {
    const name = config?.[`${job}Model`];
    return isModelName(name) ? name : machineModel(config, env);
}

/** The context window of the machine's model in tokens (config.json `"modelContext"`), or null. */
export function machineContext(config = readConfig()) {
    return Number.isInteger(config?.modelContext) && config.modelContext > 0 ? config.modelContext : null;
}

/** The model a ledger row runs on. A non-MAX machine has only its own, whatever an older row recorded. */
export function runModel(recorded, config = readConfig(), env = process.env) {
    const own = machineModel(config, env);
    return own !== KIT_MODEL ? own : recorded || own;
}

/** `config` for a model request: a non-MAX machine has none of the kit's pinned router ids, so it never pins. */
export const machineConfig = (config = readConfig(), env = process.env) =>
    (machineModel(config, env) === KIT_MODEL ? config : { ...config, pinModels: false });

/** Private repos: their code goes only where MAX sends it, not to whatever model config.json names. */
const MAX_ONLY_REPOS = ['security-program'];

/** Why this machine may not work on `repo` (name or owner/name), or null. Only a machine whose model is MAX takes those repos. */
export function maxOnlyRefusal(repo, config = readConfig(), env = process.env) {
    const name = String(repo).split('/').pop().toLowerCase();
    const model = machineModel(config, env);
    return MAX_ONLY_REPOS.includes(name) && model !== KIT_MODEL ? `refused: ${name} is MAX-only and this machine's model is ${model}` : null;
}

/**
 * The model for reading one PR's diff. Only that job takes `reviewModel`: bugbot's short calls (thread answers, risk notes) and
 * risk-ack allow 2,000 to 8,000 tokens, which a model picked for long reviews can spend on thinking alone.
 */
export const reviewModelFor = (slug, config) => (MAX_ONLY_REPOS.includes(String(slug).split('/').pop()) ? KIT_MODEL : jobModel('review', config));

/**
 * Wrap `chat` so a call to a review or brief model named in config.json is asked once, with half the time, and
 * the machine's model answers when that gives nothing:
 * a desktop that is off, asleep or busy must not hold up a review. An answer cut off by the token limit is the caller's to retry.
 */
export const withFallback = (chatOnce, config) => async (opts) => {
    const own = ['review', 'brief'].map((job) => jobModel(job, config)).filter((m) => m !== machineModel(config));
    if (!own.includes(opts.model)) return chatOnce(opts);
    const whole = opts.timeoutMs ?? (opts.minutes ? opts.minutes * 60_000 : 120_000);
    const started = Date.now();
    const first = await chatOnce({ ...opts, timeoutMs: whole / 2, tries: 1 });
    if (first.end === 'length' || (first.end === 'success' && first.finalText)) return first;
    const second = await chatOnce({ ...opts, model: machineModel(config), timeoutMs: Math.max(whole / 2, whole - (Date.now() - started)) });
    return { ...second, attempts: (first.attempts || 0) + (second.attempts || 0), fellBackFrom: opts.model };
};
