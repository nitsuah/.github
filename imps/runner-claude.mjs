// The clean environment and the headless `claude -p` launcher (runClaude). Re-exported by runner.mjs.
import { pinnedModelEnv } from './model-pin.mjs';
import { applyGitLf } from './git-lf.mjs';
import { writeGuardSettings } from './guards/write-guard.mjs';
import { approvedSwap, expectedFamilies, modelSwitched, shouldAbortModelSwitch, switchFlapping } from './served-model.mjs';
import { watchdogLimits, stallVerdict, appendTail, stderrForLedger, noModelReason } from './stall.mjs';
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { summarizeRun, resolveRouter, errorKind, repeatFailureGuard, progressNudge, writeStreamJsonMessage, cliTransportEnv } from './lib.mjs';
import { capFor } from './think-cap.mjs';
import { machineContext } from './job-model.mjs';
import { stopTree, cleanupKilledRun } from './run-cleanup.mjs';
import { HOME, rows } from './runner-ledger.mjs';

export function cleanEnv(src = process.env, settings) {
    // PATHEXT: without it Windows tools cannot resolve `git` to git.exe, so a pre-commit hook (a Python process) run by
    // the worker's `git commit` fails with "git failed. Is it installed" (nitsuah/.github#664).
    const keep = ['PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'HOME',
        'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'ProgramFiles', 'ProgramData', 'HOMEDRIVE', 'HOMEPATH', 'DOCKER_HOST', 'IMPS_HOME'];
    const env = Object.fromEntries(keep.filter((k) => src[k]).map((k) => [k, src[k]]));
    applyGitLf(env, src); // built here, not copied: half of someone else's GIT_CONFIG_* set breaks every git command
    // Nothing from the dispatching session leaks in: no Claude/GitHub tokens.
    // Only the resolved router URL/key are passed (env first, settings.json fallback).
    const { baseUrl, key } = resolveRouter({ env: src, settings });
    env.ANTHROPIC_BASE_URL = baseUrl;
    if (key) env.ANTHROPIC_API_KEY = key;
    return Object.assign(env, cliTransportEnv(src, machineContext())); // retry hung 9router requests (router-config.mjs)
}

// One headless `claude -p` run. Streams the transcript to `transcript`,
// prints tool calls, enforces the wall-clock limit, and returns the summary.
// Never useful to a worker, and each is a way out of the worktree.
export const ALWAYS_DENY = ['PowerShell', 'WebFetch', 'WebSearch', 'Task', 'Skill', 'NotebookEdit', 'Monitor', 'CronCreate', 'ScheduleWakeup', 'SendMessage', 'PushNotification'];

export const readHomeConfig = () => { try { return JSON.parse(readFileSync(join(HOME, 'config.json'), 'utf8')) || {}; } catch { return {}; } };

// maxTurns is enforced here: this CLI build accepts --max-turns but ignores it
// (2026-10-22: a 2-turn cap ran 4 turns). A turn is an assistant message that
// calls a tool; past the cap the process is stopped and the run ends
// `killed-max-turns`.
// noEditByTurn: stop a worker that has made this many tool calls without a single
// Edit/Write (vhs#77 ran 41 tool calls exploring and never edited); ends `no-edit-timeout`
// and records the limit as metrics.noEditTurns.
// Context trim: the default CLI session sends ~60 slash commands, skills and every
// built-in tool each turn; workers only need `tools`. IMPS_NO_TRIM=1 turns the trim off.
//
// Where the CLI lives. IMPS_CLAUDE_BIN wins; on Windows the npm global .exe (not the
// .cmd shim); elsewhere `claude` on PATH. A fresh machine with no install used to
// spawn a missing path and end `killed-timeout` in 4 ms, which read as a gate failure
// of the issue; now it is `spawn-failed`, an infrastructure error.
export function claudeBinCandidates(env = process.env, platform = process.platform) {
    if (env.IMPS_CLAUDE_BIN) return [env.IMPS_CLAUDE_BIN];
    if (platform !== 'win32') return ['claude'];
    const pkg = 'node_modules/@anthropic-ai/claude-code/bin/claude.exe';
    return [env.APPDATA && join(env.APPDATA, 'npm', pkg), env.npm_config_prefix && join(env.npm_config_prefix, pkg)].filter(Boolean);
}

export function resolveClaudeBin(env = process.env, platform = process.platform, exists = existsSync) {
    if (platform !== 'win32' && !env.IMPS_CLAUDE_BIN) return 'claude';
    return claudeBinCandidates(env, platform).find((p) => exists(p)) || null;
}

// The shell for a brief's `test:` / `lint:` commands. Briefs are written POSIX-style
// (`sh -c '...&&...'`); node's `shell: true` is cmd.exe on Windows, which does not group
// single quotes, so the command split and the container's sh died with exit 2 before
// the imp's code was ever tested. Use Git Bash (IMPS_SHELL overrides). The WSL
// bash.exe in System32 is not it. `true` (the platform default) elsewhere.
export function gateShell(env = process.env, platform = process.platform, exists = existsSync) {
    if (env.IMPS_SHELL) return env.IMPS_SHELL;
    if (platform !== 'win32') return true;
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs')].filter(Boolean);
    return roots.map((r) => join(r, 'Git', 'bin', 'bash.exe')).find((p) => exists(p)) || true;
}

// Poll often enough to catch the shortest active limit within ~25%, but never faster than 250 ms or slower than 5 s.
export function watchPollMs({ firstReplySec = 0, idleSec = 0 } = {}) {
    const active = [firstReplySec, idleSec].filter((x) => x > 0);
    if (!active.length) return 5_000;
    return Math.max(250, Math.min(5_000, Math.min(...active) * 250));
}

export function spawnFailed(t0) {
    const metrics = summarizeRun([], { startedAt: t0, endedAt: Date.now() });
    metrics.end = 'spawn-failed';
    metrics.toolTurns = 0;
    return metrics;
}

// env: optional environment for the child. Default is cleanEnv() (9router, no tokens). Callers that pass their own env
// own its contents (it must still carry no GitHub tokens).
// Windows caps a command line at 32,767 characters, and quoting makes a prompt longer. A fix round's prompt is 24-26 KB before
// its feedback items, so some never started (`spawn-failed`, ats-fill#334). `claude -p` reads a missing prompt from stdin.
export const PROMPT_ARG_MAX = 16_000;

export const promptNeedsStdin = (prompt) => String(prompt).length > PROMPT_ARG_MAX;

export async function runClaude({ cwd, prompt, model, tools, deny = [], minutes, budget, maxTurns = 40, noEditByTurn = 0, transcript, permissionMode = 'acceptEdits', env = null, watchdog = null }) {
    const guardEnabled = process.env.IMPS_REPEAT_FAILURE_GUARD === '1';
    const args = ['-p', '--model', model, '--permission-mode', permissionMode, '--strict-mcp-config',
        '--setting-sources', 'project', '--allowedTools', tools.join(' '),
        '--disallowedTools', [...ALWAYS_DENY, ...deny].join(' '), '--max-budget-usd', String(budget),
        '--output-format', 'stream-json', '--verbose'];
    const viaStdin = !guardEnabled && promptNeedsStdin(prompt);
    const guardSettings = tools.some((t) => /^Write\b/.test(t)) ? writeGuardSettings() : null;
    if (guardSettings) args.push('--settings', guardSettings);
    if (!guardEnabled) {
        // Preserve the original CLI argument order: -p, prompt, then options.
        if (!viaStdin) args.splice(1, 0, prompt);
    } else {
        // Streaming mode: prompt via stdin with --input-format stream-json
        args.push('--input-format', 'stream-json');
    }
    if (!process.env.IMPS_NO_TRIM) {
        const builtin = [...new Set(tools.map((t) => t.replace(/\(.*$/, '')))];
        args.push('--disable-slash-commands', '--no-session-persistence', '--tools', builtin.join(','));
    }
    const t0 = Date.now(), cap = await capFor(env || cleanEnv(), { cwd });
    // Spawn the binary itself: a shell (the npm .cmd shim) splits multi-word args.
    const bin = resolveClaudeBin();
    if (!bin) {
        console.error(`claude binary not found (looked at: ${claudeBinCandidates().join(', ')}). Install Claude Code or set IMPS_CLAUDE_BIN.`);
        return spawnFailed(t0);
    }
    const out = createWriteStream(transcript);
    const events = [];
    const stdio = guardEnabled || viaStdin ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'];
    let child;
    try {
        child = spawn(bin, args, { cwd, env: pinnedModelEnv(cap.env, model), stdio, windowsHide: true });
    } catch (e) { // e.g. an env value with a NUL byte throws synchronously: close the transcript, report like a failed spawn
        console.error(`spawn failed: ${e.message}`);
        await new Promise((done) => out.end(done));
        return spawnFailed(t0);
    }
    let buf = '', toolTurns = 0;
    let timedOut = false, reap = null; // every limit stops the whole tree, not just the CLI (run-cleanup.mjs)
    const stop = () => { reap ||= stopTree(child); };
    let capped = false;
    let edited = false;
    let firstEditTurn = null; // tool turn of the first Edit/Write, for tuning noEditTurns from data
    let noEdit = false;
    // Guard state (local to this run). A failed/backpressured stdin write disables
    // only future guard messages; it never terminates or gates the worker.
    const guardState = { counts: new Map(), nudged: new Set() };
    const progressSent = new Set();
    const stdinState = { disabled: false, closed: false };
    let promptSent = false;
    const servedModels = new Set();
    let switchedModels = null;
    let continuedAfterSwitch = false;
    let lastServedModel = '';
    const flapping = switchFlapping(rows()); // the router is flapping: let the gate judge instead of aborting
    const approved = expectedFamilies(readHomeConfig(), process.env);
    let tolerateSwitch = flapping;
    // Router-stall watchdog (.github#499/#500): time to the first assistant event and the gap between
    // model-side events. Stderr is kept (bounded, redacted later) so retries and 429s are visible.
    let firstReplyAt = null;
    let lastEventAt = null;
    let stderrTail = '';
    let stalled = null;
    let pendingTools = 0;
    let resultSeen = false; // the CLI's result event arrived; once it has, the watchdog never fires

    const writeStdin = (msg) => writeStreamJsonMessage(child.stdin, msg, stdinState);

    const closeStdin = () => {
        if (stdinState.closed || !child.stdin?.writable) return;
        stdinState.closed = true;
        try { child.stdin.end(); } catch { /* ignore */ }
    };
    child.stdin?.on('error', () => { stdinState.disabled = true; });
    if (viaStdin) child.stdin.end(prompt);

    child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            let ev;
            try { ev = JSON.parse(line); } catch { continue; }
            ev._ts = Date.now();
            events.push(ev);
            out.write(JSON.stringify(ev) + '\n');
            if (ev.type === 'assistant' || ev.type === 'user') {
                if (ev.type === 'assistant' && firstReplyAt === null) firstReplyAt = ev._ts;
                lastEventAt = ev._ts;
                const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
                if (ev.type === 'assistant') pendingTools += blocks.filter((c) => c.type === 'tool_use').length;
                else pendingTools = Math.max(0, pendingTools - blocks.filter((c) => c.type === 'tool_result').length);
            }
            if (ev.type === 'assistant') {
                const servedModel = String(ev.message?.model || ev.model || '').trim();
                if (servedModel) {
                    const transitioned = Boolean(lastServedModel && servedModel !== lastServedModel);
                    servedModels.add(servedModel);
                    const detectedSwitch = modelSwitched([...servedModels]);
                    if (detectedSwitch) {
                        switchedModels ||= detectedSwitch;
                        tolerateSwitch = flapping || approvedSwap([...servedModels], approved);
                        if (!tolerateSwitch && shouldAbortModelSwitch({ edited, continuedAfterSwitch, transitioned })) {
                            continuedAfterSwitch = false;
                            console.log(`  router model switched after edits began: ${switchedModels.join(' → ')}; stopping this run`);
                            stop();
                        } else if (!continuedAfterSwitch) {
                            // Continue through a pre-edit route change; a later transition after edits
                            // is still fatal, but stable responses from the new model are not.
                            continuedAfterSwitch = true;
                            console.log(`  router model switched${tolerateSwitch ? ` (${flapping ? 'router flapping' : 'approved models'}, tolerated)` : ' before first edit'}: ${switchedModels.join(' → ')}; continuing`);
                        }
                    }
                    lastServedModel = servedModel;
                }
                const uses = (ev.message?.content || []).filter((c) => c.type === 'tool_use');
                for (const c of uses) {
                    console.log(`  ${c.name} ${JSON.stringify(c.input).slice(0, 110)}`);
                    if (c.name === 'Edit' || c.name === 'Write') {
                        edited = true;
                        if (firstEditTurn === null) firstEditTurn = toolTurns + 1;
                    }
                }
                if (uses.length && noEditByTurn && !edited && toolTurns + 1 > noEditByTurn && !capped && !noEdit && !stalled && !timedOut) {
                    noEdit = true;
                    console.log(`  ${noEditByTurn} tool calls with no edit; stopping`);
                    stop();
                }
                if (uses.length) {
                    toolTurns++;
                    if (guardEnabled && guardSettings && process.env.IMPS_PROGRESS_NUDGE !== '0' && !noEdit && !capped) {
                        const nudge = progressNudge({ toolTurns, edited, noEditByTurn, maxTurns, sent: progressSent, elapsedMs: Date.now() - t0, budgetMs: Number(minutes) * 60_000 });
                        if (nudge) writeStdin({ type: 'user', message: { role: 'user', content: nudge } });
                    }
                    if (maxTurns > 0 && toolTurns > maxTurns && !capped && !stalled && !timedOut) {
                        capped = true;
                        console.log(`  turn cap ${maxTurns} reached; stopping`);
                        stop();
                    }
                }
            } else if (guardEnabled && ev.type === 'user') {
                for (const c of ev.message?.content || []) {
                    if (c.type !== 'tool_result' || !c.is_error) continue;
                    const kind = errorKind(typeof c.content === 'string' ? c.content : JSON.stringify(c.content));
                    const nudge = repeatFailureGuard(kind, guardState);
                    if (nudge) {
                        // Advisory nudge: send as a user message with only the normalized kind
                        writeStdin({ type: 'user', message: { role: 'user', content: nudge } });
                    }
                }
            } else if (ev.type === 'result') {
                resultSeen = true;
                // Final result event: close stdin in streaming mode
                if (guardEnabled) closeStdin();
            }
        }
    });
    child.stderr.setEncoding('utf8'); // decode incrementally: a multibyte char can span chunks
    child.stderr.on('data', (d) => { stderrTail = appendTail(stderrTail, d); });
    const timer = setTimeout(() => { timedOut = !resultSeen; stop(); }, Number(minutes) * 60_000);
    const limits = watchdog || watchdogLimits();
    const watch = setInterval(() => {
        if (stalled || resultSeen || capped || noEdit || timedOut) return; // the first stop reason wins
        const v = stallVerdict({ now: Date.now(), startedAt: t0, firstReplyAt, lastEventAt, pendingTools, ...limits });
        if (!v) return;
        stalled = { ...v, at: Date.now() };
        console.log(`  router stall: ${v.kind === 'first-reply' ? 'no model reply' : 'no model event'} in ${v.sec}s; stopping`);
        stop();
    }, watchPollMs(limits));
    watch.unref?.();
    // `close`, not `exit`: stdout can still hold the final result event at exit.
    // spawn-failed means the process never started. An `error` after `spawn` (e.g. a failed
    // kill) must not discard the collected events: `close` still follows and ends the run.
    let spawnError = false;
    let started = false;
    child.once('spawn', () => {
        started = true;
        if (guardEnabled && !promptSent) {
            writeStdin({ type: 'user', message: { role: 'user', content: prompt } });
            promptSent = true;
        }
    });
    const code = await new Promise((done) => {
        child.once('error', (e) => {
            console.error(`${started ? 'child error' : 'spawn failed'}: ${e.message}`);
            if (!started) { spawnError = true; done(null); }
        });
        child.once('close', done);
    });
    clearTimeout(timer);
    clearInterval(watch);
    if (reap) { reap(); cleanupKilledRun(cwd); }
    await Promise.all([new Promise((done) => out.end(done)), cap.close()]);
    if (spawnError) return spawnFailed(t0);
    const metrics = { ...summarizeRun(events, { startedAt: t0, endedAt: Date.now() }), thinkCap: cap.stats };
    metrics.firstReplyMs = firstReplyAt === null ? null : firstReplyAt - t0;
    const kept = stderrForLedger(stderrTail);
    if (kept) metrics.stderrTail = kept;
    if (switchedModels && !continuedAfterSwitch) {
        metrics.end = 'model-switched';
        metrics.finalText = `Router changed serving models mid-run: ${switchedModels.join(' → ')}; aborted as infrastructure.`;
    }
    if (switchedModels) metrics.modelSwitch = switchedModels;
    if (continuedAfterSwitch) metrics.continuedAfterSwitch = true;
    if (tolerateSwitch && switchedModels) metrics.switchTolerated = true;
    // The watchdog only fires before any result (event order, not timestamps), so its verdict stands unless another
    // stop reason fired first or the router switched models. A result written while the CLI handles the SIGTERM,
    // success or not, does not hide the stall.
    if (stalled && !capped && !noEdit && metrics.end !== 'model-switched') {
        metrics.end = 'router-stall';
        metrics.watchdog = { kind: stalled.kind, sec: stalled.sec };
        metrics.finalText = `Router stall: ${stalled.kind === 'first-reply' ? 'no model reply' : 'no model event'} within ${stalled.sec}s; stopped by the watchdog.`;
    } else if (capped) metrics.end = 'killed-max-turns';
    else if (noEdit) metrics.end = 'no-edit-timeout';
    // The CLI may still write a result while it handles the kill; the limit is what ended the run.
    else if (timedOut && metrics.end !== 'model-switched') metrics.end = 'killed-timeout';
    else if (metrics.end === 'no-result') metrics.end = code == null ? 'killed-timeout' : `exit-${code}`;
    metrics.toolTurns = toolTurns;
    const noModel = noModelReason(metrics);
    if (noModel) metrics.noModelReason = noModel;
    metrics.firstEditTurn = firstEditTurn;
    if (noEdit) metrics.noEditTurns = noEditByTurn;
    if (!metrics.turns) metrics.turns = toolTurns;
    metrics.secPerTurn = toolTurns > 0 && metrics.durationMs ? Math.round(metrics.durationMs / toolTurns / 100) / 10 : null;
    return metrics;
}
