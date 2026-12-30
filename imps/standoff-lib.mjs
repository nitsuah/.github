// Review standoff (Austin, 2026-12-02): a PR green on every check, held only by a CodeRabbit CHANGES_REQUESTED whose
// remaining threads ask for nothing the diff can do. Pure half; bugbot.mjs acts on standoffPlan() and
// shouldDismissCodeRabbit's 'standoff' path (bugbot-lib.mjs). Graceful, not a blunt dismiss:
//   actionable-code   a concrete change to this diff     -> the existing fix loop; no standoff
//   addressed         resolved, outdated, or the author answered with a fix commit -> resolved with the record
//   platform-limit    a guarantee GitHub/git cannot give  -> follow-up issue + link reply, then resolved
//   out-of-scope      new design beyond this PR            -> follow-up issue + link reply, then resolved
//   nit               style/optional                       -> resolved with the record
// Cycle N: bugbot approves the head, follow-ups are filed, one record comment per head. Cycle N+1 (one cycle later, no
// new actionable-code thread): threads resolved, CodeRabbit's block dismissed once per head. Kill switch IMPS_STANDOFF=0.
import { isCodeRabbit } from './coderabbit.mjs';

export const STANDOFF_MARK = '<!-- bugbot-standoff';
export const FOLLOWUP_MARK = '<!-- bugbot-standoff-followup';
/** Review text as plain lines: kit comment lines dropped, angle brackets removed (it is echoed into comments/issues). */
export const plainText = (s) => String(s || '').split('\n').filter((l) => !l.trim().startsWith('<!--')).join('\n').replace(/[<>]/g, '');
export const STANDOFF_CYCLE_MS = 60 * 60_000;

const NIT = /nitpick|\bnit\b|\(optional\)|\boptional:|_🧹|\bconsider renaming\b|\btypo\b/i;
const PLATFORM = /\bguarantee[sd]?\b|\batomic(?:ally)?\b|\brace[- ]free\b|\bTOCTOU\b|\bexactly[- ]once\b|\btransaction(?:al)?\b|eventual(?:ly)? consisten|GitHub (?:API )?(?:does not|doesn't|cannot|can't)|\bno (?:api|endpoint) (?:for|to)\b|cannot be (?:guaranteed|prevented)/i;
const SCOPE = /out of scope|beyond (?:the )?scope|separate PR|follow-?up (?:PR|issue)|future (?:work|enhancement|PR)|longer[- ]term|\bredesign\b|\b(?:introduce|add|build|implement) (?:a|an) (?:new )?(?:framework|service|subsystem|abstraction layer|queue|daemon|database)\b/i;
const FIXED = /\bfixed in\b|\baddressed in\b|\bdone in\b|\b[0-9a-f]{7,40}\b|\/commit\/[0-9a-f]{7,40}/i;

/** Deterministic class of one review thread (comments oldest first, as bugbot.mjs loads them). */
export function classifyThread(t = {}, { author = '' } = {}) {
    const cs = t.comments || [];
    const ask = String(cs[0]?.body || '');
    const last = cs.at(-1) || {};
    if (t.isResolved || t.isOutdated) return 'addressed';
    if (cs.length > 1 && String(last.author).toLowerCase() === String(author).toLowerCase() && FIXED.test(String(last.body || ''))) return 'addressed';
    if (NIT.test(ask.slice(0, 400))) return 'nit';
    if (PLATFORM.test(ask)) return 'platform-limit';
    if (SCOPE.test(ask)) return 'out-of-scope';
    return 'actionable-code';
}

