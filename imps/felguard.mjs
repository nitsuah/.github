#!/usr/bin/env node
// felguard: the missing link between failed imps and "needs human" (Austin, 2026-12-01). Each cycle it scans
// open imp:failed / imp:needs-human issues and PRs across the queue owners, classifies the blocker from the
// evidence (labels, the imp-run record, kit marks, checks), and applies the next remedy on that class's ladder
// (felguard-lib.mjs). It resolves by default; only a missing credential, a paid/billing or destructive action,
// outreach in Austin's name, or hands on YOKAI/GHASTLY go to ONE digest issue, "Felguard: needs Austin". Before that,
// felguard-act.mjs verifies, judges or decides; off with "felguardDecide": false or IMPS_FELGUARD_DECIDE=0.
// Every triage, remedy and outcome is a row in IMPS_HOME/felguard.jsonl; outcomes feed remedy success rates.
//   node felguard.mjs [--dry-run] [--max 6]
// Bounded (--max, IMPS_FELGUARD_MAX), idempotent (unchanged items are skipped by signature), kill switch IMPS_FELGUARD=0.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { DEFAULTS } from './defaults.mjs';
import { repoRef, repoSlug, resolveQueueOwners, briefFromComments, BRIEF_MARK } from './lib.mjs';
import { lintBrief } from './brieflint.mjs';
import { dueProposals, PROPOSAL_MARK } from './felguard-rsi.mjs';
import { SPLIT_LABEL } from './feed-slice.mjs';
import { REBRIEF_MAX, REBRIEF_RUNG } from './rebrief.mjs';
import { rateGate } from './rate-gate.mjs';
import { withLeases } from './lease.mjs';
import { roleGate } from './roles.mjs';
import { isEpicIssueBody } from './brief-comments.mjs';
import { isGroomable } from './groom/groom-select.mjs';
import { fixRoundHolds } from './fix-lock.mjs';
import { deadPrTrigger, deadPrEnabled, rebriefDeadPr } from './felguard-dead-pr.mjs';
import { decideItem, decideEnabled, findVetoes } from './felguard-act.mjs';
import { suspendedKinds, pendingDecisions } from './felguard-veto.mjs';
import { classify, chooseRemedy, remedyStats, signature, judgeOutcome, focusBrief, widenAllow, digestBody, FELGUARD_MARK, LADDERS } from './felguard-lib.mjs';
import { stopGate } from './fleet-stop.mjs';

export const DIGEST_TITLE = 'Felguard: needs Austin';
const LABELS = { 'felguard:triaged': '5319e7', 'felguard:requeued': '0e8a16', 'felguard:needs-austin': 'b60205', 'felguard:lane-visual': 'c5def5', 'felguard:lane-verify': 'c5def5', 'felguard:lane-session': 'c5def5', 'felguard:lockfile': 'fbca04', 'imp:needs-brief': 'fbca04', [SPLIT_LABEL]: 'fbca04' };
const OUTCOME_REMEDIES = new Set(['requeue', 'rebrief-focus', 'rebrief-agent', 'widen-allow', 'rerun-ci', 'update-branch', 'unblock-fix']);

/** A tracker or the owner's own checklist only lists work: it is never itself an item that needs the owner. */
export const isTracker = ({ title = '', body = '', labels = [] }) => /^\s*(?:owner checklist|tracker|epic)\b/i.test(title)
    || labels.some((l) => l === 'epic' || l === 'tracking') || isEpicIssueBody(body) || isGroomable({ body }).ok === false;
