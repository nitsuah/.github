// `imp.mjs gate <run-id>`: runGate, moved out of imp.mjs unchanged.
import { gateV2Reasons } from './guards/gate-v2.mjs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { o } from './imp-args.mjs';
import { gateTail } from './failure-excerpt.mjs'; import { movedCheck } from './moved-check.mjs';
import { isNpmEnotempty, effectiveMaxLines, effectiveMaxTestLines, checkRewrites, dirtyBreakdown, gate, humanOnlyPaths, COMMIT_RECOVERY_FAILED, COMMIT_RECOVERY_IN_PROGRESS, shouldPromptCommitRecovery, verifyCommitRecovery, tailOutput, deriveFormat, extractFailureDiagnostic, maxRisk } from './lib.mjs';
import { expectedFamilies, auditServed, auditLine } from './served-model.mjs';
import { quotaPool } from './model-pin.mjs';
import { ensureFinalNewlines } from './eol.mjs';
import { HOME, rows, update, git, runClaude, loadBrief, reserveQuota, MODEL_POOL, gateShell, waitForFreeVolumes, claimCommitRecovery, autoCommitScoped } from './runner.mjs';
import { writeTelemetry, gateFailureSignatures } from './telemetry.mjs';
import { loadHomeConfig, noteCommitRecovery } from './imp-support.mjs';
import { removeStrayUntracked, porcelainStatus, revertOutOfScope, gateScope } from './imp-worktree.mjs';