const recordOf = (comments, sha) => {
    for (const c of [...comments].reverse()) {
        const m = String(c.body || '').match(/<!-- bugbot-standoff (\{.*?\}) -->/);
        if (!m) continue;
        try { const j = JSON.parse(m[1]); if (j.sha === sha) return { ...j, at: c.createdAt || j.at }; } catch { /* next */ }
    }
    return null;
};
/** Has this thread got a follow-up issue reply already? Returns the issue number or null. */
export const followupOf = (t) => Number((t.comments || []).map((c) => String(c.body || '').match(/<!-- bugbot-standoff-followup #(\d+) -->/)?.[1]).find(Boolean)) || null;

/**
 * What the standoff lane should do on one PR this cycle. pr = bugbot-pr.mjs loadPr() shape; bugbot = bugbotVerdictFor();
 * dismissedHeads = heads already standoff-dismissed (from bugbot-standoff events).
 * Returns { stage, reason, threads: [{ t, cls }], followups: [t], resolve: [t] }. stage is one of
 *   none | route-fix | need-bugbot | file-followups | record | wait | dismiss.
 */
export function standoffPlan({ pr = {}, bugbot = null, now = Date.now(), cycleMs = STANDOFF_CYCLE_MS, dismissedHeads = [], enabled = true } = {}) {
    const out = (stage, reason, extra = {}) => ({ stage, reason, threads: [], followups: [], resolve: [], ...extra });
    if (!enabled) return out('none', 'IMPS_STANDOFF=0');
    if (pr.crLatestState !== 'CHANGES_REQUESTED') return out('none', 'CodeRabbit is not blocking');
    if (!pr.checksGreen) return out('none', 'checks are not all green');
    if (dismissedHeads.includes(pr.headSha)) return out('none', 'already standoff-dismissed on this head (one per head)');
    const open = (pr.threads || []).filter((t) => !t.isResolved);
    const threads = open.map((t) => ({ t, cls: classifyThread(t, { author: pr.author }) }));
    // The standoff resolves every open thread, so one that neither reviewer bot opened ends it.
    const bots = (c = {}) => isCodeRabbit(c.author) || String(c.body).includes('<!-- bugbot-thread -->');
    if (!open.every((t) => bots(t.comments?.[0]))) return out('none', "a person's thread is open");
    const actionable = threads.filter((x) => x.cls === 'actionable-code');
    if (actionable.length) return out('route-fix', `${actionable.length} actionable-code thread(s): the fix loop owns them`, { threads });
    const followups = threads.filter((x) => ['platform-limit', 'out-of-scope'].includes(x.cls) && !followupOf(x.t)).map((x) => x.t);
    if (!bugbot || bugbot.verdict !== 'approve' || bugbot.scope === 'partial')
        return out('need-bugbot', !bugbot ? 'bugbot has not reviewed the head' : 'bugbot did not approve the head', { threads, followups });
    if (followups.length) return out('file-followups', `${followups.length} concern(s) to preserve as follow-up issues`, { threads, followups });
    const record = recordOf(pr.comments || [], pr.headSha);
    if (!record) return out('record', 'bugbot approved the head; every open thread is non-actionable', { threads });
    // One more review cycle: anything CodeRabbit said after the record that is actionable ends the standoff above.
    if (now - Date.parse(record.at) < cycleMs) return out('wait', 'waiting one review cycle after the record', { threads });
    return out('dismiss', 'one review cycle passed with no new actionable-code thread', { threads, resolve: threads.map((x) => x.t) });
}

/** The once-per-head record comment: the mini-review of every open thread. */
export function standoffRecord({ headSha, threads = [], checks = 0, at = new Date().toISOString() }) {
    const rows = threads.map(({ t, cls }) => `- \`${t.path || 'file'}${t.line ? `:${t.line}` : ''}\` **${cls}**: ${plainText(t.comments?.[0]?.body).replace(/[*_`#]/g, '').split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 120) || '(no text)'}${followupOf(t) ? ` (follow-up #${followupOf(t)})` : ''}`);
    return [`${STANDOFF_MARK} ${JSON.stringify({ sha: headSha, at })} -->`, '**Review standoff (bugbot).** Every check is green and bugbot approved this head. CodeRabbit still requests changes, but none of its open threads asks for a change this diff can make:',
        ...rows, '', `Platform-limit and out-of-scope concerns are kept as linked follow-up issues. If one cycle passes with no new actionable thread, bugbot resolves these threads and dismisses the blocking review once for this head (${checks} checks green). Reply with a concrete change to stop it.`].join('\n');
}
