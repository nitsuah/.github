// dispatch.mjs's per-issue pick: fill the cycle's --max slots with queued issues that can run, and write their briefs.
// Moved out of dispatch.mjs unchanged, wrapped in pickCycle; the body stays at column 0 so it matches byte for byte.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isGroomable } from './groom/groom-select.mjs';
import { feedbackEligible, feedbackSection, parseBrief, parseDepends, unmetDepends, infraCooling, pickIssues, briefFromComments, missingBriefRequiresUnready, loopBudget, configNumber, issueFailures, briefCommentAt, hasMark, isEpicIssueBody, withKind, CAP_MARK, VISUAL_MARK, isVisualWork, NO_BRIEF_MARK, validateBriefMeta, pendingPicks, briefSourceHash, coveringMergeAt, foreignLiveClaim, liveCommitRecoveryClaim, repoSlug, refDirName } from './lib.mjs';
import { DEFAULTS } from './defaults.mjs';
import { claimRows, dayCapped } from './attempts.mjs';
import { maxOnlyRefusal } from './job-model.mjs';
import { timeoutHold } from './timeouts.mjs';
import { repoSigCooling } from './run-signature.mjs';
import { HOME, HOME_CONFIG, o, briefAuthors, perRepo, dry, MACHINE, PROVENANCE, log, gh, ghJson, githubNow } from './dispatch-ctx.mjs';
import { relabel, comment } from './dispatch-github.mjs';
import { readLedger } from './dispatch-proc.mjs';
import { blockedDep } from './dispatch-sweeps.mjs';
import { otherLock } from './dispatch-lock.mjs';
import { fleetRuns } from './fleet-caps.mjs';

