#!/usr/bin/env node
// Undo two states nothing else in the kit leaves (both were cleared by hand, over and over, until 2026-12-26):
//   stale hold      bugbot hands a PR back with `needs-human`; the finding is then fixed or refuted, but the label stays,
//                   so merge-sweep skips the PR for good (darkmoon#717). Removed once bugbot's own gate passes on the head.
//   stranded issue  an issue keeps `imp:pr` after its PR was closed unmerged, and queue discovery skips it (.github#1046).
//                   Back to `imp:ready`; after MAX_REQUEUES of these, `imp:needs-human`.
// No model. Usage: node imps/unstick.mjs [--dry-run] [--pr owner/repo#n]. Log: ~/.imps/unstick.jsonl.
// Hourly, just before the merge sweep (merge-sweep.mjs main). Kill switch: IMPS_UNSTICK=0.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { HANDOFF_MARK } from './bugbot-autofix.mjs';
import { resolveQueueOwners } from './checkout.mjs';
import { withLeases } from './lease.mjs';
import { homeConfig, roleGate } from './roles.mjs';
import { stopGate } from './fleet-stop.mjs';

export const UNSTICK_MARK = '<!-- imp-unstick -->';
export const MAX_REQUEUES = 2;
export const QUIET_MS = 3600_000; // someone may still be about to reopen it
const HANDOFF_WINDOW_MS = 2 * 60_000; // bugbot posts the hand-back, then adds the label seconds later
const OURS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const t = (x) => Date.parse(x);

/** Is this PR's `needs-human` a bugbot hand-back whose reason is gone? `status` is `bugbot.mjs status` output. Pure. */
export function staleHold({ labels = [], labelEvents = [], comments = [], status = null } = {}) {
    const no = (reason) => ({ ok: false, reason });
    if (!labels.includes('needs-human')) return no('no needs-human label');
    const added = labelEvents.filter((e) => e.label === 'needs-human').at(-1);
    if (!added) return no('cannot tell who added the label');
    // risk-ack.mjs and people use the same label and the same account: only a hand-back right before it proves the source.
    const handoff = comments.some((c) => OURS.has(c.authorAssociation) && String(c.body).startsWith(HANDOFF_MARK)
        && t(added.at) >= t(c.createdAt) - 1000 && t(added.at) - t(c.createdAt) <= HANDOFF_WINDOW_MS);
    if (!handoff) return no('not a bugbot hand-back: a person or the risk check added it');
    if (!status?.gate?.ok) return no(`review gate: ${status?.gate?.reason || 'unreadable'}`);
    if (status.openThreads !== 0) return no('review threads still open');
    if (!status.checksGreen) return no('checks are not green');
    if (status.bugbot?.verdict === 'request_changes') return no('bugbot still asks for changes on the head');
    return { ok: true, reason: 'the finding was answered, the head is reviewed and green' };
}

/** What to do with an open `imp:pr` issue: { action: 'none' | 'requeue' | 'needs-human', reason, pr }. Pure. */
export function strandedIssue({ labels = [], labelledAt = null, prs = [], comments = [], now = Date.now() } = {}) {
    const none = (reason) => ({ action: 'none', reason });
    if (!labels.includes('imp:pr') || !labelledAt) return none('not labelled imp:pr');
    const held = labels.find((l) => /^(parked|epic|imp:(ready|working|needs-human|split))$/.test(l));
    if (held) return none(`already ${held}`);
    if (prs.some((p) => p.state === 'OPEN')) return none('its PR is open');
    if (prs.some((p) => p.state === 'MERGED' && t(p.mergedAt) >= t(labelledAt))) return none('its PR merged; what is left needs its own brief');
    const last = prs.filter((p) => p.state === 'CLOSED' && t(p.closedAt) >= t(labelledAt)).sort((a, b) => t(a.closedAt) - t(b.closedAt)).at(-1);
    if (!last) return none('no PR found for the label');
    if (now - t(last.closedAt) < QUIET_MS) return none('its PR closed under an hour ago');
    const before = comments.filter((c) => OURS.has(c.authorAssociation) && String(c.body).startsWith(UNSTICK_MARK)).length;
    return before >= MAX_REQUEUES
        ? { action: 'needs-human', pr: last.number, reason: `PR #${last.number} closed unmerged; already requeued ${before} times` }
        : { action: 'requeue', pr: last.number, reason: `PR #${last.number} closed unmerged` };
}

const gh = (args) => { const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }); return { code: r.status ?? 1, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }; };
const read = (run, args) => { const r = run(args); if (r.code) throw new Error(r.err || `gh ${args[0]} failed`); return JSON.parse(r.out); };
const COMMENTS = 'comments(last:100){nodes{body createdAt authorAssociation}}';
const LABELLED = 'itemTypes:[LABELED_EVENT';
const PR_Q = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){labels(first:50){nodes{name}} ${COMMENTS} timelineItems(last:100,${LABELLED}]){nodes{... on LabeledEvent{createdAt label{name}}}}}}}`;
const ISSUE_Q = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){labels(first:50){nodes{name}} ${COMMENTS} timelineItems(last:100,${LABELLED},CROSS_REFERENCED_EVENT]){nodes{... on LabeledEvent{createdAt label{name}} ... on CrossReferencedEvent{willCloseTarget source{... on PullRequest{number state closedAt mergedAt headRefName repository{nameWithOwner}}}}}}}}}`;
const ask = (run, q, slug, n) => { const [o, r] = slug.split('/'); return read(run, ['api', 'graphql', '-f', `query=${q}`, '-f', `o=${o}`, '-f', `r=${r}`, '-F', `n=${n}`]).data.repository; };
const names = (x) => x.labels.nodes.map((l) => l.name);
const labelEvents = (x) => x.timelineItems.nodes.filter((e) => e.label).map((e) => ({ label: e.label.name, at: e.createdAt }));

