#!/usr/bin/env node
// felguard: the missing link between failed imps and "needs human" (Austin, 2026-12-01). Each cycle it scans
// open imp:failed / imp:needs-human issues and PRs across the queue owners, classifies the blocker from the
// evidence (labels, the imp-run record, kit marks, checks), and applies the next remedy on that class's ladder
// (felguard-lib.mjs). It resolves by default; only a missing credential, a paid/billing or destructive action,
// outreach in Austin's name, or hands on YOKAI/GHASTLY go to ONE digest issue, "Felguard: needs Austin".
// Every triage, remedy and outcome is a row in IMPS_HOME/felguard.jsonl; outcomes feed remedy success rates.
//   node felguard.mjs [--dry-run] [--max 6]
// Bounded (--max, IMPS_FELGUARD_MAX), idempotent (unchanged items are skipped by signature), kill switch IMPS_FELGUARD=0.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { DEFAULTS } from './defaults.mjs';
import { repoRef, repoSlug, resolveQueueOwners, briefFromComments, BRIEF_MARK } from './lib.mjs';
import { lintBrief } from './brieflint.mjs';
import { dueProposals, PROPOSAL_MARK } from './felguard-rsi.mjs';
import { SPLIT_LABEL } from './feed-slice.mjs';
import { REBRIEF_MAX, REBRIEF_RUNG } from './rebrief.mjs';
import { classify, chooseRemedy, remedyStats, signature, judgeOutcome, focusBrief, widenAllow, digestBody, decidedBody, FELGUARD_MARK } from './felguard-lib.mjs';
import { runDecideCycle } from './felguard-act.mjs';

export const DIGEST_TITLE = 'Felguard: needs Austin';
const LABELS = { 'felguard:triaged': '5319e7', 'felguard:requeued': '0e8a16', 'felguard:needs-austin': 'b60205', 'felguard:lane-visual': 'c5def5', 'felguard:lane-verify': 'c5def5', 'felguard:lockfile': 'fbca04', 'imp:needs-brief': 'fbca04', [SPLIT_LABEL]: 'fbca04' };
const OUTCOME_REMEDIES = new Set(['requeue', 'rebrief-focus', 'rebrief-agent', 'widen-allow', 'rerun-ci', 'update-branch', 'unblock-fix']);

export const readJsonl = (file) => { try { return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const parse = (s, d) => { try { return JSON.parse(s || ''); } catch { return d; } };

/** One felguard cycle. gh(args) -> { code, out }. Returns { triaged, resolved, human, deferred }. */
export async function runFelguard({ gh, home, config = {}, now = Date.now(), max = 6, dry = false, requeueCap = 3, log = () => {}, rebrief = null }) {
    let agentRuns = 0; // one model re-brief per cycle keeps a cycle short
    const logFile = join(home, 'felguard.jsonl');
    const write = (row) => { const r = { at: new Date(now).toISOString(), ...row }; log(r); if (!dry) appendFileSync(logFile, JSON.stringify(r) + '\n'); return r; };
    const history = readJsonl(logFile);
    const stats = remedyStats(history);
    const kitRepo = config.kitRepo || DEFAULTS.kitRepo;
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
        const cls = classify({ kind: 'issue', repo: e.repo, title: e.title, body: e.body, labels, comments: e.comments || [], kitRepo, checks: { failed: 0 }, mergeState: e.mergeState });
        const remedy = chooseRemedy(cls, history);
        const r = write({ event: 'remedy', id: e.id, kind: cls.cls, remedy, result: e.result, at: e.at });
        judged.add(e.id);
    }

    // 2. Outcomes of earlier decisions (once each), so the digest learns what's resolved.
    const decided = new Set(history.filter((e) => e.event === 'decision').map((e) => e.ref));
    const resolved = new Set(history.filter((e) => e.event === 'closed' || e.event === 'parked').map((e) => e.ref));
    const human = new Set();

    // 3. Find items with felguard:needs-austin/triaged labels that are still open
    const searchLabels = ['felguard:needs-austin', 'felguard:triaged'];
    const items = new Map();
    for (const label of searchLabels) {
        const r = gh(['search', 'issues', '--repo', kitRepo, '--state', 'open', '--label', label, '--limit', '100', '--json', 'number,title,body,labels,comments,updatedAt']);
        if (r.code) continue;
        const j = parse(r.out, {});
        for (const hit of j) {
            const ref = `${kitRepo}#${hit.number}`;
            items.set(ref, { ref, number: hit.number, repo: kitRepo, title: hit.title, body: hit.body, labels: hit.labels.map(l => l.name), comments: hit.comments || [], updatedAt: hit.updatedAt });
        }
    }

    // 4. Run the decide cycle for items with felguard labels
    const decide = await runDecideCycle({ gh, home, config, now, dry, log, judge: async (p) => {
        const { chat } = await import('./runner.mjs');
        return chat(p, { model: '9router', system: 'You are felguard judge. Answer in exactly two lines.' });
    }});

    // 5. The one digest. Rebuilt every cycle from the human items still open.
    const open = [...human.values()].filter((h) => h.cls === 'human' && items.has(h.ref));
    const body = digestBody(open.map((h) => ({ ref: h.ref, title: h.title, ask: h.ask || 'a decision', exact: h.exact })), { at: new Date(now).toISOString(), resolved, decided: decide.closed + decide.parked });
    // Append "Decided for you" section showing auto-handled items
    const fullBody = body + decidedBody(decide.decided, { at: new Date(now).toISOString() });
    if (!dry) {
        const found = parse(gh(['issue', 'list', '-R', kitRepo, '--state', 'open', '--search', `"${DIGEST_TITLE}" in:title`, '--json', 'number,title']).out, []).find((i) => i.title === DIGEST_TITLE);
        gh(found ? ['issue', 'edit', String(found.number), '-R', kitRepo, '--body', fullBody] : ['issue', 'create', '-R', kitRepo, '--title', DIGEST_TITLE, '--body', fullBody]);
    }

    // 6. Update history with new decisions
    for (const item of items.values()) {
        const ref = item.ref;
        const existing = history.find(e => e.ref === ref && e.event === 'decision' && Date.parse(e.at) > now - 30 * 24 * 60 * 60 * 1000);
        if (existing) continue;
        const result = decide.find(d => d.ref === ref);
        if (result) {
            write({ event: 'decision', ref, decision: result.outcome, why: result.why, at: new Date(now).toISOString() });
        }
    }

    return { triaged: decide.triaged, resolved, human, deferred: decide.deferred, decided: decide.decided };
}

const { VETO_DAYS } = await import('./felguard-veto.mjs');