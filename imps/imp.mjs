#!/usr/bin/env node
// imps: headless `claude -p` workers that take one GitHub issue to one PR.
// The imp edits in its own worktree; if it leaves dirty changes, the gate offers
// one commit-only recovery prompt before the normal gate. This runner then gates,
// pushes and opens the PR. Every run lands in a ledger for the RSI loop.
// Contract: imps/STANDARD.md. Defaults: imps/defaults.mjs.
//
//   node imp.mjs run     --brief <brief.md> [--model MAX] [--minutes 15] [--budget 15]
//   node imp.mjs gate    <run-id>          tests in Docker + diff/scope/trailer checks
//   node imp.mjs pr      <run-id>          gate must have passed; opens an `imp` PR (auto-merge when trusted)
//   node imp.mjs outcome <run-id>          records merged / closed / open from GitHub
//   node imp.mjs note    <run-id> "<text>" an observation for the next RSI pass
//   node imp.mjs verdict <run-id> pass|fail "<reason>"   a gate decided by hand
//   node imp.mjs report                    RSI table over every run
//   node imp.mjs ingest  <transcript.jsonl> --brief <brief.md> [--worktree <dir>]   backfill a run made by hand
//   (hourly queue: dispatch.mjs; PR review: review.mjs; RSI: rsi.mjs)
//
// State lives outside any repo: $IMPS_HOME (default ~/.imps): runs.jsonl
// (the ledger), runs/<id>.jsonl (transcripts). Kit code lives in the detached
// imps-runner checkout (see setup.ps1 / STANDARD.md § Install). Run support lives in
// imp-support.mjs, the runner's own worktree work in imp-worktree.mjs.
import { spawnSync } from 'node:child_process';
import { buildImpPrLabels } from './pr-labels.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cmd, o, pos } from './imp-args.mjs';
import { parseBrief, summarizeRun, report, COMMIT_RECOVERY_FAILED, COMMIT_RECOVERY_IN_PROGRESS, prGuard, uniqueImpBranchName, resolveRouter, briefRepoName, riskClass, maxRisk, targetCheckout, refDirName, salvageEligible, SALVAGE_LABEL } from './lib.mjs';
import { preflightProblem, baseTail, failingFiles, baseKey, heldBase, readChecks, MAIN_RED } from './base-red.mjs';
import { mergedByAgentCommitBody, mergePr } from './merge.mjs';
import { expectedFamilies, mismatchLine, MODEL_MISMATCH_MARK } from './served-model.mjs';
import { runWithSwitchRecovery } from './switch-recover.mjs';
import { withQuota } from './quota-gate.mjs';
import { isComboModel, allowedRequestModels, orderRequestModels, probeCandidates, quotaPool, comboCandidates } from './model-pin.mjs';
import { DEFAULTS } from './defaults.mjs';
import { mayAutoMerge, cleanMergesForRepo, fetchGithubSeedTrust, mergeReady, NEEDS_HUMAN_LABEL } from './checks.mjs';
import { HOME, LEDGER, CODE, rows, save, update, appendRow, sh, git, runClaude, loadBrief, IMP_TOOLS, pickModel, reserveQuota, MODEL_POOL, resolveVaultPrompt, kitSha, machineName, isGitDirty, resolveNoEditTurns, lookupIssueGuard, resolveClaudeBin, claudeBinCandidates, ensureRiskLabel, originUrl } from './runner.mjs';
import { writeTelemetry } from './telemetry.mjs';
import { lockPush, pushUnlocked } from './push-lock.mjs';
import { loadHomeConfig, assertCodeRepoBase, validateBrief, finishRun, waitForChecks, outcome } from './imp-support.mjs';
import { NL, briefBase, briefShell, scriptRun, acceptScope } from './imp-worktree.mjs';
import { removeRunContainers } from './run-cleanup.mjs';
import { isPidAlive } from './claims.mjs';
import { missingFixSymbols } from './fix-symbols.mjs'; import { codeLanes } from './apply-lane.mjs'; import { runSection } from './run-section.mjs';
import { runGate } from './imp-gate.mjs'; import { machineConfig, machineModel } from './job-model.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

// ── commands ──────────────────────────────────────────────────────────────

