// dispatch.mjs's per-issue run: claim the issue, then imp run -> gate -> PR, retry, salvage or fail.
import { isFreeRun, noopRetryOk, feedbackEligible, INFRA_RETRY_CAP, infraRuns, INFRA_COOLDOWN_MS, infraKind, isTransientNetworkError, outputSection, claimBody, prGuard, issueFailures, normalizeModelStrategy, failureDiagnosticSummary, failurePointBlock, COMMIT_RECOVERY_FAILED, COMMIT_RECOVERY_FAILED_MARK, salvageEligible, repoSlug, CLAIM_HEARTBEAT_TTL_MS } from './lib.mjs';
import { MODEL_MISMATCH_MARK, expectedFamilies, modelSwitched } from './served-model.mjs';
import { switchScoredInfra } from './switch-recover.mjs';
import { providerLimited } from './infra.mjs';
import { retryModel, allowedRequestModels } from './model-pin.mjs';
import { isGithubRateLimit } from './gh-limit.mjs';
import { lookupIssueGuard, update as updateRun } from './runner.mjs';
import { DEFAULTS } from './defaults.mjs';
import { HOME_CONFIG, loadHomeConfig, briefAuthors, dry, MACHINE, lastIssueEvent, log, gh, ghJson, githubNow } from './dispatch-ctx.mjs';
import { relabel, comment, note, giveUpInfra } from './dispatch-github.mjs';
import { node, readLedger, ledgerRow } from './dispatch-proc.mjs';
import { CLAIM_BEAT_MS } from './dispatch-claims.mjs';
import { settleClaim, takenOver } from './claim-race.mjs';
import { briefFromComments } from './brief-comments.mjs';
import { briefSourceHash } from './queue.mjs';
import { briefBrokenNote } from './brief-broken-note.mjs';
import { machineConfig, machineModel } from './job-model.mjs';
import { TIMEOUT_LIMIT, timeoutRebriefOn, hitLimit, timeoutRuns, timeoutNote, timeoutHold } from './timeouts.mjs';
import { stopState } from './fleet-stop.mjs';

