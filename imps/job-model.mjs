// Which model a job asks 9router for. Reviews and briefs may go to a model on one of the owner's own machines (a motor-pool
// model node); imps that write code always ask for MAX. Off unless ~/.imps/config.json names one:
//   { "reviewModel": "desktop/flint", "briefModel": "desktop/flint" }
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_MODEL = 'MAX';

const readConfig = () => {
    try { return JSON.parse(readFileSync(join(process.env.IMPS_HOME || join(homedir(), '.imps'), 'config.json'), 'utf8')); } catch { return {}; }
};

/** The model for `job` ('review' or 'brief'); MAX when none is set or the setting is not a model name. */
export function jobModel(job, config = readConfig()) {
    const name = config?.[`${job}Model`];
    return typeof name === 'string' && /^[\w./:@-]+$/.test(name) ? name : DEFAULT_MODEL;
}

/** Private repos: their code goes only where MAX sends it, not to whatever model config.json names. */
const MAX_ONLY_REPOS = ['security-program'];

/**
 * The model for reading one PR's diff. Only that job takes `reviewModel`: bugbot's short calls (thread answers, risk notes) and
 * risk-ack allow 2,000 to 8,000 tokens, which a model picked for long reviews can spend on thinking alone.
 */
export const reviewModelFor = (slug, config) => (MAX_ONLY_REPOS.includes(String(slug).split('/').pop()) ? DEFAULT_MODEL : jobModel('review', config));

/**
 * Wrap `chat` so a call to a model named in config.json is asked once, with half the time, and MAX answers when that gives nothing:
 * a desktop that is off, asleep or busy must not hold up a review. An answer cut off by the token limit is the caller's to retry.
 */
export const withFallback = (chatOnce, config) => async (opts) => {
    const own = ['review', 'brief'].map((job) => jobModel(job, config)).filter((m) => m !== DEFAULT_MODEL);
    if (!own.includes(opts.model)) return chatOnce(opts);
    const whole = opts.timeoutMs ?? (opts.minutes ? opts.minutes * 60_000 : 120_000);
    const started = Date.now();
    const first = await chatOnce({ ...opts, timeoutMs: whole / 2, tries: 1 });
    if (first.end === 'length' || (first.end === 'success' && first.finalText)) return first;
    const second = await chatOnce({ ...opts, model: DEFAULT_MODEL, timeoutMs: Math.max(whole / 2, whole - (Date.now() - started)) });
    return { ...second, attempts: (first.attempts || 0) + (second.attempts || 0), fellBackFrom: opts.model };
};
