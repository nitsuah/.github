// Router-stall detection for one model run (2026-12-01 outage: runs sat 15 min with 0-1 turns and
// served `?`, then were posted as brief failures). Pure helpers so runner.mjs and dispatch.mjs share
// one definition, plus a tiny stderr ring buffer so the CLI's own retry/429 lines are kept.
import { redactSecrets } from './lib.mjs';
import { isRateLimitError } from './infra.mjs';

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
export function stallVerdict({ now, startedAt, firstReplyAt = null, lastEventAt = null, pendingTools = 0, firstReplySec = FIRST_REPLY_SEC, idleSec = IDLE_SEC, stderrTail = '' }) {
    if (firstReplyAt == null) {
        if (firstReplySec > 0 && now - startedAt >= firstReplySec * 1000) return { kind: 'first-reply', sec: firstReplySec };
        return null;
    }
    // A tool still running (a long Bash/test call) is the harness working, not the router being silent.
    if (pendingTools > 0) return null;
    const last = lastEventAt ?? firstReplyAt;
    if (idleSec > 0 && now - last >= idleSec * 1000) return { kind: 'idle', sec: idleSec };
    // Rate-limit detection: if the router is throttling, the CLI stderr shows 429/rate-limit patterns.
    if (isRateLimitError(stderrTail)) return { kind: 'rate-limit', sec: idleSec };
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

// transientText lives in infra.mjs; re-exported here for the watchdog's callers.
export { transientText } from './infra.mjs';

/** Why a run has no served model, or null when one served it. Pure; reads runner metrics. */
export function noModelReason(m = {}) {
    const served = (m.served || []).filter((s) => s && s !== '<synthetic>');
    if (served.length) return null;
    if (m.end === 'spawn-failed') return 'claude did not start';
    if ((m.served || []).includes('<synthetic>')) return 'only API-error turns (the CLI wrote them itself)';
    if (m.end === 'router-stall') return `watchdog: ${m.watchdog?.kind === 'first-reply' ? 'no first reply' : 'no model event'} in ${m.watchdog?.sec ?? '?'}s`;
    if (m.firstReplyMs == null) return `no assistant event before ${m.end || 'exit'}`;
    return 'assistant events carried no model id';
}