export function pickCycle(queued, repos) {
const picked = [];
// Read the ledger again: the fix sweep above may have added rounds.
// readLedger, not readFileSync: a fresh machine has no runs.jsonl yet.
// Live GitHub state for the failures behind a cooldown. A failed lookup returns null: the failure still counts.
const evidenceCache = new Map();
const mergedPrCache = new Map();
const cooldownEvidence = (repo, issue) => {
    const key = `${repo}#${issue}`;
    if (!evidenceCache.has(key)) {
        let found = null;
        try {
            const slug = repoSlug(repo);
            const data = ghJson(['issue', 'view', String(issue), '-R', slug, '--json', 'state,comments']);
            const current = briefFromComments(data.comments || [], { allowedAuthors: briefAuthors });
            found = { closed: data.state === 'CLOSED', mergedAt: null, briefHash: current ? briefSourceHash(current) : null };
            // Looked up last: if it fails, what the issue itself showed still stands.
            if (!mergedPrCache.has(repo)) mergedPrCache.set(repo, ghJson(['pr', 'list', '-R', slug, '--state', 'merged', '--limit', '100', '--json', 'body,mergedAt,closingIssuesReferences']));
            found.mergedAt = coveringMergeAt(mergedPrCache.get(repo), issue, slug);
        } catch (e) {
            log({ event: 'cooldown-evidence-error', repo, number: issue, error: String(e.message).slice(0, 200) });
        }
        evidenceCache.set(key, found);
    }
    return evidenceCache.get(key);
};
const budget = loopBudget(readLedger(), Date.now(), { kit: PROVENANCE.kitSha, evidence: cooldownEvidence, cooldownMs: configNumber(HOME_CONFIG, 'cooldownMs', DEFAULTS.cooldownMs) });
// The other cycle's accepted-but-unstarted picks have no ledger row yet; count them so main and overflow
// together never exceed the daily cap.
budget.runsLast24h += pendingPicks(otherLock(), readLedger());
// And so do the other machines' runs, as their heartbeats report them (fleet-caps.mjs).
const peers = fleetRuns({ gh, config: HOME_CONFIG, machine: MACHINE });
if (peers.error) log({ event: 'fleet-cap-unreadable', error: peers.error }); // fail closed: nothing is picked
budget.runsLast24h += peers.runs;
// An issue with no brief is skipped below, so it must not use up one of the --max
// slots (with --max 1 a briefless issue at the head of the queue starved the cycle
// every hour). Pick in batches until the slots hold issues that can run.
function* pickable() {
    let pool = queued;
    while (picked.length < Number(o.max)) {
        const taken = (repo) => picked.filter((p) => p.repo === repo).length;
        const batch = pickIssues({
            candidates: pool,
            repos: Object.fromEntries(Object.entries(repos).map(([k, v]) => [k, { ...v, impPRs: (v.impPRs || 0) + taken(k) }])),
            // wip is not reduced here: the impPRs bump above already counts what is picked.
            max: Number(o.max) - picked.length, cycleMax: Number(o.max), wip: Number(o.wip), perRepo,
            dailyCap: Number(o['daily-cap']) - picked.length, ...budget,
        });
        if (!batch.length) return;
        pool = pool.filter((c) => !batch.includes(c));
        yield* batch;
    }
}
for (const i of pickable()) {
    const refused = maxOnlyRefusal(i.repo);
    if (refused) {
        log({ event: 'skip-max-only', repo: i.repo, number: i.number, reason: refused });
        continue;
    }
    const issueData = ghJson(['issue', 'view', String(i.number), '-R', repoSlug(i.repo), '--json', 'body,comments,labels']);
    const comments = issueData.comments || [];
    const liveLabels = (issueData.labels || []).map((label) => label.name);
    // Search lags by up to a minute: the other cycle may have run this issue since.
    if (!liveLabels.includes('imp:ready')) {
        log({ event: 'skip', repo: i.repo, number: i.number, reason: 'no longer imp:ready' });
        continue;
    }
    if (isEpicIssueBody(issueData.body)) {
        log({ event: 'skip-epic', repo: i.repo, number: i.number });
        continue;
    }
    // A parked, epic, split or needs-human issue, or a generated tracker issue, is never run even with imp:ready on it.
    const groomable = isGroomable({ labels: liveLabels, body: issueData.body });
    if (!groomable.ok) {
        log({ event: 'skip-not-groomable', repo: i.repo, number: i.number, reason: groomable.reason });
        continue;
    }
    // Visual/UX work is never imp work, even when a brief is posted and imp:ready re-added.
    if (isVisualWork(liveLabels)) {
        log({ event: 'skip-visual', repo: i.repo, number: i.number });
        if (!dry) {
            try {
                // Keep imp:ready until the durable explanation exists; a failed comment must be retryable.
                if (!hasMark(comments, VISUAL_MARK))
                    comment(i.repo, i.number, `${VISUAL_MARK}
This issue is labelled \`ux-review\` (visual work: promo spots, screenshots), which imps never take. No test can verify it, and those runs end at the no-edit watchdog. Labelled \`imp:needs-human\`: do it in a \`/promo\` session, or remove \`ux-review\` if it's really a code task with a test.`);
                relabel(i.repo, i.number, 'imp:needs-human', ['imp:ready']);
            } catch (e) {
                log({ event: 'issue-note-error', repo: i.repo, number: i.number, error: e.message });
            }
        }
        continue;
    }
    const brief = briefFromComments(comments, { allowedAuthors: briefAuthors });
    if (!brief) {
        log({ event: 'no-brief', repo: i.repo, number: i.number });
        if (!dry && missingBriefRequiresUnready(i.labels, brief)) {
            try {
                gh(['issue', 'edit', String(i.number), '-R', repoSlug(i.repo), '--remove-label', 'imp:ready']);
                log({ event: 'unready-no-brief', repo: i.repo, number: i.number });
            } catch (e) {
                log({ event: 'label-cleanup-error', repo: i.repo, number: i.number, out: String(e.message).slice(-300) });
            }
        }
        if (!hasMark(comments, NO_BRIEF_MARK)) {
            try {
                comment(i.repo, i.number, NO_BRIEF_MARK + "\nThis issue was labelled `imp:ready` but has no trusted marker-first brief comment, so the dispatcher skipped it. Keep `imp:ready` off until a trusted comment starting with `<!-- imp-brief -->` is added (see imps/STANDARD.md). Not repeating this note.");
            } catch (e) {
                log({ event: 'issue-note-error', repo: i.repo, number: i.number, error: e.message });
            }
        }
        continue;
    }
    // Preflight: validate brief front matter has matching repo/issue before any run starts
    const metaErr = validateBriefMeta(brief, i.repo, i.number);
    if (metaErr) {
        log({ event: 'invalid-brief', repo: i.repo, number: i.number, reason: metaErr });
        if (!dry) {
            try {
                relabel(i.repo, i.number, 'imp:failed', ['imp:ready']);
                comment(i.repo, i.number, `<!-- imp-invalid-brief -->\nInvalid brief:\n\n${metaErr}\n\nFix the \`<!-- imp-brief -->\` comment (\`node imps/brieflint.mjs <file>\` checks it) and re-add \`imp:ready\`. Front matter needs \`repo:\` and \`issue:\` matching this issue (e.g., \`repo: fire\`, \`issue: 166\`).`);
            } catch (e) {
                log({ event: 'issue-note-error', repo: i.repo, number: i.number, error: e.message });
            }
        }
        continue;
    }
    // Per-issue attempt cap: stop feeding an issue that keeps failing. A newer
    // brief comment (a human re-brief) resets the count.
    const briefAt = briefCommentAt(comments, { allowedAuthors: briefAuthors });
    i.briefAt = briefAt;
    i.elsewhere = claimRows(comments, i.repo, i.number, MACHINE); // other machines' failed runs count too
    // A brief that hit the run limit twice, on any machine, does not run again (timeouts.mjs, #1108).
    const hold = timeoutHold({ comments, rows: readLedger(), repo: i.repo, issue: i.number, allowedAuthors: briefAuthors });
    if (hold) {
        log({ event: 'timeout-rebrief', repo: i.repo, number: i.number, runs: hold.runs });
        if (!dry) {
            try {
                // The note first: without it the issue keeps imp:ready, so a later cycle posts it.
                if (hold.note) comment(i.repo, i.number, hold.note);
                relabel(i.repo, i.number, 'imp:failed', ['imp:ready']);
            } catch (e) {
                log({ event: 'issue-note-error', repo: i.repo, number: i.number, error: e.message });
            }
        }
        continue;
    }
    // Rate-limit cooldown: the issue stays imp:ready but is not picked until the old runs age out.
    if (infraCooling(readLedger(), i.repo, i.number)) {
        log({ event: 'infra-cooldown', repo: i.repo, number: i.number });
        continue;
    }
    // 24-hour cap: stop picking this issue if it failed MAX_ISSUE_FAILURES_PER_24H times in the last rolling 24 hours, regardless of briefs.
    if (dayCapped([...readLedger(), ...i.elsewhere], i.repo, i.number, {})) {
        log({ event: 'issue-day-cap', repo: i.repo, number: i.number });
        continue;
    }
    // Repo-level pause: the last three runs here failed the same repo or toolchain way, so another issue would burn a run on the same cause.
    // No relabel and no comment: the repo is picked again once those runs age out of the window.
    if (process.env.IMPS_SIG_COOLING !== '0') {
        const sc = repoSigCooling(readLedger(), i.repo, {});
        if (sc) {
            log({ event: 'repo-sig-cooling', repo: i.repo, number: i.number, sig: sc.sig, fix: sc.fix });
            continue;
        }
    }
    const fails = issueFailures([...readLedger(), ...i.elsewhere], i.repo, i.number, briefAt);
    if (fails >= DEFAULTS.maxIssueFailures) {
        log({ event: 'issue-cap', repo: i.repo, number: i.number, failures: fails });
        if (!dry) {
            try {
                // Relabel first so a failing comment cannot repeat every cycle.
                relabel(i.repo, i.number, 'imp:needs-human', ['imp:ready']);
                if (!hasMark(comments.filter((c) => Date.parse(c.createdAt || '') >= briefAt), CAP_MARK))
                    comment(i.repo, i.number, `${CAP_MARK}
${fails} imp attempts on this issue failed or were killed without a PR, so the dispatcher stops here. Labelled \`imp:needs-human\`: re-brief it (a new brief comment resets the count) or fix it by hand.`);
            } catch (e) {
                log({ event: 'issue-note-error', repo: i.repo, number: i.number, error: e.message });
            }
        }
        continue;
    }
    // A brief can name issues it cannot start before (front matter `depends:`). Hold it until they are closed or merged.
    const blockers = unmetDepends(parseDepends(parseBrief(brief).meta.depends, i.repo), {
        rows: readLedger(),
        isOpen: (dep) => {
            try {
                return ghJson(['issue', 'view', String(dep.number), '-R', dep.owner ? `${dep.owner}/${dep.repo}` : repoSlug(dep.repo), '--json', 'state']).state === 'OPEN';
            } catch {
                return true;
            }
        },
    });
    if (blockers.length) { blockedDep(i, blockers); continue; } // logs on a state change only (dispatch-quiet.mjs)
    blockedDep(i, []); // no longer blocked: clear its note. Next: skip an issue another machine holds a live claim on
    if (foreignLiveClaim(comments, MACHINE, githubNow()) || liveCommitRecoveryClaim(comments)) {
        log({ event: 'skip-foreign-claim', repo: i.repo, number: i.number });
        continue;
    }
    i.briefPath = join(HOME, 'briefs', `${refDirName(i.repo)}-${i.number}.md`);
    i.sourceBriefHash = briefSourceHash(brief);
    // A second attempt gets the first one's recorded failing output (see retry-feedback above).
    let briefText = withKind(brief, i.labels);
    if (process.env.IMPS_RETRY_FEEDBACK !== '0' && fails === 1) {
        const prev = readLedger().filter((r) => r.repo === i.repo && Number(r.issue) === i.number && r.gate && r.gate.pass === false && feedbackEligible(r.gate)).at(-1);
        if (prev) briefText += feedbackSection(prev.gate, prev.id);
    }
    writeFileSync(i.briefPath, briefText);
    picked.push(i);
}
return { picked, budget };
}