// ── run command ─────────────────────────────────────────────────────────────
async function run() {
    // Docker readiness check – abort if Docker Desktop not running
    const dockerInfo = spawnSync('docker', ['info'], { encoding: 'utf8', windowsHide: true });
    if (dockerInfo.status !== 0) {
        console.error('Docker not available – ensure Docker Desktop is running.');
        process.exit(1);
    }
    const { meta: parsedMeta } = parseBrief(readFileSync(o.brief, 'utf8'));
    const meta = { ...parsedMeta, repo: briefRepoName(parsedMeta.repo) };
    validateBrief(meta);
    // `mode: script` briefs never call a model: the brief's test command makes the change (regenerated
    // screenshots, generated files) and the runner commits what lands inside `allow:`. So none of the
    // model checks below apply to them.
    const scripted = String(meta.mode || '').trim() === 'script';
    // No claude binary means no run can start: say so before reserving quota, so each
    // hourly retry on such a machine does not spend a reservation. dispatch reads this
    // line and puts the issue back on imp:ready instead of labelling it failed.
    if (!scripted && !resolveClaudeBin()) {
        console.error(`claude binary not found (looked at: ${claudeBinCandidates().join(', ')}). Install Claude Code or set IMPS_CLAUDE_BIN.`);
        process.exit(1);
    }
    // Served-model identity guard (#258) and request pinning (#392): when expected model families are
    // configured (config.expectedModelFamilies or IMPS_EXPECT_MODEL_FAMILY), a combo such as MAX is
    // replaced by a pinned concrete id from those families, then probed. A family mismatch stops the
    // run before any quota, worktree or ledger row, so no attempt is consumed; dispatch sees the
    // marker line and puts the issue back on imp:ready.
    const cfg = machineConfig(loadHomeConfig());
    const expected = expectedFamilies(cfg, process.env);
    if (!scripted && expected.length) {
        const router = resolveRouter();
        const pinning = isComboModel(o.model) && cfg.pinModels !== false;
        const pinned = pinning
            ? orderRequestModels(allowedRequestModels({ pinned: cfg.pinnedModels ?? DEFAULTS.pinnedModels, expected }), rows())
            : [];
        // Never fall back to the combo while pinning: nothing eligible stops the run.
        if (pinning && !pinned.length) {
            console.error(`${MODEL_MISMATCH_MARK}: no pinned model is in expected ${expected.join('/')}; add one to pinnedModels or set "pinModels": false`);
            process.exit(1);
        }
        // Not pinning: the requested combo (MAX) first, then config `fallbackModels` (e.g. "nvd") only if it can't serve.
        // Only ids this machine still has quota for: a spent first choice must not stop a run another id could take.
        const all = pinned.length ? pinned : comboCandidates(o.model, cfg.fallbackModels);
        const open = withQuota(all, o.modelStrategy || 'fallback');
        const probe = await probeCandidates(open.length ? open : all, { baseUrl: router.baseUrl, key: router.key, expected });
        if (!probe.ok) {
            console.error(mismatchLine(probe));
            process.exit(1);
        }
        o.model = probe.model;
        console.log(`served-model probe: ${probe.verdict} for ${o.model}${probe.served ? ` (${probe.served}, from ${probe.source})` : ''}`);
    }
    // Pick and reserve before the worktree exists: an exhausted pool must cost nothing.
    const chosenModel = scripted ? 'none (script)' : reserveQuota(quotaPool(o.model, MODEL_POOL), o.modelStrategy || 'fallback');
    if (!chosenModel) {
        console.error(`every model in the pool is out of quota (${join(HOME, 'model_quota.json')}); run stopped`);
        process.exit(1);
    }
    // The repo is part of the id: main and overflow cycles can start fire#42 and vhs#42 in the same minute,
    // and every ledger lookup is by id. Readers match `^imp_\d`, which this keeps.
    const idBase = `imp_${new Date().toISOString().replace(/\D/g, '').slice(2, 12)}_${meta.issue}_${String(meta.repo).replace(/[^\w-]/g, '-')}`;
    const taken = new Set(rows().map((x) => x.id));
    let id = idBase;
    for (let n = 2; taken.has(id); n++) id = `${idBase}_${n}`;
    const target = targetCheckout(meta.repo, { codeRoot: CODE, exists: existsSync, originOf: originUrl });
    const repoDir = target.path;
    if (!target.checkedOut) {
        throw new Error(
            `missing checkout ${repoDir}. Setup clones ${DEFAULTS.kitRepo} into IMPS_CODE/${DEFAULTS.kitFolder}; ` +
            `other repos must live under IMPS_CODE alongside it.`,
        );
    }
    assertCodeRepoBase(repoDir);
    // Always a separate worktree — never the main CODE/<repo> checkout, never the runner.
    const fetch = sh('git', ['-C', repoDir, 'fetch', '-q', 'origin']);
    if (fetch.code) throw new Error(`git fetch failed: ${fetch.err}`);
    const base = briefBase(repoDir, meta);
    const wt = resolve(CODE, `${refDirName(meta.repo)}-${id}`);
    const runSuffix = id.slice(4, 14);
    const branchExists = (candidate) => {
        const check = git(repoDir, 'show-ref', '--verify', '--quiet', `refs/heads/${candidate}`);
        if (check.code === 0) return true;
        if (check.code === 1) return false;
        throw new Error(`git show-ref failed: ${check.err}`);
    };
    let branch = uniqueImpBranchName(meta.issue, runSuffix, branchExists);
    let add;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        add = git(repoDir, 'worktree', 'add', '-q', wt, '-b', branch, `origin/${base}`);
        if (!add.code) break;

        // A concurrent or previous retry can create the ref between the
        // preflight and worktree add. Never delete/reuse that branch.
        if (!branchExists(branch)) throw new Error(add.err);
        branch = uniqueImpBranchName(meta.issue, `${runSuffix}-retry${attempt + 1}`, branchExists);
    }
    if (add?.code) throw new Error(add.err);
    lockPush(wt);
    // Worktree-local identity: never inherit a repo's stale user (fire had `openhands`).
    git(wt, 'config', '--worktree', 'user.name', '9router imp');
    git(wt, 'config', '--worktree', 'user.email', 'imp@users.noreply.github.com');
    const { meta: bm, prompt, hash } = loadBrief(o.brief, wt);

    const row = {
        id, repo: meta.repo, issue: Number(meta.issue), base, baseSha: git(wt, 'rev-parse', 'HEAD').out,
        branch, worktree: wt, brief: resolve(o.brief), briefHash: hash, scope: acceptScope(bm.allow, o.brief), model: o.model,
        // Which kit produced this row. Without it, a behaviour change after a
        // kit fix is unattributable — you cannot tell a bad brief from a
        // machine 40 commits behind (#61).
        kitSha: kitSha(), kitDirty: isGitDirty(HERE), machine: machineName(),
        pid: process.pid,
        startedAt: new Date().toISOString(), transcript: join(HOME, 'runs', `${id}.jsonl`),
    };
    appendRow(row);
    console.log(`${id}  ${wt}`);

    if (scripted) return finishRun(id, meta, scriptRun(id, wt, bm, row.scope));
    // Containers a killed dispatcher's runs left behind would hold the node_modules volume this run needs.
    removeRunContainers(rows().filter((x) => !x.endedAt && x.pid && !isPidAlive(x.pid) && !(x.gatePid && isPidAlive(x.gatePid))).map((x) => x.worktree));
    // Base preflight: run the brief's test once on the unchanged base, before any model time. A command that cannot run at
    // all (bad flag, missing script, broken docker build) ends `brief-broken` in seconds (vhs#178, 2026-11-19); an ordinary
    // failing test is expected on a bug's base and only recorded. Kill switch: IMPS_BASE_PREFLIGHT=0.
    const held = bm.test && heldBase([...readChecks(HOME), ...rows()], row, bm); // a base run already made is not repeated
    if (held) { update(id, { baseTest: held.baseTest }); if (held.metrics) return finishRun(id, meta, held.metrics); }
    if (!held && bm.test && process.env.IMPS_BASE_PREFLIGHT !== '0') {
        const t0 = Date.now();
        // Bounded: a hanging test would otherwise hold the dispatch cycle with no model clock running.
        const limitMin = DEFAULTS.preflightMinutes;
        const p = briefShell(wt, bm.test, limitMin * 60_000);
        const out = [p.stdout, p.stderr].filter(Boolean).join(NL);
        const timedOut = p.error?.code === 'ETIMEDOUT';
        const broken = timedOut
            ? `the test command did not finish within ${limitMin} min on the unchanged base`
            : p.error ? `could not start the test command: ${p.error.code || 'spawn error'}` : preflightProblem(p.status, out, bm, (f) => existsSync(join(wt, f)));
        // The test may have written files (snapshots, reports): the imp starts from a clean base.
        git(wt, 'reset', '-q', '--hard');
        git(wt, 'clean', '-qfd');
        update(id, { baseTest: { key: baseKey(bm, wt), exit: p.status, ms: Date.now() - t0, ...(timedOut ? { timedOut: true } : {}), ...(broken ? { broken } : {}), tail: baseTail(out), files: failingFiles(out, bm.allow, (f) => existsSync(join(wt, f))) } });
        console.log(`base preflight: test exit ${p.status} in ${Math.round((Date.now() - t0) / 1000)}s${broken ? ` — broken: ${broken}` : ''}`);
        if (broken) {
            return finishRun(id, meta, { end: broken.startsWith(MAIN_RED) ? 'main-red' : 'brief-broken', isError: true, turns: 0, toolTurns: 0, toolErrors: 0, tools: {}, served: [], durationMs: Date.now() - t0, finalText: broken });
        }
    }

    {
        const text = readFileSync(o.brief, 'utf8');
        const absent = missingFixSymbols(parseBrief(text).body, (n) => spawnSync('git', ['-C', wt, 'grep', '-qwF', n], { windowsHide: true }).status !== 1);
        if (absent.length) {
            const why = `"## The fix" names ${absent.map((n) => `\`${n}()\``).join(', ')}, which is not in the repo at the base. Name the real function, or say "add" when it is new`;
            update(id, { baseTest: { ...(rows().find((x) => x.id === id)?.baseTest || {}), broken: why } });
            return finishRun(id, meta, { end: 'brief-broken', isError: true, turns: 0, toolTurns: 0, toolErrors: 0, tools: {}, served: [], durationMs: 0, finalText: why });
        }
    }

    const lane = await codeLanes({ wt, meta: bm, body: parseBrief(readFileSync(o.brief, 'utf8')).body });
    if (lane.metrics) return finishRun(id, meta, lane.metrics);
    console.log(`using model ${chosenModel}`);
    const metrics = await runWithSwitchRecovery((p, n) => runClaude({ cwd: wt, prompt: p, model: chosenModel, tools: IMP_TOOLS, minutes: o.minutes, budget: o.budget, maxTurns: DEFAULTS.maxTurns || 40, noEditByTurn: resolveNoEditTurns(loadHomeConfig()), transcript: n ? row.transcript.replace(/\.jsonl$/, `.resume${n}.jsonl`) : row.transcript }), { prompt: prompt + lane.note, diffStat: () => git(wt, 'diff', '--stat').out });
    finishRun(id, meta, metrics);
}

function openPr(id, { salvage = false } = {}) {
    const r = rows().find((x) => x.id === id);
    // salvage: keep a failed run's committed work as a draft PR the fix sweep finishes from its gate output and CI.
    if (salvage ? !salvageEligible(r.gate) : !r.gate?.pass) throw new Error(salvage ? 'not salvageable (see salvageEligible)' : 'gate has not passed; run `gate` first');
    if (!r.gate.manual && r.gate.head !== git(r.worktree, 'rev-parse', 'HEAD').out)
        throw new Error('worktree changed since the gate ran; run `gate` again');
    const m = r.metrics;
    const repoSlug = git(r.worktree, 'remote', 'get-url', 'origin').out.replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '');
    // Refuse before pushing: a closed issue, a branch already merged, or an
    // issue that already has an open imp PR means the work is done or duplicated
    // (#56).
    const guard = prGuard({ branch: r.branch, issue: r.issue, slug: repoSlug, ...lookupIssueGuard(repoSlug, r.issue) });
    if (!guard.ok) throw new Error(guard.reason);
    const push = pushUnlocked(r.worktree, ['-q', '-u', 'origin', r.branch]);
    if (push.code) throw new Error(push.err);
    // Classed from the branch itself, so a manual gate cannot skip it.
    const changed = git(r.worktree, 'diff', '--name-only', '--no-renames', `${r.baseSha}..HEAD`).out.split('\n').filter(Boolean);
    const risk = maxRisk(riskClass(changed), r.risk);
    // The imp's own message, never the runner's format commit.
    const title = git(r.worktree, 'log', '-1', '--format=%s', '--invert-grep', '--fixed-strings', '--grep=(imp runner)', `${r.baseSha}..HEAD`).out;
    const body = [
        `Fixes #${r.issue}`, '',
        ...(salvage ? [`> **Salvaged draft.** The gate failed (${r.gate.reasons.join('; ')}); the committed work is kept so fix rounds can finish it. Not reviewed or merged while a draft.`, ''] : []),
        '> **Imp PR.** Written by a headless worker through 9router, then gated by the runner (tests in Docker, diff size, scope, trailer). ' +
        'A `risk:low` PR (tests and docs only) is squash-merged when the imp reviewer approves, every check (required *and* optional) is green, ' +
        'and the repo has earned auto-merge trust. Other risk classes are never auto-merged. Nothing merges on red or pending CI.', '',
        '### Imp summary', m.finalText || '(none)', '',
        ...runSection(r),
        `Gate: ${r.gate.lines} lines in ${r.gate.files.join(', ')}. Brief \`${r.briefHash.slice(0, 7)}\`.`, '',
        '🤖 Generated with [Claude Code](https://claude.com/claude-code) imps',
    ].join('\n');
    sh('gh', ['label', 'create', 'imp', '-R', repoSlug, '-c', '6f42c1', '-d', 'Opened by an imp (headless worker). Needs a human review.'], {});
    // Briefs forbid CHANGELOG.md edits, so the risk guard needs no-changelog on every imp PR (#415).
    sh('gh', ['label', 'create', 'no-changelog', '-R', repoSlug, '-c', 'cfd3d7', '-d', 'No CHANGELOG entry needed'], {});
    const riskLabel = ensureRiskLabel(repoSlug, risk);
    const labels = buildImpPrLabels(risk, riskLabel, NEEDS_HUMAN_LABEL);
    // Nothing is approved yet, so a high-risk PR starts out as a human's.
    if (risk === 'high') {
        sh('gh', ['label', 'create', NEEDS_HUMAN_LABEL, '-R', repoSlug, '-c', 'd93f0b', '-d', 'An imp could not finish this; a human or the hypervisor should look', '--force']);
    }
    if (salvage) sh('gh', ['label', 'create', SALVAGE_LABEL, '-R', repoSlug, '-c', 'fbca04', '-d', 'Draft kept from a failed imp run; fix rounds finish it', '--force']);
    const pr = sh('gh', ['pr', 'create', '-R', repoSlug, ...[...labels, ...(salvage ? [SALVAGE_LABEL] : [])].flatMap((l) => ['--label', l]), ...(salvage ? ['--draft'] : []), '--head', r.branch, '--base', r.base, '--title', title, '--body', body]);
    if (pr.code) throw new Error(pr.err);
    update(id, { risk, pr: pr.out, outcome: 'open', authorModel: (m.served || [])[0] || r.model, ...(salvage ? { salvaged: true } : {}) });
    console.log(pr.out);
    if (salvage) return; // no review, no merge: a draft is finished by the fix sweep first
    // Auto-review, then merge only on approve + all checks green + earned trust.
    // Merge immediately (no `gh pr merge --auto`): GitHub auto-merge only waits
    // for *required* checks, which let stash#305 merge while Products CI was red.
    const rev = spawnSync(process.execPath, [join(HERE, 'review.mjs'), id, ...(o.model === machineModel() ? [] : ['--model', o.model])], { encoding: 'utf8', windowsHide: true });
    if (rev.code) return console.error('auto-review failed:', rev.stderr.trim());
    console.log(rev.stdout.trim().split('\n').pop());
    const verdict = (rev.stdout.match(/posted (\w+)/) || [])[1];
    const cfg = loadHomeConfig();
    const trustThreshold = Number(cfg.autoMergeTrust ?? DEFAULTS.autoMergeTrust);
    const ledgerRows = rows();
    const ledgerCount = cleanMergesForRepo(ledgerRows, r.repo);
    // Seed from GitHub history when the local ledger alone is short of trust.
    // Fail closed on seed errors (never treat a fetch failure as zero trust).
    let githubCount = 0;
    let githubSeedError = null;
    if (!(Number.isFinite(trustThreshold) && ledgerCount >= trustThreshold)) {
        const seed = fetchGithubSeedTrust(repoSlug, {
            run: (args) => sh('gh', args),
            need: trustThreshold,
        });
        githubCount = seed.count;
        githubSeedError = seed.error;
    }
    const trust = mayAutoMerge({
        repo: r.repo,
        reviewVerdict: verdict,
        rows: ledgerRows,
        trust: trustThreshold,
        githubCount,
        githubSeedError,
        gate: r.gate,
        risk,
    });
    if (!trust.ok) return console.log(`not merging: ${trust.reason}`);
    const w = waitForChecks(pr.out);
    if (!w.green) return console.log(`review approved; CI ${w.reason}, leaving the PR open`);
    // Re-read once more right before merge (checks can flip in the last second),
    // and bind that verdict to the commit GitHub says is at the head — not to
    // whatever we last pushed. stash#305 merged because auto-merge waited only
    // on *required* checks; this recheck is the belt to that brace (#55).
    const final = sh('gh', ['pr', 'checks', pr.out, '--json', 'name,state']);
    let finalChecks = [];
    try { finalChecks = JSON.parse(final.out || '[]'); } catch { /* fall through */ }
    const pushedHead = git(r.worktree, 'rev-parse', 'HEAD').out;
    const live = sh('gh', ['pr', 'view', pr.out, '--json', 'headRefOid']);
    let headSha = '';
    try { headSha = String(JSON.parse(live.out || '{}').headRefOid || ''); } catch { /* fall through */ }
    const reviewedSha = rows().find((x) => x.id === id)?.review?.sha ?? null;
    const ready = mergeReady({ headSha, pushedHead, reviewedSha, checks: finalChecks });
    if (!ready.ok) return console.log(`pre-merge recheck failed: ${ready.reason}, leaving the PR open`);
    const commitInfo = sh('gh', ['pr', 'view', pr.out, '-R', repoSlug, '--json', 'commits']);
    if (commitInfo.code) return console.log(`could not collect squash attribution: ${commitInfo.err}, leaving the PR open`);
    let commits = [];
    try { commits = JSON.parse(commitInfo.out || '{}').commits || []; }
    catch { return console.log('could not parse PR commits for squash attribution, leaving the PR open'); }
    const mergeBody = mergedByAgentCommitBody(commits, machineName());
    if (!mergeBody) return console.log('machine identity unavailable; leaving the PR open without an unattributed merge');
    const merge = mergePr({ run: (a) => sh('gh', a), repo: repoSlug, pr: pr.out, headSha: pushedHead, body: mergeBody, deleteBranch: true }); // merge role only; else labels imps:merge-ready
    if (merge.code) return console.log(`merge refused: ${merge.err}`);
    update(id, { outcome: 'merged', mergedAt: new Date().toISOString(), autoMerged: true });
    console.log('merged (squash); every check was green');
}

