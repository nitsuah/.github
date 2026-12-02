// Router-stall detection for one model run (2026-12-01 outage: runs sat 15 min with 0-1 turns and
// served `?`, then were posted as brief failures). Pure helpers so runner.mjs and dispatch.mjs share
// one definition, plus a tiny stderr ring buffer so the CLI's own retry/429 lines are kept.
import { redactSecrets } from './lib.mjs';

// Defaults are generous: measured ultra turns take up to ~5 min each (.github#500), so a first reply
// inside 6 min and a gap under 8 min between events are both normal. 0 turns a check off.
export const FIRST_REPLY_SEC = 360;
export const IDLE_SEC = 480;
export const STDERR_KEEP = 8192;

const num = (v, d) => {
    if (v === undefined || v === null || String(v).trim() === '') return d;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : d;
};

/** Watchdog limits in seconds. IMPS_FIRST_REPLY_SEC / IMPS_IDLE_SEC override; config keys firstReplySec / idleSec. */
export function watchdogLimits(env = process.env, config = {}) {
    return {
        firstReplySec: num(env.IMPS_FIRST_REPLY_SEC, num(config.firstReplySec, FIRST_REPLY_SEC)),
        idleSec: num(env.IMPS_IDLE_SEC, num(config.idleSec, IDLE_SEC)),
    };
}

/**
 * Decide whether a live run has stalled. `firstReplyAt` is when the first assistant event arrived (null if none);
 * `lastEventAt` is the latest model-side event (assistant or tool result); `pendingTools` counts tool calls with no
 * result yet (the idle limit waits for them). Returns null or { kind, sec }.
 */
export function stallVerdict({ now, startedAt, firstReplyAt = null, lastEventAt = null, pendingTools = 0, firstReplySec = FIRST_REPLY_SEC, idleSec = IDLE_SEC }) {
    if (firstReplyAt == null) {
        if (firstReplySec > 0 && now - startedAt >= firstReplySec * 1000) return { kind: 'first-reply', sec: firstReplySec };
        return null;
    }
    // A tool still running (a long Bash/test call) is the harness working, not the router being silent.
    if (pendingTools > 0) return null;
    const last = lastEventAt ?? firstReplyAt;
    if (idleSec > 0 && now - last >= idleSec * 1000) return { kind: 'idle', sec: idleSec };
    return null;
}

/** Append a chunk to a bounded tail; keeps the last `max` characters. */
export function appendTail(prev, chunk, max = STDERR_KEEP) {
    const s = String(prev || '') + String(chunk || '');
    return s.length > max ? s.slice(s.length - max) : s;
}

/** The kept stderr tail for the ledger: redacted, ANSI stripped, at most `max` chars. */
export function stderrForLedger(tail, max = 2000) {
    // Strip ANSI first: a colour reset between a key name and its value hides the assignment from redactSecrets.
    const plain = redactSecrets(String(tail || '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '')).trim();
    return plain.length > max ? plain.slice(plain.length - max) : plain;
}

// Transport-level failure text from the CLI's stderr or final text: router/upstream rate limits, 5xx,
// connection resets, timeouts. Permanent request errors (400-404, prompt too long) are not infra.
const TRANSIENT = /\b(?:429|5\d\d)\b|overloaded|rate.?limit|too many requests|upstream|ECONN(?:RESET|REFUSED|ABORTED)|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|connection (?:error|lost|reset|refused)|time.?d? ?out|unavailable|retrying in/i;
const PERMANENT = /\b40[0-4]\b|prompt is too long|invalid.?request|context.?(?:length|window)|too many tokens/i;
export function transientText(text) {
    const t = String(text || '');
    return TRANSIENT.test(t) && !PERMANENT.test(t);
}
