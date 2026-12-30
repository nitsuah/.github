// bugbot: may a finding be auto-fixed, and the hand-back comment when it may not.
// Moved out of bugbot-lib.mjs unchanged; bugbot-lib.mjs re-exports everything here. Pure, no I/O.

import { parseJsonLenient } from './lib.mjs';
import { THREAD_MARK, ts } from './bugbot-marks.mjs';

export const HANDOFF_MARK = '<!-- bugbot-handoff';
export const AUTOFIX_MAX_LINES = 120;
export function patchStats(patch = '') {
    const files = [];
    let lines = 0;
    let inHunk = false; // inside a hunk every +/- line is content, even one that reads like a file header
    for (const raw of String(patch).split('\n')) {
        if (raw.startsWith('diff --git ')) inHunk = false;
        else if (raw.startsWith('@@')) inHunk = true;
        const file = (raw.match(/^diff --git a\/.+ b\/(.+)$/) || raw.match(/^\+\+\+ b\/(.+)$/) || [])[1];
        if (file && file !== '/dev/null' && !files.includes(file)) files.push(file);
        if (/^[+-]/.test(raw) && (inHunk || !/^[+-]{3} /.test(raw))) lines++;
    }
    return { files, lines };
}
export function extractPatch(text = '') {
    const blocks = [...String(text).matchAll(/```(?:diff)?\s*\n([\s\S]*?)\n```/g)].map((m) => m[1]);
    return blocks.reverse().find((b) => /^diff --git /m.test(b) || /^\+\+\+ /m.test(b)) || '';
}
export function canAutoFix({ fork = false, isDefaultBranch = false, findings = [], prPaths = [], patch = null, attemptsThisHead = 0, attemptsToday = 0, maxLines = AUTOFIX_MAX_LINES, perHead = 2, perPrPerDay = 6 } = {}) {
    const no = (reason) => ({ ok: false, reason });
    if (fork) return no('fork');
    if (isDefaultBranch) return no('default branch');
    if (attemptsThisHead >= perHead) return no('already tried this head');
    if (attemptsToday >= perPrPerDay) return no(`daily auto-fix cap (${perPrPerDay})`);
    const blocking = (findings || []).filter((f) => f.severity === 'blocker' || f.severity === 'major');
    const minor = (findings || []).filter((f) => f.severity === 'minor');
    if (!blocking.length && !minor.length) return no('no blocking findings');
    const allowed = new Set(prPaths || []);
    const fileNames = (list) => [...new Set(list.map((f) => f.file).filter(Boolean))];
    // Minor findings ride along only when they can be fixed in this PR; one outside the diff never blocks a blocker or major.
    const named = blocking.length ? fileNames(blocking) : fileNames(minor).filter((f) => allowed.has(f));
    if (!named.length) return no('findings name no file');
    if (named.some((f) => !allowed.has(f))) return no('finding is outside the PR diff');
    if (named.some((f) => /(^|\/)templates\//.test(f))) return no('patch touches template sources (generated copies are not rebuilt)');
    if (patch != null) {
        const { files, lines } = patchStats(patch);
        if (!files.length || !lines) return no('empty patch');
        if (files.some((f) => !allowed.has(f))) return no('patch touches a file outside the PR');
        if (files.some((f) => /(^|\/)templates\//.test(f))) return no('patch touches template sources (generated copies are not rebuilt)');
        if (lines > maxLines) return no(`patch is ${lines} lines (max ${maxLines})`);
        // Allow minor findings when patch is under 40 lines
        if (minor.length && !blocking.length && lines > 40) return no('minor-only findings need patch <= 40 lines');
    }
    return { ok: true, reason: 'eligible' };
}
/** What the fix prompt lists: the blockers and majors, or, when minors alone drive the fix, those in the PR's own files. */
export function promptFindings(findings = [], prPaths = []) {
    const severe = findings.filter((f) => f.severity === 'blocker' || f.severity === 'major');
    return severe.length ? severe : findings.filter((f) => f.severity === 'minor' && prPaths.includes(f.file));
}
export const OUTAGE_RETRY_MS = 30 * 60_000;
/** True while the last auto-fix on this PR found no model to answer and is too recent to try again. */
export function recentOutage(events = [], prUrl, now = Date.now()) {
    return events.some((e) => e && e.event === 'bugbot-autofix-failed' && e.outage && e.pr === prUrl && now - ts(e.at) < OUTAGE_RETRY_MS);
}
export function autofixAttempts(events = [], prUrl, sha, now = Date.now()) {
    const outages = events.filter((e) => e && e.event === 'bugbot-autofix-failed' && e.outage && e.pr === prUrl && now - ts(e.at) < 24 * 3600_000);
    const day = events.filter((e) => e && e.event === 'bugbot-autofix-attempt' && !e.dryRun && e.pr === prUrl && now - ts(e.at) < 24 * 3600_000);
    const left = (tried, unanswered) => Math.max(0, tried - unanswered); // an attempt the model never answered is not one
    return { today: left(day.length, outages.length), thisHead: left(day.filter((e) => e.sha === sha).length, outages.filter((e) => e.sha === sha).length) };
}
export function findingsFromThreads(threads = []) {
    return (threads || []).flatMap((t) => {
        const body = String(t.comments?.[0]?.body || '');
        if (t.isResolved || !body.includes(THREAD_MARK)) return [];
        const m = body.match(/\*\*(blocker|major)\*\* · ([^\n]+)/);
        if (!m) return [];
        return [{ severity: m[1], title: m[2].trim(), detail: body, file: t.path, line: t.line, quote: '' }];
    });
}
export function alreadyHandedBack(comments = [], sha) {
    const needle = `${HANDOFF_MARK} sha=${sha}`;
    return (comments || []).some((c) => String(c.body || '').includes(needle));
}
/** Hand back once per head, and only with a blocker or major: a hand-back lists no others, so it would hold the PR for nothing. */
export const handBackDue = ({ findings = [], comments = [], sha }) =>
    findings.some((f) => f.severity === 'blocker' || f.severity === 'major') && !alreadyHandedBack(comments, sha);
export function buildHandoffComment({ sha, findings = [], autoFixReason = '', isImp = false } = {}) {
    const rows = (findings || []).filter((f) => f.severity === 'blocker' || f.severity === 'major').map((f) => ({
        severity: f.severity, file: f.file || '', line: f.line || null, title: f.title || '',
        quote: f.quote || '', detail: String(f.detail || '').slice(0, 1000), fix: String(f.fix || f.detail || '').slice(0, 1000),
    }));
    const who = isImp ? 'The imp fix round should take these next.' : 'A human needs to take these next.';
    const why = autoFixReason ? ` Auto-fix was not applied (${autoFixReason}).` : '';
    return `${HANDOFF_MARK} sha=${sha} -->\n### Bugbot hand-back\n\n${who}${why}\n\n\`\`\`json\n${JSON.stringify({ sha, findings: rows }, null, 2)}\n\`\`\``;
}
export function parseHandoffComment(body = '') {
    if (!String(body).includes(HANDOFF_MARK)) return null;
    const block = String(body).match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
    if (!block) return null;
    try {
        const raw = parseJsonLenient(block[1]);
        return { sha: raw.sha || '', findings: Array.isArray(raw.findings) ? raw.findings : [] };
    } catch {
        return null;
    }
}
/** Open actionable review threads of any author (CodeRabbit included) as findings; severity comes from the heading, `major` when it has none. */
export function actionableFindings(threads = []) {
    return (threads || []).flatMap((t) => {
        const body = String(t.comments?.[0]?.body || '');
        if (t.isResolved || !body.trim() || !t.path) return [];
        const sev = (body.match(/\b(blocker|critical|major|minor)\b/i) || [])[1]?.toLowerCase();
        // The heading reads "<severity> · <category> · <title>"; the markup before the first dot is left out of the title.
        const text = (body.includes('·') ? body.split('·').slice(1).join('·') : body).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
        return [{ severity: sev === 'critical' ? 'blocker' : sev || 'major', title: text.slice(0, 120), detail: body, file: t.path, line: t.line, quote: '' }];
    });
}
