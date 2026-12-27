// imp.mjs support: what a run needs before it starts (home config, checkout and brief checks), what the runner
// records about it (run end, commit-recovery note, PR outcome) and the wait for a PR's checks.
// Moved out of imp.mjs unchanged.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { validateBriefMaxLines, commitRecoveryBody, repoSlug, outcomeFromPr } from './lib.mjs';
import { expectedFamilies, auditServed, auditLine } from './served-model.mjs';
import { DEFAULTS } from './defaults.mjs';
import { evaluateChecks, checksFingerprint } from './checks.mjs';
import { HOME, rows, update, sh, machineName } from './runner.mjs';
import { writeTelemetry, runOutcome } from './telemetry.mjs';
import { maxOnlyRefusal } from './job-model.mjs';

export function loadHomeConfig() {
    try {
        const p = join(HOME, 'config.json');
        return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {};
    } catch { return {}; }
}

/** Kit self-work and product work both use IMPS_CODE/<repo>, never the detached runner. */
export function assertCodeRepoBase(repoDir) {
    const runner = process.env.IMPS_KIT_PATH || process.env.IMPS_RUNNER || '';
    if (!runner) return;
    const a = resolve(repoDir).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
    const b = resolve(runner).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
    if (a === b || a.startsWith(`${b}/`)) {
        throw new Error(
            `refusing to use the imps-runner checkout as a worktree base (${repoDir}). ` +
            `Clone ${DEFAULTS.kitRepo} under IMPS_CODE/${DEFAULTS.kitFolder} and work in a separate worktree.`,
        );
    }
}

/**
 * Validate brief front‑matter.
 * Ensures required `repo` and `issue` fields exist and that optional `maxLines` is finite.
 * Throws on validation errors.
 */
export function validateBrief(meta) {
    if (!meta.repo) throw new Error('Brief must specify repo');
    if (!meta.issue) throw new Error('Brief must specify issue');
    validateBriefMaxLines(meta.maxLines);
    const refused = maxOnlyRefusal(meta.repo);
    if (refused) throw new Error(refused);
    // add more checks as needed
}

export function finishRun(id, meta, metrics) {
    // Record which models actually served the run and whether they match the expected tier (#256).
    const servedCheck = auditServed({ served: metrics.served, expected: expectedFamilies(loadHomeConfig(), process.env) });
    if (!servedCheck.ok) console.error(auditLine(servedCheck));
    update(id, { endedAt: new Date().toISOString(), metrics, servedCheck });
    writeTelemetry({ home: HOME, runId: id, repo: meta.repo, event: 'run-end', outcome: runOutcome(metrics), failureSignatures: metrics.errorKinds });
    console.log(`${id} ended: ${metrics.end} · ${metrics.turns} turns · ${metrics.toolErrors} tool errors · served ${(metrics.served || []).join(', ') || 'none'}`);
    console.log(`imp-result: ${JSON.stringify({ end: metrics.end, modelSwitch: metrics.modelSwitch || [], continuedAfterSwitch: Boolean(metrics.continuedAfterSwitch) })}`);
    console.log(metrics.finalText || '');
    console.log(`next: node imp.mjs gate ${id}`);
}

export function noteCommitRecovery(r, fields) {
    if (!r?.issue || !r?.repo) return false;
    const posted = sh('gh', ['issue', 'comment', String(r.issue), '-R', repoSlug(r.repo), '-b', commitRecoveryBody({ machine: machineName(), pid: process.pid, run: r.id, ...fields })]);
    if (posted.code !== 0) console.error('commit-recovery note failed:', String(posted.err || posted.out || '').slice(0, 200));
    return posted.code === 0;
}

// Poll `gh pr checks --json` until every check (required *and* optional) is
// finished and green for `DEFAULTS.checkStablePolls` consecutive identical
// polls. Never returns green on pending, red, or an empty list. Returns
// { green, reason }. Does not use --required: that was the stash#305 failure mode.
export function waitForChecks(url, tries = DEFAULTS.checkTries) {
    let lastFp = null;
    let stable = 0;
    for (let i = 0; i < tries; i++) {
        const r = sh('gh', ['pr', 'checks', url, '--json', 'name,state']);
        if (r.code && !r.out) return { green: false, reason: `unreadable (${r.err})` };
        let checks = [];
        try { checks = JSON.parse(r.out || '[]'); } catch { return { green: false, reason: 'unreadable' }; }
        const ev = evaluateChecks(checks);
        if (!ev.green) {
            stable = 0;
            lastFp = null;
            if (i === tries - 1) return { green: false, reason: ev.reason };
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, DEFAULTS.checkPollMs);
            continue;
        }
        const fp = checksFingerprint(checks);
        if (fp === lastFp) stable++;
        else {
            lastFp = fp;
            stable = 1;
        }
        if (stable >= DEFAULTS.checkStablePolls) return { green: true };
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, DEFAULTS.checkPollMs);
    }
    return { green: false, reason: 'timed out' };
}

export function outcome(id) {
    const r = rows().find((x) => x.id === id);
    if (!r.pr) return console.log('no PR');
    const s = sh('gh', ['pr', 'view', r.pr, '--json', 'state,mergedAt,reviews,comments', '--jq', '{state, mergedAt, reviews: (.reviews|length), comments: (.comments|length)}']);
    const v = JSON.parse(s.out);
    update(id, { outcome: r.outcome === 'closed-duplicate' ? r.outcome : outcomeFromPr(v), prActivity: { reviews: v.reviews, comments: v.comments } });
    console.log(`${id}: ${v.state} · ${v.reviews} reviews · ${v.comments} comments`);
}