const readJsonl = (file) => { try { return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const parse = (s, d) => { try { return JSON.parse(s || ''); } catch { return d; } };

/** One felguard cycle. gh(args) -> { code, out }. Returns { triaged, resolved, human, deferred }. */
export async function runFelguard({ gh, home, config = {}, now = Date.now(), max = 6, dry = false, requeueCap = 3, log = () => {}, rebrief = null, judge = null, host = undefined }) {
    let agentRuns = 0; // one model re-brief per cycle keeps a cycle short
    const logFile = join(home, 'felguard.jsonl');
    const write = (row) => { const r = { at: new Date(now).toISOString(), ...row }; log(r); if (!dry) appendFileSync(logFile, JSON.stringify(r) + '\n'); return r; };
    const history = readJsonl(logFile);
    const stats = remedyStats(history);
    const kitRepo = (config.kitRepo || DEFAULTS.kitRepo);
    const kitName = kitRepo.split('/')[1];
    const circuit = parse((() => { try { return readFileSync(join(home, 'circuit.json'), 'utf8'); } catch { return ''; } })(), {});
    const circuitOpen = Boolean(circuit.open && Date.parse(circuit.openUntil) > now);
    const excluded = new Set((config.excludeRepos || []).map((x) => String(x).toLowerCase()));

    // 1. Outcomes of earlier remedies (once each), so the ladder learns what works.
    const judged = new Set(history.filter((e) => e.event === 'outcome').map((e) => e.remedyId));
    for (const e of history.filter((x) => x.event === 'remedy' && !x.status && OUTCOME_REMEDIES.has(x.remedy) && !judged.has(x.id) && now - Date.parse(x.at) > 30 * 60_000)) {
        const v = gh([e.kind === 'pr' ? 'pr' : 'issue', 'view', String(e.number), '-R', repoSlug(e.repo), '--json', 'state,labels,comments']);
        if (v.code) continue;
        const j = parse(v.out, {});
        const labels = (j.labels || []).map((l) => l.name);
        const failedSince = (j.comments || []).some((c) => Date.parse(c.createdAt) > Date.parse(e.at) && /<!-- imp-run |Needs a new brief|imp:needs-human/.test(c.body || ''));
        const result = judgeOutcome({ at: e.at, now, state: j.state, labels, failedSince });
        if (result) write({ event: 'outcome', remedyId: e.id, ref: e.ref, cls: e.cls, remedy: e.remedy, result });
    }

    // 1b. Owner vetoes of earlier decisions are logged; two inside two weeks pause that kind of decision.
    const deciding = Boolean(judge) && decideEnabled(config, process.env);
    if (deciding) for (const v of findVetoes({ gh, history, now, owner: config.owner || DEFAULTS.owner })) { write(v); history.push({ at: new Date(now).toISOString(), ...v }); }
    const suspended = suspendedKinds(history, now);

    // 2. Scan. Issues and PRs under both labels, every queue owner, deduped.
    const owners = resolveQueueOwners(config, null, DEFAULTS.owner);
    const items = new Map();
    let blind = false; // a failed scan is not "nothing needs a person"
    for (const owner of owners) for (const kind of ['issues', 'prs']) for (const label of ['imp:failed', 'imp:needs-human']) {
        const r = gh(['search', kind, '--owner', owner, '--state', 'open', '--label', label, '--limit', '100', '--json', 'repository,number,updatedAt']);
        if (r.code) blind = true;
        for (const hit of parse(r.out, [])) {
            if (excluded.has(`${owner}/${hit.repository.name}`.toLowerCase())) continue;
            const repo = repoRef(hit.repository.name, owner);
            items.set(`${repo}#${hit.number}`, { repo, number: hit.number, kind: kind === 'prs' ? 'pr' : 'issue', updatedAt: hit.updatedAt });
        }
    }
    const lastSig = new Map(history.filter((e) => e.event === 'triage').map((e) => [e.ref, e.sig]));
    const human = new Map(history.filter((e) => e.event === 'triage').map((e) => [e.ref, e.status === 'decided' ? { ...e, cls: 'decided' } : e]));
    const trackers = new Set();
    let triaged = 0; let resolved = 0; let requeued = 0; const deferred = [];

    for (const it of [...items.values()].sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))) {
        if (triaged >= max) break;
        const ref = `${it.repo}#${it.number}`;
        const slug = repoSlug(it.repo);
        const fields = it.kind === 'pr' ? 'title,body,labels,comments,mergeStateStatus,statusCheckRollup,headRefName,commits' : 'title,body,labels,comments';
        const v = gh([it.kind, 'view', String(it.number), '-R', slug, '--json', fields]);
        if (v.code) continue;
        const j = parse(v.out, {});
        const comments = j.comments || [];
        const ev = { kind: it.kind, repo: it.repo, number: it.number, title: j.title, body: j.body, kitRepo: kitName,
            labels: (j.labels || []).map((l) => l.name), comments: comments.map((c) => c.body || ''), mergeState: j.mergeStateStatus,
            checks: { failed: (j.statusCheckRollup || []).filter((c) => ['FAILURE', 'ERROR', 'TIMED_OUT'].includes(c.conclusion || c.state)).length } };
        // A dead imp PR (failed fix rounds, quiet for 2 h) is closed and its issue re-briefed (felguard-dead-pr.mjs). Checked before the
        // signature skip because "quiet for 2 h" changes without the PR changing. `skipped` falls through to the normal ladder.
        if (it.kind === 'pr' && deadPrEnabled() && triaged < max) {
            const dead = deadPrTrigger({ labels: ev.labels, headRefName: j.headRefName, comments, commits: j.commits }, { now, leased: excluded.has(it.repo.toLowerCase()) || excluded.has(slug.toLowerCase()) || fixRoundHolds(slug) });
            if (dead.dead) {
                const r = rebriefDeadPr({ gh, slug, pr: it.number, prData: j, dry });
                if (r.status === 'deferred') { write({ event: 'dead-imp-skip', ref, why: r.why }); continue; }
                if (r.status !== 'skipped') {
                    triaged++;
                    write({ event: 'dead-imp-rebrief', ref, repo: it.repo, number: it.number, why: dead.why, ...r });
                    human.delete(ref);
                    if (r.status === 'applied') resolved++;
                    continue;
                }
                write({ event: 'dead-imp-skip', ref, why: r.why });
            }
        }
        if (it.kind === 'issue' && isTracker(ev)) { trackers.add(ref); continue; }
        const sig = signature(ev);
        if (lastSig.get(ref) === sig) { if (human.get(ref)?.cls !== 'human') human.delete(ref); continue; }
        const c = classify(ev);
        if (LADDERS[c.cls]?.length === 0) continue;
        if (ev.labels.includes('felguard:decided')) continue; // decided already; the owner's veto is read by findVetoes
        // With the agent re-brief off, its rung counts as used up so the ladder goes on.
        const tried = [...history.filter((e) => e.event === 'remedy' && e.ref === ref).map((e) => e.remedy), ...(rebrief ? [] : Array(REBRIEF_MAX).fill(REBRIEF_RUNG))];
        const remedy = c.cls === 'human' ? 'digest' : chooseRemedy(c.cls, tried, stats);
        triaged++;
        const mark = `${FELGUARD_MARK} ${JSON.stringify({ cls: c.cls, remedy, sig })} -->`;
        const note = (text) => dry || gh([it.kind, 'comment', String(it.number), '-R', slug, '--body', `${mark}\n${text}`]).code === 0;
        const label = (add = [], remove = []) => {
            if (dry) return true;
            for (const l of add) if (LABELS[l]) gh(['label', 'create', l, '-R', slug, '-c', LABELS[l], '--force']);
            return gh([it.kind, 'edit', String(it.number), '-R', slug, ...add.flatMap((l) => ['--add-label', l]), ...remove.flatMap((l) => ['--remove-label', l])]).code === 0;
        };
        const requeue = (why) => {
            if (circuitOpen || requeued >= requeueCap) { deferred.push(ref); return 'deferred'; }
            requeued++;
            return label(['imp:ready', 'felguard:triaged', 'felguard:requeued'], ['imp:failed', 'imp:needs-human']) && note(`**Felguard:** ${c.why}. ${why} Back on \`imp:ready\`; this does not count against the brief.`) ? 'applied' : 'error';
        };
        let status = 'applied';
        // Anything bound for the digest is decided first; decideItem keeps the owner-only kinds with the owner.
        const decision = remedy === 'digest' && it.kind === 'issue' && deciding && !dry && !history.some((e) => e.event === 'veto' && e.ref === ref)
            ? await decideItem({ ref, slug, number: it.number, title: j.title, body: j.body, comments: ev.comments, human: c.cls === 'human' ? c.why : null, gh, judge, suspended, now, config, env: process.env, host }) : null;
        if (decision?.decision && ['closed', 'parked', 'rescoped'].includes(decision.outcome)) {
            write({ event: 'decision', ref, title: String(j.title || '').slice(0, 120), decision: decision.decision, why: decision.why, source: decision.source });
            status = 'decided';
        } else if (decision) write({ event: 'decide-skip', ref, outcome: decision.outcome, why: decision.why });
        if (status === 'decided') { /* applied by decideItem */ } else if (remedy === 'requeue') status = requeue('The cause is fixed or transient, so the same brief gets another run.');
        else if (remedy === 'rebrief-focus' || remedy === 'widen-allow') {
            const brief = briefFromComments(comments);
            const next = brief && (remedy === 'widen-allow' ? widenAllow(brief, c.paths) : focusBrief(brief, c));
            const lint = next && lintBrief(next);
            if (!next || lint.problems.length) status = 'skipped';
            else if (circuitOpen || requeued >= requeueCap) { deferred.push(ref); status = 'deferred'; }
            else status = (dry || gh(['issue', 'comment', String(it.number), '-R', slug, '--body', `${BRIEF_MARK}\n\`\`\`markdown\n${next.trim()}\n\`\`\`\n${mark}`]).code === 0) ? requeue('Posted a sharper brief (a new brief resets the attempt count).') : 'error';
        } else if (remedy === 'rebrief-agent') {
            const brief = briefFromComments(comments);
            if (!brief) status = 'skipped';
            // Deferred before the model call: a brief posted now could not be requeued, and the next cycle would post another.
            else if (agentRuns >= 1 || circuitOpen || requeued >= requeueCap) { deferred.push(ref); status = 'deferred'; } else {
                agentRuns++;
                const n = tried.filter((t) => t === 'rebrief-agent').length;
                const r = await rebrief({ repo: it.repo, slug, number: it.number, title: j.title, brief, comments: ev.comments, tries: n });
                if (!r.brief) { status = 'skipped'; write({ event: 'rebrief-refused', ref, why: r.why, tries: n + 1 }); }
                else status = (dry || gh(['issue', 'comment', String(it.number), '-R', slug, '--body', `${BRIEF_MARK}\n\`\`\`markdown\n${r.brief}\n\`\`\`\n${mark}`]).code === 0)
                    ? requeue(r.fitted ? "Rewrote the brief's commands for the repo's package manager and test config (no model)." : `An agent rewrote the brief from the gate failures and reviews (re-brief ${n + 1} of 3; a new brief resets the attempt count).`) : 'error';
            }
        } else if (remedy === 'rerun-ci') {
            const runs = parse(gh(['run', 'list', '-R', slug, '--branch', String(j.headRefName || ''), '--status', 'failure', '--limit', '1', '--json', 'databaseId']).out, []);
            status = runs[0] && (dry || gh(['run', 'rerun', String(runs[0].databaseId), '-R', slug, '--failed']).code === 0) ? 'applied' : 'skipped';
        } else if (remedy === 'update-branch') status = dry || gh(['pr', 'update-branch', String(it.number), '-R', slug]).code === 0 ? 'applied' : 'error';
        else if (remedy === 'unblock-fix') status = label(['felguard:triaged'], ['imp:needs-human']) && note(`**Felguard:** ${c.why}. Returned to the fix sweep.`) ? 'applied' : 'error';
        else if (remedy === 'route-visual' || remedy === 'route-verify' || remedy === 'route-session') {
            const lane = { 'route-visual': 'felguard:lane-visual', 'route-verify': 'felguard:lane-verify', 'route-session': 'felguard:lane-session' }[remedy];
            const noteText = remedy === 'route-session'
                ? `**Felguard:** ${c.why}. Routed to the \`${lane}\` lane (a session with the workflow-scope token opens the PR; imps cannot touch .github/), not to Austin.`
                : `**Felguard:** ${c.why}. Routed to the \`${lane}\` agent lane (a session with a browser picks these up), not to Austin.`;
            status = label([lane, 'felguard:triaged'], ['imp:needs-human', ...(c.cls === 'research' ? ['imp:failed'] : [])]) && note(noteText) ? 'applied' : 'error';
        } else if (remedy === 'kit-link') {
            const prs = parse(gh(['pr', 'list', '-R', kitRepo, '--state', 'all', '--search', `${it.number} in:body`, '--limit', '10', '--json', 'number,state']).out, []).filter((p) => p.state !== 'CLOSED');
            status = prs.length && label(['felguard:triaged'], ['imp:needs-human']) && note(`**Felguard:** kit work in progress: ${prs.map((p) => `#${p.number} (${p.state.toLowerCase()})`).join(', ')}.`) ? 'applied' : 'skipped';
        } else if (remedy === 'digest') status = label(['felguard:needs-austin', 'felguard:triaged'], c.cls === 'human' ? [] : ['imp:ready']) ? 'applied' : 'error';
        else if (remedy === 'lockfile-lane') status = label(['felguard:lockfile', 'felguard:triaged'], ['imp:needs-human']) && note(`**Felguard:** ${c.why}. Queued for the lockfile lane (deterministic npm update/override, no model).`) ? 'applied' : 'error';
        // The feeder takes `imp:split` issues first, one slice at a time (feed-slice.mjs). This used to be imp:needs-brief, which nothing read.
        else if (remedy === 'split') status = label(['felguard:triaged', SPLIT_LABEL], ['imp:failed', 'imp:needs-human', 'imp:ready']) && note(`**Felguard:** ${c.why}, and a sharper brief didn't land it. Marked \`${SPLIT_LABEL}\`: the feeder splits off one small slice at a time and queues it.`) ? 'applied' : 'error';
        else status = 'proposal-due'; // kit-proposal: the RSI step below files it
        if (status === 'deferred') { triaged--; continue; }
        // A skipped rung is still "tried" (the next cycle climbs the ladder), so only applied/proposal states pin the signature.
        write({ event: 'triage', ref, repo: it.repo, number: it.number, kind: it.kind, title: String(j.title || '').slice(0, 120), cls: c.cls, why: c.why, ask: c.ask || null, exact: c.exact || null, remedy, sig: ['applied', 'proposal-due', 'decided'].includes(status) ? sig : null, status });
        write({ event: 'remedy', id: `${ref}@${now}`, ref, repo: it.repo, number: it.number, kind: it.kind, cls: c.cls, remedy, ...(status === 'applied' ? {} : { status }) });
        if (status === 'decided') { human.delete(ref); resolved++; }
        else if (c.cls === 'human') human.set(ref, { ref, cls: 'human', ask: c.ask, exact: c.exact, title: j.title });
        else if (remedy === 'digest') human.set(ref, { ref, cls: 'human', ask: `review it: ${c.why}, and ${history.filter((e) => e.event === 'remedy' && e.ref === ref && e.remedy === REBRIEF_RUNG && !e.status).length} agent re-briefs and a split did not land it`, exact: 're-scope the issue, write the brief yourself, or close it', title: j.title });
        else { human.delete(ref); if (status === 'applied') resolved++; }
    }

    // 3. RSI: recurring classes (or exhausted ladders) become kit-improvement issues with a brief, so the imps open the
    // PR through the normal gate, bugbot and CodeRabbit. IMPS_FELGUARD_PROPOSALS per day (default 1; 0 turns it off).
    const cap = Number(process.env.IMPS_FELGUARD_PROPOSALS ?? config.felguardProposals ?? 1);
    const all = [...history, ...(dry ? [] : readJsonl(logFile).slice(history.length))];
    const filedToday = all.filter((e) => e.event === 'proposal' && now - Date.parse(e.at) < 86400_000).length;
    if (cap > 0) {
        const listed = gh(['issue', 'list', '-R', kitRepo, '--state', 'open', '--search', 'felguard in:title', '--limit', '50', '--json', 'title']);
        const openTitles = parse(listed.out, []).map((i) => i.title);
        for (const p of listed.code ? [] : dueProposals({ log: all, openTitles, filedToday, cap, now, kitName })) {
            if (dry) { log({ event: 'proposal-dry', cls: p.cls, title: p.title }); continue; }
            const made = gh(['issue', 'create', '-R', kitRepo, '--title', p.title, '--body', p.body]);
            const num = (String(made.out).match(/\/issues\/(\d+)/) || [])[1];
            if (made.code || !num) continue;
            gh(['issue', 'comment', num, '-R', kitRepo, '--body', `${BRIEF_MARK}\n\`\`\`markdown\n${p.brief.replace('issue: (set after create)', `issue: ${num}`)}\n\`\`\`\n${PROPOSAL_MARK(p.cls)}`]);
            gh(['issue', 'edit', num, '-R', kitRepo, '--add-label', 'imp', '--add-label', 'imp:ready']);
            write({ event: 'proposal', cls: p.cls, issue: Number(num) });
        }
    }

    // 4. The one digest. Rebuilt every cycle from the human items still open.
    const open = [...human.values()].filter((h) => h.cls === 'human' && items.has(h.ref) && !trackers.has(h.ref) && !isTracker({ title: h.title }));
    const body = digestBody(open.map((h) => ({ ref: h.ref, title: h.title, ask: h.ask || 'a decision', exact: h.exact })), { at: new Date(now).toISOString(), resolved, decided: pendingDecisions(dry ? history : readJsonl(logFile), now), paused: suspended });
    if (!dry && !blind) {
        // The status line's `need you` reads this: the same items the digest lists.
        writeFileSync(join(home, 'felguard-owner.json'), JSON.stringify({ at: new Date(now).toISOString(), refs: open.map((h) => h.ref) }));
        const seen = gh(['issue', 'list', '-R', kitRepo, '--state', 'open', '--search', `"${DIGEST_TITLE}" in:title`, '--json', 'number,title']);
        const found = parse(seen.out, []).find((i) => i.title === DIGEST_TITLE);
        if (!seen.code) gh(found ? ['issue', 'edit', String(found.number), '-R', kitRepo, '--body', body] : ['issue', 'create', '-R', kitRepo, '--title', DIGEST_TITLE, '--body', body]);
    }
    return { triaged, resolved, human: open.length, deferred, digest: body };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    if (process.env.IMPS_FELGUARD === '0') process.exit(0);
    const { values: o } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, max: { type: 'string' } } });
    const { HOME, sh } = await import('./runner.mjs');
    const baseConfig = parse((() => { try { return readFileSync(join(HOME, 'config.json'), 'utf8'); } catch { return ''; } })(), {});
    if (baseConfig.felguard === false || !roleGate('warlocks', { name: 'felguard', config: baseConfig }) || !stopGate('felguard')) process.exit(0);
    const gh = (args) => { const r = sh('gh', args); return { code: r.code, out: r.out }; };
    const config = withLeases(baseConfig, gh, { owners: resolveQueueOwners(baseConfig, null, DEFAULTS.owner) }); // leased repos join excludeRepos
    const gate = process.env.IMPS_RATE_GATE === '0' ? { skip: false } : rateGate(gh, { min: Number(config.minCoreRemaining) || undefined });
    if (gate.skip) { console.log(`felguard: skipped, ${gate.why}`); process.exit(0); }
    const max = Number(o.max ?? process.env.IMPS_FELGUARD_MAX ?? config.felguardMax ?? 6) || 6;
    // The agent re-brief (rebrief.mjs) asks 9router; "felguardRebrief": false or IMPS_FELGUARD_REBRIEF=0 turns it off.
    const { chat, rows: readRows } = await import('./runner.mjs');
    const { plainAnswer } = await import('./planner.mjs');
    const { makeRebrief } = await import('./rebrief.mjs');
    const readMemory = (name) => { try { return readFileSync(new URL(`./memory/${name}.md`, import.meta.url), 'utf8'); } catch { return ''; } };
    const rebrief = config.felguardRebrief === false || process.env.IMPS_FELGUARD_REBRIEF === '0' ? null : makeRebrief({ gh, chat, plainAnswer, readMemory, readRows });
    const { decideEnabled: on } = await import('./felguard-act.mjs');
    const judge = on(config, process.env) ? (prompt) => plainAnswer(chat, { prompt, maxTokens: 900 }) : null;
    const r = await runFelguard({ gh, home: HOME, config, max, dry: Boolean(o['dry-run']), log: (row) => console.log(JSON.stringify(row)), rebrief, judge });
    console.log(`felguard: triaged ${r.triaged}, resolved ${r.resolved}, needs Austin ${r.human}, deferred ${r.deferred.length}`);
}