// ── an imp, end to end ────────────────────────────────────────────────────
export async function work(issue) {
    const { repo, number } = issue;
    // Looked up fresh before every claim: a stop opened mid-cycle takes no more issues (fleet-stop.mjs).
    const halt = dry ? { stopped: false } : stopState();
    if (halt.stopped) return log({ event: 'skip-stopped', repo, number, source: halt.source, why: halt.why });
    const slug = repoSlug(repo);
    // One PR per issue: look again right before claiming. The issue may have been
    // fixed, or a PR opened, since the cycle picked it.
    let guard;
    try {
        guard = prGuard({ branch: null, issue: number, slug, ...lookupIssueGuard(slug, number) });
    } catch (e) {
        return log({ event: 'guard-error', repo, number, error: e.message });
    }
    if (!guard.ok) {
        log({ event: 'skip-handled', repo, number, reason: guard.reason });
        if (/already fixed/.test(guard.reason)) {
            // Relabel first: once off imp:ready the issue is not picked again, so a
            // failing comment cannot repeat hourly.
            try {
                relabel(repo, number, 'imp:needs-human', ['imp:ready']);
                comment(repo, number, `Not running an imp: ${guard.reason}. Taking it off \`imp:ready\`; close the issue if it is done.`);
            } catch (e) {
                log({ event: 'issue-note-error', repo, number, error: e.message });
            }
        }
        return;
    }
    const stamp = () => new Date(githubNow()).toISOString();
    const startedAt = stamp();
    const claim = { machine: MACHINE, pid: process.pid, startedAt, heartbeatAt: startedAt, pr: null };
    // Sticky: once no beat got through for a whole lease (sleep, outage), another machine may have freed and re-run the issue.
    let beatAt = Date.now();
    let lapsed = false;
    const checkLapse = () => { lapsed ||= Date.now() - beatAt > CLAIM_HEARTBEAT_TTL_MS; return lapsed; };
    let cid = null;
    if (!dry) {
        try {
            cid = gh(['api', `repos/${slug}/issues/${number}/comments`, '-f', `body=${claimBody(claim)}`, '--jq', '.id']);
        } catch (e) {
            log({ event: 'claim-comment-error', repo, number });
        }
        const why = await settleClaim({ gh, slug, number, cid, machine: MACHINE, now: githubNow });
        if (why) return log({ event: 'claim-lost', repo, number, reason: why });
    }
    const beat = (pr) => {
        if (!cid) return;
        checkLapse();
        claim.heartbeatAt = stamp();
        if (pr) claim.pr = pr;
        try {
            gh(['api', '-X', 'PATCH', `repos/${slug}/issues/comments/${cid}`, '-f', `body=${claimBody(claim)}`]);
            beatAt = Date.now();
        } catch {}
    };
    const hb = setInterval(beat, CLAIM_BEAT_MS);
    hb.unref?.();
    const key = `${repo}#${number}`;
    const closeClaim = (outcome) => {
        if (!cid || claim.endedAt) return;
        const ended = String(outcome || lastIssueEvent.get(key) || 'ended').slice(0, 60);
        lastIssueEvent.delete(key);
        if (ended === 'commit-recovery-in-progress') return;
        claim.endedAt = stamp();
        claim.outcome = ended;
        try {
            gh(['api', '-X', 'PATCH', `repos/${slug}/issues/comments/${cid}`, '-f', `body=${claimBody(claim)}`]);
        } catch (e) {
            log({ event: 'claim-close-error', repo, number, error: String(e.message).slice(0, 200) });
        }
    };
    // Asked again under the claim: another machine may have hit the limit on this brief since the pick (#1108).
    let comments = [];
    if (!dry) {
        try {
            comments = ghJson(['issue', 'view', String(number), '-R', slug, '--json', 'comments']).comments || [];
            // The run would start the file saved at pick time: a brief changed since then is picked afresh next cycle.
            const current = briefFromComments(comments, { allowedAuthors: briefAuthors });
            if (current && issue.sourceBriefHash && briefSourceHash(current) !== issue.sourceBriefHash) {
                log({ event: 'brief-changed', repo, number });
                clearInterval(hb);
                return closeClaim('brief-changed');
            }
            const hold = timeoutHold({ comments, rows: readLedger(), repo, issue: number, allowedAuthors: briefAuthors });
            if (hold) {
                // The note first: without it the issue keeps imp:ready, so a later cycle posts it.
                if (!hold.note || note(repo, number, hold.note)) relabel(repo, number, 'imp:failed', ['imp:ready']);
                log({ event: 'timeout-rebrief', repo, number, runs: hold.runs });
                clearInterval(hb);
                return closeClaim('timeout-held');
            }
        } catch (e) {
            clearInterval(hb);
            log({ event: 'timeout-check-error', repo, number, error: String(e.message).slice(0, 200) });
            return closeClaim('timeout-check-error'); // stays imp:ready for the next cycle
        }
    }
    // Post the claim comment BEFORE relabeling to imp:working, so another dispatcher
    // sees the claim and does not reclaim it while this run is starting.
    try {
        relabel(repo, number, 'imp:working', ['imp:ready']);
    } catch (e) {
        clearInterval(hb);
        closeClaim('claim-relabel-failed');
        throw e;
    }
    // True when another machine holds the issue now: this run is dropped, with no PR, label or comment from here on.
    const dropped = async (id) => {
        const by = await takenOver({ gh, slug, number, cid, machine: MACHINE, since: claim.startedAt, lapsed: checkLapse() });
        if (!by) return false;
        if (id) updateRun(id, { infra: 'superseded' }); // not an attempt on the issue
        log({ event: 'claim-superseded', repo, number, id, by });
        return true;
    };
    try {
        return await workClaimed(issue, { repo, number, slug, beat, dropped, comments });
    } catch (e) {
        const error = String(e?.message || e).replace(/\s+/g, ' ').slice(0, 200);
        log({ event: 'run-crash', repo, number, error });
        if (!dry && !(await dropped())) {
            try { relabel(repo, number, 'imp:ready', ['imp:working']); } catch (e2) { log({ event: 'run-crash-relabel-error', repo, number, error: String(e2.message).slice(0, 200) }); }
            note(repo, number, `<!-- imp-run-crashed -->\nThe dispatcher hit an error while running this issue (\`${error}\`). It is back on \`imp:ready\`; a failed gate this run already recorded may count as an attempt.`);
        }
    } finally {
        clearInterval(hb);
        closeClaim();
    }
}
async function workClaimed(issue, { repo, number, slug, beat, dropped, comments }) {
    {
        const cfg = machineConfig(loadHomeConfig());
        const modelStrategy = normalizeModelStrategy(cfg);
        const run = await node(['run', '--brief', issue.briefPath, '--model', machineModel(cfg), '--modelStrategy', modelStrategy]);
        let id = (run.out.match(/^(imp_\S+)/m) || [])[1];
        if (await dropped(id)) return;
        if (!id && /claude binary not found/.test(run.out)) {
            relabel(repo, number, 'imp:ready', ['imp:working']);
            return log({ event: 'infra-fail', repo, number, reason: 'claude binary not found (set IMPS_CLAUDE_BIN or install Claude Code)' });
        }
        if (!id && run.out.includes(MODEL_MISMATCH_MARK)) {
            // The router served a different model family than expected (#258). The run stopped before
            // quota, worktree or ledger row, so no attempt was consumed: put the issue back.
            relabel(repo, number, 'imp:ready', ['imp:working']);
            return log({ event: 'infra-fail', repo, number, reason: 'model-mismatch', out: run.out.slice(-300) });
        }
        if (!id && run.out.includes('every model in the pool is out of quota')) {
            relabel(repo, number, 'imp:ready', ['imp:working']);
            return log({ event: 'infra-fail', repo, number, reason: 'local model quota used up until the next window' });
        }
        if (!id && (isTransientNetworkError(run.out) || isGithubRateLimit(run.out))) {
            // GitHub or the network was unreachable before the imp started: nothing was tried on the issue.
            // Record first: if the network is still down the relabel below throws, and the issue (left on
            // imp:working) is released by the stale-claim sweep, with this event explaining why.
            log({ event: 'infra-fail', repo, number, reason: 'network', out: run.out.slice(-300) });
            relabel(repo, number, 'imp:ready', ['imp:working']);
            return;
        }
        if (!id) {
            relabel(repo, number, 'imp:failed', ['imp:working']);
            note(repo, number, `Imp run didn't start:\n\n\`\`\`\n${run.out.slice(-1500)}\n\`\`\``);
            return log({ event: 'run-error', repo, number, out: run.out.slice(-500) });
        }
        // Which brief this run was given, so a later re-brief retires its failure from the repo cooldown.
        try {
            updateRun(id, { sourceBriefHash: issue.sourceBriefHash });
        } catch (e) {
            log({ event: 'ledger-note-error', repo, number, id, error: String(e.message).slice(0, 200) });
        }
        const runResultLine = (run.out.match(/^imp-result: (\{.*\})$/m) || [])[1];
        let runResult = null;
        try { runResult = runResultLine ? JSON.parse(runResultLine) : null; } catch { /* fall back to ledger */ }
        if ((runResult?.end || ledgerRow(id)?.metrics?.end) === 'spawn-failed') {
            // No claude binary here: nothing was tried on the issue, so put it back
            // and say nothing on it. `doctor.ps1` reports the missing binary.
            relabel(repo, number, 'imp:ready', ['imp:working']);
            return log({ event: 'infra-fail', repo, number, id, reason: 'claude binary not found (set IMPS_CLAUDE_BIN or install Claude Code)' });
        }
        if ((runResult?.end || ledgerRow(id)?.metrics?.end) === 'model-switched') {
            const switched = runResult?.modelSwitch?.length ? runResult.modelSwitch : (ledgerRow(id)?.metrics?.modelSwitch || ledgerRow(id)?.metrics?.served || []);
            updateRun(id, { infra: 'model-switch' });
            const recent = infraRuns(readLedger(), repo, number, Date.now() - INFRA_COOLDOWN_MS);
            if (recent >= INFRA_RETRY_CAP) {
                giveUpInfra(repo, number, '', recent, '', { routerSwitch: switched });
                return log({ event: 'infra-giveup', repo, number, id, runs: recent, reason: `model switch: ${switched.join(' -> ')}` });
            }
            relabel(repo, number, 'imp:ready', ['imp:working']);
            note(repo, number, `Router switched models mid-run (${switched.join(' → ')}); the run was aborted and does not count against this brief.`);
            return log({ event: 'infra-fail', repo, number, id, reason: `model switch: ${switched.join(' -> ')}` });
        }
        const infraWhy = infraKind(ledgerRow(id)?.metrics);
        if (infraWhy) {
            // The router or its upstream failed before the imp did anything (API error, a watchdog stall, a silent
            // 15-minute timeout with no served model): put the issue back and don't count an attempt.
            const im = ledgerRow(id)?.metrics || {};
            const why = String(im.finalText || im.end || '').slice(0, 120);
            updateRun(id, { infra: infraWhy });
            const recent = infraRuns(readLedger(), repo, number, Date.now() - INFRA_COOLDOWN_MS);
            if (recent >= INFRA_RETRY_CAP) {
                giveUpInfra(repo, number, String(im.finalText || im.stderrTail || ''), recent, infraWhy === 'main-red'
                    ? `Stopped retrying: the repo's own tests failed before the imp started in ${recent} runs over 6 hours (\`${why}\`). Fix the default branch first, then re-queue this with imp:ready.`
                    : `Stopped retrying: ${recent} runs in 6 hours ended on a router failure (${infraWhy}) before the imp did anything (\`${why}\`). Re-queue it with imp:ready once the router is healthy.`);
                return log({ event: 'infra-giveup', repo, number, id, runs: recent, reason: `${infraWhy}: ${why}` });
            }
            log({ event: 'infra-fail', repo, number, id, reason: `${infraWhy}: ${why}` });
            relabel(repo, number, 'imp:ready', ['imp:working']);
            return;
        }
        if (ledgerRow(id)?.metrics?.end === 'brief-broken') {
            // The brief's own test command could not run on the unchanged base (see imp.mjs base preflight):
            // no model ran, and rerunning the same brief cannot help, so it goes straight back to its author.
            // finalText is a fixed category (brokenCommandSignature never returns raw output, which can carry
            // arguments); the output itself stays in the local ledger as baseTest.tail.
            const why = String(ledgerRow(id)?.metrics?.finalText || 'test command broken').slice(0, 300);
            relabel(repo, number, 'imp:failed', ['imp:working']);
            note(repo, number, briefBrokenNote(id, why, ledgerRow(id)));
            return log({ event: 'brief-broken', repo, number, id, reason: why });
        }
        const sm = ledgerRow(id)?.metrics;
        if (sm && (sm.end === 'script-failed' || (sm.end === 'script' && sm.isError))) {
            // A `mode: script` run that failed or committed nothing: the gate would only say "no commits", so
            // the author gets the runner's reason instead. It is a fixed phrase (exit code, timeout, "changed no
            // allowed file", "git commit failed"); raw output stays in the local ledger. A rerun of the same
            // script brief cannot change the result, so it goes back to its author like a broken brief.
            const why = String(sm.finalText || 'script run failed').slice(0, 300);
            relabel(repo, number, 'imp:failed', ['imp:working']);
            note(repo, number, `<!-- imp-script-failed -->\nThe \`mode: script\` run made no commit (run \`${id}\`).\n\n- ${why}\n\nThe command's output is kept in the runner's local ledger, not posted here. Check the brief's \`test:\` command and \`allow:\` list on main, then re-add \`imp:ready\`.`);
            return log({ event: 'script-failed', repo, number, id, reason: why });
        }
        const gateRun = await node(['gate', id]);
        let row = ledgerRow(id);
        if (await dropped(id)) return;
        if (row?.outcome === COMMIT_RECOVERY_FAILED || gateRun.code === 75) {
            const reason = row?.commitRecovery?.reason || 'new commit and clean status were not verified';
            if (!dry) {
                let labelRemoved = false;
                for (let attempt = 1; attempt <= 3; attempt++) {
                    try {
                        gh(['issue', 'edit', String(number), '-R', slug, '--remove-label', 'imp:working']);
                        labelRemoved = true;
                        break;
                    } catch (e) {
                        log({ event: 'commit-recovery-label-error', repo, number, id, attempt, error: String(e.message).slice(0, 200) });
                        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
                    }
                }
                const labelState = labelRemoved
                    ? 'The imp:working label was removed; the issue is left unlabelled.'
                    : 'Removal of imp:working was not confirmed after three attempts; the label may remain, but the failure marker prevents automatic requeue until a newer claim is posted.';
                try {
                    note(repo, number, COMMIT_RECOVERY_FAILED_MARK + String.fromCharCode(10) + 'Commit recovery for run `' + id + '` failed: ' + reason + '. No normal gate ran. This is the distinct `commit-recovery-failed` outcome and does not consume the issue attempt or repo cooldown. ' + labelState + ' Inspect the worktree and requeue only after a corrected brief/manual recovery.' + (hitLimit(row?.metrics) ? failurePointBlock(row) : ''));
                } catch (e) {
                    log({ event: 'commit-recovery-note-error', repo, number, id, error: String(e.message).slice(0, 200) });
                }
            }
            return log({ event: 'commit-recovery-failed', repo, number, id, reason });
        }
        if (row?.commitRecovery?.publishFailed) {
            relabel(repo, number, 'imp:ready', ['imp:working']);
            return log({ event: 'commit-recovery-publish-failed', repo, number, id });
        }
        if (row?.commitRecovery?.inProgress || gateRun.code === 76) {
            return log({ event: 'commit-recovery-in-progress', repo, number, id });
        }
        // One retry, inside the same claim, for a run that drowned in tool errors (#388). The first row
        // keeps its diagnostics and is marked `retriedBy`, so the pair counts as one attempt.
        // A run that used its whole limit is not repeated inside the same claim: it counts towards the re-brief below.
        const next = timeoutRebriefOn() && hitLimit(row?.metrics) ? null : retryModel({
            row, rows: readLedger(),
            allowed: cfg.pinModels === false ? [] : allowedRequestModels({ pinned: cfg.pinnedModels ?? DEFAULTS.pinnedModels, expected: expectedFamilies(cfg, process.env) }),
        });
        if (next) {
            log({ event: 'tool-error-retry', repo, number, id, toolErrors: row.metrics.toolErrors, model: next });
            const again = await node(['run', '--brief', issue.briefPath, '--model', next, '--modelStrategy', modelStrategy]);
            const retryId = (again.out.match(/^(imp_\S+)/m) || [])[1];
            if (retryId) {
                updateRun(retryId, { retryOf: id, sourceBriefHash: issue.sourceBriefHash });
                await node(['gate', retryId]);
            }
            const retried = retryId ? ledgerRow(retryId) : null;
            // A retry that never reached a gate verdict changes nothing: the first failure stands.
            if (retried?.gate) {
                updateRun(id, { retriedBy: retryId });
                id = retryId;
                row = retried;
            } else {
                log({ event: 'tool-error-retry-void', repo, number, id, retryId: retryId || null });
            }
            // The retry can take as long as the first run: look again before anything is published.
            if (await dropped(retryId || id)) {
                updateRun(id, { infra: 'superseded' });
                return;
            }
        }
        const switched = !row.gate?.pass && modelSwitched(row.metrics?.served);
        if (switched && switchScoredInfra(row)) {
            // The router changed model part-way through (paid route -> :free twin, or a <synthetic> API-error
            // turn). Such runs almost never pass, and the failure is the provider's, not the brief's: retry it
            // like an api error instead of marking the issue imp:failed.
            updateRun(id, { infra: 'model-switch' });
            const recent = infraRuns(readLedger(), repo, number, Date.now() - INFRA_COOLDOWN_MS);
            if (recent >= INFRA_RETRY_CAP) {
                giveUpInfra(repo, number, String(row.metrics?.finalText || ''), recent,
                    `Stopped retrying: ${recent} runs in 6 hours were cut short by the router (the last one switched model mid-run: ${switched.join(' → ')}).`, { routerSwitch: switched });
                return log({ event: 'infra-giveup', repo, number, id, runs: recent, reason: `model switch: ${switched.join(' -> ')}` });
            }
            log({ event: 'infra-fail', repo, number, id, reason: `model switch: ${switched.join(' -> ')}` });
            relabel(repo, number, 'imp:ready', ['imp:working']);
            return;
        }
        // The provider cut the run off part-way (429, quota): a failed gate then is not the brief's. Work that only
        // fails its tests is still kept by the salvage below.
        if (!row.gate?.pass && providerLimited(row.metrics) && !salvageEligible(row.gate || {})) {
            updateRun(id, { infra: 'api-error' });
            const why = String(row.metrics.finalText).slice(0, 120);
            const recent = infraRuns(readLedger(), repo, number, Date.now() - INFRA_COOLDOWN_MS);
            if (recent >= INFRA_RETRY_CAP) {
                giveUpInfra(repo, number, String(row.metrics.finalText), recent, '');
                return log({ event: 'infra-giveup', repo, number, id, runs: recent, reason: why });
            }
            relabel(repo, number, 'imp:ready', ['imp:working']);
            return log({ event: 'infra-fail', repo, number, id, reason: why });
        }
        // A gate that crashed leaves no verdict: keep its exit code and output in the local ledger, or nothing says why.
        if (!row.gate) updateRun(id, { gateError: { code: gateRun.code, tail: String(gateRun.out).slice(-600) } });
        const m = row.metrics || {};
        const stats = `${m.turns ?? '?'} turns, ${m.toolErrors ?? '?'} tool errors, served ${(m.served || []).join(', ') || '?'}`;
        if (row.gate?.pass) {
            const prUrl = (out) => (out.match(/https:\/\/github\.com\/\S+\/pull\/\d+/) || [])[0];
            let pr = await node(['pr', id]);
            let url = prUrl(pr.out);
            // The work already passed the gate: a GitHub blip while opening the PR (stash#344, "see githubstatus.com")
            // is retried instead of failing the issue. The PR may exist even though its URL never came back (response
            // lost after creation), and a retry then fails the "already has an open imp PR" guard, which is not a
            // transient error. So remember that a transient failure happened and look the branch up before retrying
            // and again at the end; an adopted PR skips imp.mjs's review/merge step (a fix-sweep and the owner cover it).
            let adopted = false;
            let transientSeen = !url && (isTransientNetworkError(pr.out) || isGithubRateLimit(pr.out));
            let lookupFailed = false;
            const adoptByBranch = () => {
                try {
                    const branch = ledgerRow(id)?.branch;
                    const found = branch ? ghJson(['pr', 'list', '-R', slug, '--head', branch, '--state', 'open', '--json', 'url']) : [];
                    lookupFailed = false;
                    if (found?.[0]?.url) {
                        updateRun(id, { pr: found[0].url });
                        adopted = true;
                        return found[0].url;
                    }
                } catch (e) {
                    lookupFailed = true;
                    log({ event: 'pr-lookup-error', repo, number, id, error: String(e.message).slice(0, 200) });
                }
                return undefined;
            };
            for (const waitMs of [20_000, 60_000]) {
                if (url || !transientSeen) break;
                url = adoptByBranch();
                if (url) break;
                log({ event: 'pr-retry', repo, number, id, waitMs });
                await new Promise((r) => setTimeout(r, waitMs));
                pr = await node(['pr', id]);
                url = prUrl(pr.out);
                if (!url && (isTransientNetworkError(pr.out) || isGithubRateLimit(pr.out))) transientSeen = true;
            }
            if (!url && transientSeen) url = adoptByBranch();
            if (url) {
                beat(url);
                relabel(repo, number, 'imp:pr', ['imp:working', 'imp:ready']);
                note(repo, number, `An imp opened a PR: ${url} (run \`${id}\`: ${stats}). Auto-merge runs only after review approve, every check green, and earned trust.`);
                // The review + merge decision live inside `imp.mjs pr`.
                return log({ event: 'pr', repo, number, id, url, review: adopted ? 'skipped (adopted after a lost response)' : (pr.out.match(/posted (\w+)/) || [])[1] || 'failed' });
            }
            // The last answer decides: an early blip before a permanent refusal is a real PR error. A branch lookup that
            // failed leaves it unknown whether the PR exists, which is GitHub's failure too.
            if (transientSeen && (lookupFailed || isTransientNetworkError(pr.out) || isGithubRateLimit(pr.out))) {
                // GitHub, not the work: back to the queue, and the run is no attempt on the issue.
                updateRun(id, { infra: 'github' });
                log({ event: 'infra-fail', repo, number, id, reason: 'GitHub unavailable while opening the PR', out: pr.out.slice(-300) });
                return relabel(repo, number, 'imp:ready', ['imp:working']);
            }
            relabel(repo, number, 'imp:failed', ['imp:working']);
            note(repo, number, `The imp passed the gate but the PR couldn't be opened (run \`${id}\`).`);
            return log({ event: 'pr-error', repo, number, id, out: pr.out.slice(-500) });
        }
        // A run that ended without committing anything (a no-op run on any model, or a free-model stall; see isFreeRun) is the router's fault:
        // put the issue straight back on imp:ready, at most NOOP_FREE times (see noopRetryOk), without spending an attempt.
        if (isFreeRun(row) && noopRetryOk([...readLedger(), ...(issue.elsewhere || [])], repo, number, issue.briefAt || 0)) {
            relabel(repo, number, 'imp:ready', ['imp:working']);
            note(repo, number, `The model ended the run without committing anything (run ${id}: ${stats}). That is not counted against this issue; retrying automatically.` + failurePointBlock(row));
            return log({ event: 'retry-noop', repo, number, id });
        }
        if (row.gate?.scopeMissing) {
            relabel(repo, number, 'imp:ready', ['imp:working']);
            note(repo, number, `Run ${id} was not gated: ${row.gate.reasons.join('; ')}. That is not counted against this issue; retrying automatically.`);
            return log({ event: 'retry-scope-missing', repo, number, id });
        }
        const diagSummary = failureDiagnosticSummary(row.gate);
        // The second time this brief hits the limit it goes back for a new one instead of running again (#1108).
        let limitRuns = [];
        if (timeoutRebriefOn() && hitLimit(row.metrics)) {
            let now = comments;
            try { now = ghJson(['issue', 'view', String(number), '-R', slug, '--json', 'comments']).comments || comments; } catch { /* the claim-time read stands */ }
            limitRuns = timeoutRuns({ comments: now, rows: readLedger(), repo, issue: number, allowedAuthors: briefAuthors, briefHash: issue.sourceBriefHash });
        }
        const outOfTime = limitRuns.length >= TIMEOUT_LIMIT;
        // One automatic second attempt, with the failing output in the brief, when a second try can plausibly fix it.
        // The same safe summary is included on retry and terminal failure comments.
        // Kill switch: IMPS_RETRY_FEEDBACK=0.
        if (!outOfTime && process.env.IMPS_RETRY_FEEDBACK !== '0' && feedbackEligible(row.gate) && issueFailures([...readLedger(), ...(issue.elsewhere || [])], repo, number) <= 1) {
            relabel(repo, number, 'imp:ready', ['imp:working']);
            note(repo, number, "The imp didn't pass the gate (run " + id + ": " + stats + "): " + row.gate.reasons.join('; ') + "." + diagSummary + failurePointBlock(row) + "\n\nRetrying once with the failing output.");
            return log({ event: 'retry-feedback', repo, number, id, reasons: row.gate.reasons });
        }
        // Salvage (IMPS_SALVAGE=0 / config salvage:false turns it off): committed, in-scope work that only fails its
        // tests or lint becomes a draft PR the fix sweep finishes, instead of being thrown away (lib salvageEligible).
        if (process.env.IMPS_SALVAGE !== '0' && HOME_CONFIG.salvage !== false && salvageEligible(row.gate)) {
            const sv = await node(['salvage', id]);
            const url = (sv.out.match(/https:\/\/github\.com\/\S+\/pull\/\d+/) || [])[0];
            if (url) {
                beat(url);
                relabel(repo, number, 'imp:pr', ['imp:working', 'imp:ready']);
                note(repo, number, "The imp didn't pass the gate (run " + id + ": " + stats + "): " + row.gate.reasons.join('; ') + "." + diagSummary + failurePointBlock(row) + "\n\nKept the committed work as draft PR " + url + ": the fix sweep finishes it from the gate output and CI, then marks it ready for review.");
                return log({ event: 'salvaged', repo, number, id, url, reasons: row.gate.reasons });
            }
            log({ event: 'salvage-error', repo, number, id, out: String(sv.out || '').slice(-300) });
        }
        if (outOfTime) {
            // The note first. If it cannot be posted the issue goes back to imp:ready: this machine's next pick holds
            // the brief from its ledger and posts it, so it is never left failed with only one run on record.
            const noted = note(repo, number, timeoutNote({ runs: limitRuns, rows: readLedger(), gate: row.gate }) + "\n\nThe imp didn't pass the gate (run " + id + ": " + stats + "): " + (row.gate?.reasons || ['no gate result']).join('; ') + "." + failurePointBlock(row));
            relabel(repo, number, noted ? 'imp:failed' : 'imp:ready', ['imp:working']);
            // The event stays `gate-fail`: it becomes the claim's outcome, which every kit version counts.
            return log({ event: 'gate-fail', repo, number, id, reasons: row.gate?.reasons, timeoutRebrief: limitRuns });
        }
        relabel(repo, number, 'imp:failed', ['imp:working']);
        note(repo, number, "The imp didn't pass the gate (run " + id + ": " + stats + ").\n\n" + (row.gate?.reasons || ['no gate result']).map((x) => "- " + x).join('\n') + diagSummary + (process.env.IMPS_COMMENT_OUTPUT === '1' ? outputSection('Test', 1, row.gate?.testTail) + outputSection('Lint', 1, row.gate?.lintTail) : '') + failurePointBlock(row) + "\n\nNeeds a new brief or a human.");
        log({ event: 'gate-fail', repo, number, id, reasons: row.gate?.reasons });
    }
}