export function unstickPr({ run = gh, slug, number, status, dry = false }) {
    const pr = ask(run, PR_Q, slug, number).pullRequest;
    const row = { kind: 'stale-hold', ref: `${slug}#${number}`, ...staleHold({ labels: names(pr), labelEvents: labelEvents(pr), comments: pr.comments.nodes, status: status(slug, number) }) };
    if (row.ok && !dry) row.failed = run(['pr', 'edit', String(number), '-R', slug, '--remove-label', 'needs-human']).code !== 0;
    return row;
}

export function unstickIssue({ run = gh, slug, number, now = Date.now(), dry = false }) {
    const i = ask(run, ISSUE_Q, slug, number).issue;
    const prs = i.timelineItems.nodes.filter((e) => e.source?.number && e.source.repository.nameWithOwner === slug
        && (e.willCloseTarget || `${e.source.headRefName}-`.startsWith(`imp/${number}-`))).map((e) => e.source);
    const plan = strandedIssue({ labels: names(i), labelledAt: labelEvents(i).filter((e) => e.label === 'imp:pr').at(-1)?.at, prs, comments: i.comments.nodes, now });
    const row = { kind: 'stranded-issue', ref: `${slug}#${number}`, ok: plan.action !== 'none', ...plan };
    if (!row.ok || dry) return row;
    const to = plan.action === 'requeue' ? 'imp:ready' : 'imp:needs-human';
    // The note is the retry counter, so it goes first: no note, no requeue.
    const said = run(['issue', 'comment', String(number), '-R', slug, '--body', `${UNSTICK_MARK}\nPR #${plan.pr} was closed without merging and this issue still said \`imp:pr\`, which no runner picks up. Moved to \`${to}\`. To stop it instead, add \`parked\`.`]);
    row.failed = said.code !== 0 || run(['issue', 'edit', String(number), '-R', slug, '--add-label', to, '--remove-label', 'imp:pr']).code !== 0;
    return row;
}

/** Both sweeps over every queue owner. One unreadable item is logged and never stops the rest. */
export function unstick({ run = gh, owners, skip = () => false, status, now = Date.now(), dry = false, log = (r) => r }) {
    const rows = [];
    const each = (kind, label, act) => {
        for (const o of owners) {
            let hits = [];
            try { hits = read(run, ['search', kind, '--owner', o, '--state', 'open', '--label', label, '--limit', '100', '--json', 'repository,number']); } catch (e) { rows.push(log({ kind: 'error', ref: `${o} ${label}`, reason: String(e.message).slice(0, 200) })); }
            for (const h of hits) {
                const slug = h.repository.nameWithOwner;
                if (skip(slug)) continue;
                try { rows.push(log(act({ run, slug, number: h.number, status, now, dry }))); } catch (e) { rows.push(log({ kind: 'error', ref: `${slug}#${h.number}`, reason: String(e.message).slice(0, 200) })); }
            }
        }
    };
    each('prs', 'needs-human', unstickPr);
    each('issues', 'imp:pr', unstickIssue);
    return rows;
}

const BUGBOT = fileURLToPath(new URL('./bugbot.mjs', import.meta.url));
export const bugbotStatus = (slug, n) => { const r = spawnSync(process.execPath, [BUGBOT, 'status', `${slug}#${n}`], { encoding: 'utf8', windowsHide: true }); try { return JSON.parse(r.stdout); } catch { return null; } };

export function main(argv = process.argv.slice(2)) {
    const { values: o } = parseArgs({ args: argv, options: { 'dry-run': { type: 'boolean', default: false }, pr: { type: 'string' } } });
    if (process.env.IMPS_UNSTICK === '0' || !roleGate('merge', { name: 'unstick' }) || !stopGate('unstick', { argv })) return [];
    const dry = o['dry-run'];
    const home = process.env.IMPS_HOME || join(homedir(), '.imps');
    mkdirSync(home, { recursive: true });
    const log = (row) => { if (row.ok || row.kind === 'error') { if (!dry) appendFileSync(join(home, 'unstick.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n'); } console.log(`${dry ? '[dry] ' : ''}${row.kind} ${row.ref}: ${row.ok ? row.action || 'label removed' : 'left alone'} (${row.reason})${row.failed ? ' FAILED' : ''}`); return row; };
    if (o.pr) { const [slug, n] = o.pr.split('#'); return [log(unstickPr({ slug, number: Number(n), status: bugbotStatus, dry }))]; }
    const base = homeConfig();
    const owners = resolveQueueOwners(base, null, 'nitsuah');
    const off = new Set((withLeases(base, gh, { owners }).excludeRepos || []).map((x) => String(x).toLowerCase()));
    return unstick({ owners, status: bugbotStatus, dry, log, skip: (s) => off.has(s.toLowerCase()) || off.has(s.split('/')[1].toLowerCase()) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