function ingest(transcript) {
    const { meta } = parseBrief(readFileSync(o.brief, 'utf8'));
    validateBrief(meta);
    const events = readFileSync(transcript, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    const session = events.find((e) => e.session_id)?.session_id || createHash('sha1').update(resolve(transcript)).digest('hex');
    const id = `imp_manual_${session.slice(0, 6)}_${meta.issue}`;
    const metrics = summarizeRun(events);
    const row = {
        id, repo: meta.repo, issue: Number(meta.issue), model: o.model, brief: resolve(o.brief),
        briefHash: createHash('sha1').update(readFileSync(o.brief)).digest('hex'), scope: acceptScope(meta.allow, o.brief), transcript: resolve(transcript),
        worktree: o.worktree ? resolve(o.worktree) : null, metrics, ingested: true,
        pid: process.pid,
    };
    const prev = rows().find((x) => x.id === id);
    save([...rows().filter((x) => x.id !== id), { ...prev, ...row }]);
    console.log(`${id}: ${metrics.end} · ${metrics.turns} turns · ${metrics.toolErrors} tool errors`);
}

switch (cmd) {
    case 'run': await run(); break;
    case 'gate': { const result = await runGate(pos[0]); if (result === COMMIT_RECOVERY_FAILED) process.exitCode = 75; else if (result === COMMIT_RECOVERY_IN_PROGRESS) process.exitCode = 76; break; }
    case 'pr': openPr(pos[0]); break;
    case 'salvage': openPr(pos[0], { salvage: true }); break;
    case 'outcome': outcome(pos[0]); break;
    case 'note': update(pos[0], (r) => ({ notes: [...(r.notes || []), { at: new Date().toISOString(), text: pos[1] }] })); break;
    case 'verdict': { // a gate decided by hand (backfilled runs): verdict <id> pass|fail "<reason>"
        const id = pos[0];
        const pass = pos[1] === 'pass';
        const current = rows().find((r) => r.id === id);
        update(id, (r) => ({ gate: { ...r.gate, pass, reasons: pos[2] ? [pos[2]] : [], manual: true, at: new Date().toISOString() } }));
        writeTelemetry({ home: HOME, runId: id, repo: current?.repo, event: 'gate-end', outcome: pass ? 'gate-pass' : 'gate-fail', failureSignatures: pass ? [] : [{ kind: 'gate-manual-fail', count: 1 }] });
        break;
    }
    case 'report': {
        const vault = resolveVaultPrompt(loadHomeConfig());
        if (vault) console.log(`vault: ${vault}`);
        console.log(report(rows()));
        break;
    }
    case 'ingest': ingest(pos[0]); break;
    default: console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 18).join('\n'));
}