export const COMMIT_RECOVERY_TOOLS = ['Read', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(git log:*)'];

export const ENOTEMPTY_WAIT_MS = Number(process.env.IMPS_ENOTEMPTY_WAIT_MS) >= 0 ? Number(process.env.IMPS_ENOTEMPTY_WAIT_MS) : 45_000;

export async function runGate(id) {
    const r = rows().find((x) => x.id === id);
    const { meta } = loadBrief(r.brief, r.worktree);
    const scope = gateScope(id, r, meta);
    if (!scope) return;
    // Output is echoed as before, and the tail of 'test' and 'lint' runs is kept for the ledger and the issue comment.
    const tails = {};
    const ends = {};
    const shell = (c, key) => {
        const spawnStep = () => spawnSync(c, { cwd: r.worktree, shell: gateShell(), stdio: ['inherit', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
        if (key) waitForFreeVolumes(c);
        let p = spawnStep();
        // npm's ENOTEMPTY (exit 217) is a race on the shared node_modules volume, not the imp's code:
        // wait for the other npm to finish and run the step once more. Kill switch: IMPS_ENOTEMPTY_RETRY=0.
        if (key && process.env.IMPS_ENOTEMPTY_RETRY !== '0' && isNpmEnotempty(p.status, `${p.stdout || ''}\n${p.stderr || ''}`)) {
            console.log(`${key}: npm ENOTEMPTY (exit ${p.status}) on the shared node_modules volume; retrying once in ${ENOTEMPTY_WAIT_MS / 1000}s`);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ENOTEMPTY_WAIT_MS);
            p = spawnStep();
        }
        process.stdout.write(p.stdout || '');
        process.stderr.write(p.stderr || '');
        if (key) {
            tails[key] = gateTail(p);
            // A null status is either a signal (timeout, OOM kill) or a spawn error; say which.
            if (p.status !== 0 || p.signal || p.error) {
                ends[key] = {
                    ...(p.status !== null && p.status !== undefined ? { exitCode: p.status } : {}),
                    ...(p.signal ? { signal: p.signal } : {}),
                    ...(p.error ? { error: String(p.error.code || p.error.message).slice(0, 80) } : {}),
                    diagnostic: extractFailureDiagnostic([p.stdout, p.stderr].filter(Boolean).join('\n'), id, r.worktree),
                };
            }
        }
        return p.status;
    };
    // Formatting is mechanical, so the runner does it, not the model: run the
    // repo's formatter and commit any change as a separate runner commit.
    let formatted = false;
    // On a re-run the runner's format commit is already there; size is
    // measured up to the imp's last commit either way.
    const runnerCommit = git(r.worktree, 'log', '-1', '--format=%s').out.includes('(imp runner)');
    let impHead = git(r.worktree, 'rev-parse', runnerCommit ? 'HEAD~1' : 'HEAD').out;
    // Never format over uncommitted imp work: it would be swept into the runner commit.
    const dirtyBefore = git(r.worktree, 'status', '--porcelain').out;
    const formatCmd = meta.format || deriveFormat(meta.lint);
    if (!runnerCommit && !dirtyBefore && git(r.worktree, 'rev-list', '--count', `${r.baseSha}..HEAD`).out !== '0') {
        if (formatCmd) {
            console.log(`format: ${formatCmd}`);
            shell(formatCmd);
        }
        // Missing final newlines fail pre-commit's end-of-file-fixer in CI (motor-pool#205, #213).
        const touched = git(r.worktree, 'diff', '--name-only', '--diff-filter=AM', `${r.baseSha}..HEAD`).out.split(/\r?\n/).filter(Boolean);
        const eol = ensureFinalNewlines(r.worktree, touched);
        if (eol.length) console.log(`added a final newline to ${eol.length} file(s): ${eol.slice(0, 5).join(', ')}`);
        if (git(r.worktree, 'status', '--porcelain').out) {
            git(r.worktree, 'add', '-A');
            git(r.worktree, 'commit', '-q', '-m', 'style: apply the repo formatter (imp runner)\n\nCo-Authored-By: 9router imp <noreply@anthropic.com>');
            formatted = true;
        }
    }
    // --no-renames: a rename's numstat path ("a => b") would dodge the scope and deny checks.
    // A dirty worktree gets one commit-only recovery prompt; the runner never
    // stages or commits those edits itself. The normal gate runs only after a
    // new non-empty commit and clean status are verified.
    let commitRecovered = false;
    let commitRecovery = r.commitRecovery || null;
    // Stray untracked files outside `allow:` are deleted first (never tracked
    // files): they are never the fix, and leaving them turns a finished run
    // into a commit-recovery failure (vhs#169).
    const strays = removeStrayUntracked(r.worktree, scope);
    if (strays.length) {
        console.log(`removed ${strays.length} stray untracked file(s) outside allow: ${strays.slice(0, 5).join(', ')}`);
        update(id, (current) => ({ strayRemoved: [...(current.strayRemoved || []), ...strays].slice(0, 20) }));
    }
    // Uncommitted edits to tracked files outside `allow:` could only ever fail
    // the gate; restore them so the gate judges what the imp committed (fire#483).
    const reverted = revertOutOfScope(r.worktree, scope);
    // Unstage+checkout cannot remove an added path that did not exist in HEAD;
    // after reset it is untracked, so run the scoped cleanup again before recovery.
    const postRestoreStrays = removeStrayUntracked(r.worktree, scope);
    if (postRestoreStrays.length) {
        console.log(`removed ${postRestoreStrays.length} staged-addition stray file(s): ${postRestoreStrays.slice(0, 5).join(', ')}`);
        update(id, (current) => ({ strayRemoved: [...(current.strayRemoved || []), ...postRestoreStrays].slice(0, 20) }));
    }
    if (reverted.length) {
        console.log(`restored ${reverted.length} out-of-scope file(s) to HEAD: ${reverted.slice(0, 5).join(', ')}`);
        update(id, { outOfScopeReverted: reverted.slice(0, 20) });
    }
    let leftover = git(r.worktree, 'status', '--porcelain').out;
    // #256: commit the in-scope work ourselves before any model is asked to (Nemotron runs end with edits
    // in the tree). Kill switch: IMPS_RUNNER_COMMIT=0. A failure falls through to the model recovery below.
    if (leftover && process.env.IMPS_RUNNER_COMMIT !== '0' && !commitRecovery?.inProgress) {
        const allowList = String(meta.allow || '').split(',').map((s) => s.trim()).filter(Boolean);
        const beforeHead = git(r.worktree, 'rev-parse', 'HEAD').out;
        const auto = autoCommitScoped(r.worktree, allowList, r.issue);
        if (auto.pass) {
            const afterHead = git(r.worktree, 'rev-parse', 'HEAD').out;
            console.log(`runner committed ${auto.paths.length} in-scope file(s): ${auto.paths.slice(0, 5).join(', ')}`);
            commitRecovery = { attempted: true, pass: true, inProgress: false, method: 'runner', beforeHead, afterHead, clean: true, changed: true, commitCount: 1, trailerValid: true, reason: null, paths: auto.paths.slice(0, 20), at: new Date().toISOString() };
            update(id, { commitRecovery });
            commitRecovered = true;
            impHead = afterHead;
            leftover = '';
            writeTelemetry({ home: HOME, runId: id, repo: r.repo, event: 'commit-recovery', outcome: 'runner-commit-pass', failureSignatures: [] });
        } else {
            console.log(`runner commit not possible: ${auto.reason}`);
        }
    }
    if (commitRecovery?.attempted && !commitRecovery.pass && !commitRecovery.inProgress && leftover) {
        console.log('commit recovery previously failed; refusing to gate a dirty tree');
        update(id, { outcome: COMMIT_RECOVERY_FAILED, gate: null });
        return COMMIT_RECOVERY_FAILED;
    }
    if (shouldPromptCommitRecovery({ dirty: leftover, attempted: Boolean(commitRecovery?.attempted) })) {
        const claim = claimCommitRecovery(id);
        if (!claim.claimed) {
            if (claim.row.commitRecovery?.inProgress) {
                console.log('commit recovery already in progress');
                return COMMIT_RECOVERY_IN_PROGRESS;
            }
            if (claim.row.commitRecovery?.attempted && !claim.row.commitRecovery.pass && leftover) {
                update(id, { outcome: COMMIT_RECOVERY_FAILED, gate: null });
                return COMMIT_RECOVERY_FAILED;
            }
            return COMMIT_RECOVERY_IN_PROGRESS;
        }
        commitRecovery = claim.row.commitRecovery;
        const claimedAt = claim.claimedAt;
        if (!noteCommitRecovery(r, { claimedAt })) {
            update(id, (cur) => cur.commitRecovery?.claimedAt === claimedAt ? { commitRecovery: { attempted: false, inProgress: false, publishFailed: true } } : {});
            return 'commit-recovery-publish-failed';
        }
        const beforeHead = git(r.worktree, 'rev-parse', 'HEAD').out;
        const recoveryModel = reserveQuota(quotaPool(r.model, MODEL_POOL), o.modelStrategy || 'fallback');
        const recoveryTranscript = join(HOME, 'runs', id + '-commit-recovery.jsonl');
        const allow = (meta.allow || '').split(',').map((s) => s.trim()).filter(Boolean);
        let recoveryMetrics = null;
        let recoveryError = null;
        if (!recoveryModel) {
            recoveryError = 'no model quota available for one-shot commit recovery';
        } else {
            const recoveryPrompt = [
                'This is one bounded commit-only recovery for an existing Imp run. Do not edit or write files.',
                'Issue: #' + r.issue + ' in ' + r.repo + '.',
                'Allowed paths only: ' + (allow.join(', ') || '(none; do not commit)') + '.',
                'Inspect git status and diff. If no safe changed path is inside the allowlist, stop without committing.',
                'Stage only allowlisted changed paths. Do not use git add -A or stage any denied/out-of-scope path.',
                'Do not stage .github/, imps/defaults.mjs, imps-config.yml, .env files, secrets, or lockfiles.',
                'Create exactly one new commit with subject: imp: work for #' + r.issue + ' (commit recovery)',
                'Include this exact trailer: Co-Authored-By: 9router imp <noreply@anthropic.com>',
                'Do not amend, rebase, push, run tests/lint, or modify source files. Stop after the commit and report its SHA.'
            ].join('\n');
            try {
                recoveryMetrics = await runClaude({
                    cwd: r.worktree,
                    prompt: recoveryPrompt,
                    model: recoveryModel,
                    tools: COMMIT_RECOVERY_TOOLS,
                    minutes: 3,
                    budget: Math.min(Number(o.budget) || 2, 2),
                    maxTurns: 6,
                    noEditByTurn: 0,
                    transcript: recoveryTranscript,
                });
            } catch (e) {
                recoveryError = 'commit-only recovery prompt errored; inspect local transcript';
            }
        }
        const afterHead = git(r.worktree, 'rev-parse', 'HEAD').out;
        removeStrayUntracked(r.worktree, scope);
        revertOutOfScope(r.worktree, scope);
        const dirtyAfter = git(r.worktree, 'status', '--porcelain').out;
        const commitCount = afterHead === beforeHead ? 0 : (Number(git(r.worktree, 'rev-list', '--count', beforeHead + '..' + afterHead).out) || 0);
        const recoveryDiff = commitCount === 1 ? git(r.worktree, 'diff', '--stat', afterHead + '^..' + afterHead).out : '';
        const changed = Boolean(recoveryDiff.trim());
        const recoveryMessage = commitCount === 1 ? git(r.worktree, 'log', '-1', '--format=%B').out : '';
        const requiredTrailer = 'Co-Authored-By: 9router imp <noreply@anthropic.com>';
        const trailerValid = recoveryMessage.trimEnd().split(/\r?\n/).at(-1) === requiredTrailer;
        const verified = verifyCommitRecovery({ beforeHead, afterHead, commitCount, dirty: Boolean(dirtyAfter), changed, trailerValid });
        const pass = !recoveryError && verified.pass;
        const servedModel = Array.isArray(recoveryMetrics?.served) ? (recoveryMetrics.served[0] || null) : (recoveryMetrics?.served || null);
        const recovery = {
            attempted: true,
            pass,
            inProgress: false,
            claimedAt,
            pid: process.pid,
            beforeHead,
            afterHead,
            clean: !dirtyAfter,
            changed,
            commitCount,
            trailerValid,
            reason: pass ? null : (recoveryError || verified.reason),
            configuredModel: recoveryModel || null,
            servedModel,
            servedCheck: auditServed({ served: recoveryMetrics?.served, expected: expectedFamilies(loadHomeConfig(), process.env) }),
            metrics: recoveryMetrics ? {
                end: recoveryMetrics.end,
                turns: recoveryMetrics.turns,
                toolErrors: recoveryMetrics.toolErrors,
                finalText: tailOutput(String(recoveryMetrics.finalText || ''), 500),
            } : null,
            transcript: recoveryTranscript,
            at: new Date().toISOString(),
        };
        if (!pass) {
            const finalized = update(id, (current) => current.commitRecovery?.claimedAt === claimedAt
                ? { outcome: COMMIT_RECOVERY_FAILED, gate: null, commitRecovery: recovery }
                : {});
            if (finalized.commitRecovery?.claimedAt !== claimedAt) return COMMIT_RECOVERY_IN_PROGRESS;
            writeTelemetry({ home: HOME, runId: id, repo: r.repo, event: 'commit-recovery', outcome: COMMIT_RECOVERY_FAILED, failureSignatures: ['commit-recovery-failed'] });
            console.log('commit recovery failed: ' + (recovery.reason || 'new commit and clean status were not verified'));
            noteCommitRecovery(r, { claimedAt, endedAt: new Date().toISOString(), outcome: COMMIT_RECOVERY_FAILED });
            return COMMIT_RECOVERY_FAILED;
        }
        const finalized = update(id, (current) => current.commitRecovery?.claimedAt === claimedAt
            ? { commitRecovery: recovery }
            : {});
        if (finalized.commitRecovery?.claimedAt !== claimedAt) return COMMIT_RECOVERY_IN_PROGRESS;
        commitRecovered = true;
        commitRecovery = recovery;
        impHead = afterHead;
        writeTelemetry({ home: HOME, runId: id, repo: r.repo, event: 'commit-recovery', outcome: 'commit-recovery-pass', failureSignatures: [] });
        noteCommitRecovery(r, { claimedAt, endedAt: new Date().toISOString(), outcome: 'commit-recovery-pass' });
    }
    // A verified recovery commit is formatted as a separate runner commit; the
    // normal gate then tests the final, clean tree.
    if (commitRecovered && formatCmd) {
        console.log('format (after commit recovery): ' + formatCmd);
        shell(formatCmd);
        if (git(r.worktree, 'status', '--porcelain').out) {
            git(r.worktree, 'add', '-A');
            const style = git(r.worktree, 'commit', '-q', '-m', 'style: apply the repo formatter (imp runner)\n\nCo-Authored-By: 9router imp <noreply@anthropic.com>');
            if (!style.code) formatted = true;
        }
    }
    const numstat =git(r.worktree, 'diff', '--numstat', '--no-renames', `${r.baseSha}..HEAD`).out;
    const diff = git(r.worktree, 'diff', '--no-renames', `${r.baseSha}..HEAD`).out;
    // Only the imp's own commits must carry the imp trailer: a human or the
    // hypervisor may push a fix to the PR branch between rounds.
    const log = git(r.worktree, 'log', '--format=%an%x01%B%x00', `${r.baseSha}..HEAD`).out;
    const commits = log.split('\0').map((s) => s.trim()).filter(Boolean)
        .map((s) => s.split('\x01')).filter(([author]) => author === '9router imp').map(([, msg]) => msg.trim());
    // Fix rounds: paths only a human pushed to the PR branch are exempt from scope.
    // Before the first push there is no origin/<branch>, so nothing is exempt, and
    // anything changed since the pushed head counts as the imp's (lib.humanOnlyPaths).
    const pushed = r.branch ? git(r.worktree, 'rev-parse', '--verify', '-q', `refs/remotes/origin/${r.branch}`).out : '';
    const humanOnly = pushed
        ? humanOnlyPaths(
            git(r.worktree, 'log', '--no-renames', '--name-only', '--format=%x00%an', `${r.baseSha}..${pushed}`).out,
            git(r.worktree, 'diff', '--no-renames', '--name-only', `${pushed}..HEAD`).out.split('\n').filter(Boolean),
        )
        : [];
    const dirtyBeforeChecks = git(r.worktree, 'status', '--porcelain').out;
    const dirtyBeforeRaw = dirtyBeforeChecks ? porcelainStatus(r.worktree, '--untracked-files=all') : '';
    let testExit = null;
    let lintExit = null;
    if (meta.test && commits.length) {
        console.log(`tests: ${meta.test}`);
        testExit = shell(meta.test, 'test') || ((tails.test = movedCheck({ wt: r.worktree, baseSha: r.baseSha, allow: String(meta.allow || '').split(','), git })) ? 1 : 0);
    }
    if (meta.lint && commits.length) {
        console.log(`lint: ${meta.lint}`);
        lintExit = shell(meta.lint, 'lint');
    }
    // Tests and lint can create untracked or modify tracked files; gate the final tree.
    // A `mode: script` test is the generator itself, so re-running it here rewrites its outputs: what it
    // leaves outside `allow:` is scratch (reports, logs) and is cleaned first. A change it makes inside
    // `allow:` still counts as dirty, because that means the script's output is not reproducible.
    if (String(meta.mode || '').trim() === 'script') {
        removeStrayUntracked(r.worktree, scope);
        revertOutOfScope(r.worktree, scope);
    } else if ((testExit !== null || lintExit !== null) && process.env.IMPS_GATE_CLEAN_ARTIFACTS !== '0') {
        // Test and lint runs leave caches and reports (pytest/ruff/coverage/build output) as untracked files outside
        // `allow:`. They are never the imp's work, and counting them as "edits left uncommitted" failed osrs#86 with
        // tests and lint green (.github#500). Tracked changes and anything inside `allow:` still count.
        const artifacts = removeStrayUntracked(r.worktree, scope);
        if (artifacts.length) {
            console.log(`removed ${artifacts.length} untracked test/lint artifact(s) outside allow: ${artifacts.slice(0, 5).join(', ')}`);
            update(id, (current) => ({ testArtifactsRemoved: [...(current.testArtifactsRemoved || []), ...artifacts].slice(0, 20) }));
        }
        // Tracked files the checks rewrote outside allow: are artifacts too; restore them so a green run is judged on
        // its commits. Kill switch: IMPS_GATE_RESTORE_TRACKED=0.
        const rewritten = process.env.IMPS_GATE_RESTORE_TRACKED === '0' ? [] : checkRewrites(dirtyBeforeChecks, porcelainStatus(r.worktree), String(meta.allow || '').split(',').map((x) => x.trim()).filter(Boolean));
        for (const p of rewritten) git(r.worktree, 'checkout', 'HEAD', '--', `:(literal)${p}`);
        if (rewritten.length) {
            console.log(`restored ${rewritten.length} tracked file(s) the checks rewrote outside allow: ${rewritten.slice(0, 5).join(', ')}`);
            update(id, { testRewritesRestored: rewritten.slice(0, 20) });
        }
    }
    const dirtyAfterChecks = git(r.worktree, 'status', '--porcelain').out;
    const dirty = Boolean(dirtyBeforeChecks || dirtyAfterChecks);
    // Which files kept the tree dirty, by kind, so a failure study can tell a missed commit from tool litter.
    const gateAllow = String(meta.allow || '').split(',').map((x) => x.trim()).filter(Boolean);
    const dirtyParts = dirty ? dirtyBreakdown([porcelainStatus(r.worktree, '--untracked-files=all'), dirtyBeforeRaw].join('\n'), gateAllow) : null;
    const g = gate({
        numstat, commits, testExit, dirty, diff,
        sizeNumstat: git(r.worktree, 'diff', '--numstat', '--no-renames', `${r.baseSha}..${impHead}`).out,
        // A fix round (fix.mjs) passes --slack so its small follow-up commit fits.
        maxLines: effectiveMaxLines(meta.maxLines, o.slack),
        maxTestLines: effectiveMaxTestLines(meta.maxTestLines, meta.maxLines, o.slack),
        allow: (meta.allow || '').split(',').map((s) => s.trim()).filter(Boolean),
        bugfix: meta.kind === 'bug',
        humanOnlyPaths: humanOnly,
        briefRisk: meta.risk,
        move: /^true$/i.test(String(meta.move || '')),
        maxMovedLines: /^\d+$/.test(String(meta.maxMovedLines ?? '').trim()) ? Number(meta.maxMovedLines) : undefined, // 0 stays 0; absent or blank: the default
    });
    // Size ratchet ("split first:") plus gate v2 (guards/gate-v2.mjs: diff guards, import smoke, full suite). Kill switches: IMPS_SIZE_RATCHET=0, IMPS_GATE_V2=0.
    const v2 = gateV2Reasons({ wt: r.worktree, base: r.baseSha, head: impHead, files: g.files, meta, fullTest: () => shell(meta.fullTest, 'test') });
    if (v2.length) { g.reasons.push(...v2); g.pass = false; }
    // The run and any commit-recovery round both count: a recovery served by an unexpected model fails too.
    for (const sc of [r.servedCheck, (commitRecovery || r.commitRecovery)?.servedCheck])
        if (sc && sc.ok === false) g.reasons.push(auditLine(sc)), (g.pass = false);
    if (meta.lint && commits.length && lintExit !== 0)
        g.reasons.push(lintExit == null ? 'lint not run' : `lint exit ${lintExit}`), (g.pass = false);
    // `head` binds the verdict to the commit that was gated (checked again by `pr`).
    const head = git(r.worktree, 'rev-parse', 'HEAD').out;
    update(id, (current) => ({
        ...(current.outcome === COMMIT_RECOVERY_FAILED ? { outcome: null } : {}),
        // Never lowered by a later gate of the same run (a fix round that reverts the sensitive file).
        risk: current.risk ? maxRisk(current.risk, g.risk) : g.risk,
        gate: { ...g, formatted, commitRecovered, ...(commitRecovery ? { commitRecovery } : {}), testExit, lintExit, ...(dirtyParts ? { dirtyKinds: { inScope: dirtyParts.inScope.length, trackedOutside: dirtyParts.trackedOutside.length, untrackedOutside: dirtyParts.untrackedOutside.length }, dirtyPaths: [...dirtyParts.inScope, ...dirtyParts.trackedOutside, ...dirtyParts.untrackedOutside].slice(0, 20) } : {}), ...(tails.test && testExit !== 0 ? { testTail: tails.test } : {}), ...(tails.lint && lintExit !== 0 ? { lintTail: tails.lint } : {}), ...(ends.test ? { testEnd: ends.test } : {}), ...(ends.lint ? { lintEnd: ends.lint } : {}), head, at: new Date().toISOString() },
    }));
    writeTelemetry({ home: HOME, runId: id, repo: r.repo, event: 'gate-end', outcome: g.pass ? 'gate-pass' : 'gate-fail', failureSignatures: gateFailureSignatures(g.reasons) });
    console.log(g.pass ? `gate passed: ${g.lines} lines in ${g.files.join(', ')}${commitRecovered ? ' (one-shot commit recovery verified)' : ''}` : `gate failed: ${g.reasons.join('; ')}`);
}
