// GitHub limits for a fleet: several machines share one account, so one machine hitting a primary or secondary limit
// means they all have. This names those errors: they are never "not found", "no comments" or "no checks".
import { isTransientNetworkError } from './infra.mjs';

const SECONDARY_BACKOFF_MS = 2 * 60_000;
export const MAX_BACKOFF_MS = 60 * 60_000;
export const START_JITTER_MS = 20_000;
/** Below this many core (or GraphQL) points a cycle does not start: the calls would fail part-way through. */
export const CYCLE_MIN_BUDGET = 150;

const SECONDARY = /secondary rate limit|abuse detection|was submitted too quickly|\bHTTP 429\b/i;
export const isGithubRateLimit = (text = '') => SECONDARY.test(String(text)) || /API rate limit (?:already )?exceeded|rate limit exceeded for|exceeded your (?:primary )?rate limit/i.test(String(text));
/** GitHub could not answer: a rate limit or the network. The read says nothing about the thing that was asked for. */
export const isGithubUnavailable = (text = '') => isGithubRateLimit(text) || isTransientNetworkError(text);

