// Felguard's decide step: an issue the ladders could not resolve is judged (felguard-decide.mjs) before it goes to the
// owner digest. Park and close are applied with a decision record the owner can veto (felguard-veto.mjs); an owner kind
// (credential, billing, destructive, message, machine) stays in the digest. gh(args) -> { code, out }, synchronous.
import { judgePrompt, parseJudge, decisionRecord, verifyMachineItem } from './felguard-decide.mjs';
import { mayDecide, detectVeto, pendingDecisions } from './felguard-veto.mjs';
import { repoSlug } from './lib.mjs';

export const decideEnabled = (config = {}, env = {}) => config.felguardDecide !== false && env.IMPS_FELGUARD_DECIDE !== '0';
const LABEL_COLORS = { 'felguard:decided': '0e8a16', parked: 'bfd4f2' };

/** Judge one open issue and apply park or close. Returns { outcome: 'closed'|'parked'|'owner'|'suspended'|'skipped', why, ... }. */
export async function decideItem({ ref, slug, number, title = '', body = '', comments = [], gh, judge, suspended = [], now, dry = false, config = {}, env = {} }) {
    const at = new Date(now).toISOString();
    const apply = (decision, why, evidence = '') => {
        if (dry) return true;
        const labels = decision === 'park' ? ['parked', 'felguard:decided'] : ['felguard:decided'];
        for (const l of labels) gh(['label', 'create', l, '-R', slug, '-c', LABEL_COLORS[l], '--force']);
        // The record goes first: a veto is read against it, so a half-applied decision still shows what was meant.
        if (gh(['issue', 'comment', String(number), '-R', slug, '--body', decisionRecord({ ref, decision, why, evidence, at })]).code) return false;
        if (gh(['issue', 'edit', String(number), '-R', slug, ...labels.flatMap((l) => ['--add-label', l])]).code) return false;
        return decision === 'close' ? gh(['issue', 'close', String(number), '-R', slug, '--reason', 'not planned']).code === 0 : true;
    };
    const verified = verifyMachineItem({ text: [title, body, ...comments.slice(-3)].join('\n'), env, config });
    if (verified.done) {
        const why = 'the step it asks for is already done on this machine';
        return apply('close', why, verified.evidence) ? { outcome: 'closed', decision: 'close', why, evidence: verified.evidence, source: 'verifier' } : { outcome: 'skipped', why: 'gh error' };
    }
    let answer;
    try { answer = await judge(judgePrompt({ ref, title, body: String(body || ''), comments })); } catch (e) { return { outcome: 'skipped', why: `judge failed: ${String(e.message || e).slice(0, 120)}` }; }
    const j = parseJudge(answer);
    if (j.kind === 'invalid') return { outcome: 'skipped', why: `judge answer unusable (${j.reason})` };
    if (j.kind === 'owner') return { outcome: 'owner', ownerKind: j.ownerKind, why: j.why };
    // A rescope needs a child issue written first; until that exists the item stays in the digest.
    if (j.decision === 'rescope') return { outcome: 'skipped', why: 'rescope is not applied automatically yet' };
    if (!mayDecide(j.decision, suspended)) return { outcome: 'suspended', decision: j.decision, why: j.why };
    return apply(j.decision, j.why) ? { outcome: j.decision === 'park' ? 'parked' : 'closed', decision: j.decision, why: j.why, source: 'judge' } : { outcome: 'skipped', why: 'gh error' };
}

/** Decisions inside their veto window that the owner has reversed (comment, reopen, label removed). Returns rows for the log. */
export function findVetoes({ gh, history, now, owner }) {
    const out = [];
    for (const d of pendingDecisions(history, now)) {
        const [repo, num] = String(d.ref).split('#');
        if (!repo || !num) continue;
        const v = gh(['issue', 'view', num, '-R', repoSlug(repo), '--json', 'state,labels,comments']);
        if (v.code) continue;
        let issue;
        try { issue = JSON.parse(v.out || '{}'); } catch { continue; }
        const hit = detectVeto({
            record: { at: d.at, decision: d.decision },
            issue: { state: issue.state, labels: (issue.labels || []).map((l) => l.name), comments: (issue.comments || []).map((c) => ({ body: c.body, createdAt: c.createdAt, author: c.author?.login })) },
            now, owner,
        });
        if (hit.vetoed) out.push({ event: 'veto', ref: d.ref, decision: d.decision, how: hit.how, source: d.source === 'verifier' ? 'verifier' : undefined });
    }
    return out;
}
