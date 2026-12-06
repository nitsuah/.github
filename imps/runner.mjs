// Shared plumbing for imp.mjs and review.mjs: the ledger, git/process
// helpers, the clean environment and the headless `claude -p` launcher.
// Everything that talks to a model goes through runClaude, so both workers
// get the same guardrails (clean env, 9router only, no shell splitting).
import { pinnedModelEnv } from './model-pin.mjs';
import { applyRepoChecks } from './repo-checks.mjs';
import { applyGitLf } from './git-lf.mjs';
import { writeGuardSettings } from './write-guard.mjs';
import { approvedSwap, expectedFamilies, modelSwitched, shouldAbortModelSwitch, switchFlapping } from './served-model.mjs';
import { watchdogLimits, stallVerdict, appendTail, stderrForLedger, noModelReason } from './stall.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, createWriteStream, renameSync, appendFileSync, openSync, closeSync, unlinkSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { memorySection } from './memory.mjs';
import { scopeMap, scopeMapEnabled } from './scope-map.mjs';
import { summarizeRun, effectiveMaxLines, effectiveMaxTestLines, parseBrief, briefRepoName, closesIssue, resolveRouter, errorKind, repeatFailureGuard, REPEAT_GUARD_KINDS, progressNudge, nmVolumes, inScopeChanged, isDeniedPath, writeStreamJsonMessage, isPidAlive, foldChatStream } from './lib.mjs';
import { DEFAULTS } from './defaults.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export const HOME = process.env.IMPS_HOME || join(homedir(), '.imps');
export const LEDGER = join(HOME, 'runs.jsonl');
export const CODE = process.env.IMPS_CODE || join(homedir(), 'code');
mkdirSync(join(HOME, 'runs'), { recursive: true });

/**
 * Resolve the optional vault playbook path (stash agent/prompts/IMPS.md).
 * Honor order: IMPS_VAULT_PROMPT env → config.vaultPrompt / vault_prompt
 * (absolute, or relative to HOME/CODE). Returns null if unset/missing.
 * Stash wrappers set IMPS_VAULT_PROMPT from imps-config.yml `vault_prompt`.
 */
export function resolveVaultPrompt(config = {}, env = process.env) {
    const candidates = [];
    if (env.IMPS_VAULT_PROMPT) candidates.push(env.IMPS_VAULT_PROMPT);
    const fromCfg = config.vaultPrompt || config.vault_prompt;
    if (fromCfg) {
        candidates.push(fromCfg);
        if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(fromCfg)) {
            candidates.push(join(CODE, fromCfg));
            candidates.push(join(HOME, fromCfg));
        }
    }
    for (const p of candidates) {
        if (p && existsSync(p)) return p;
    }
    return null;
}

/**
 * Resolve the optional Stash Obsidian vault root. Prefer an explicit agent/
 * directory; otherwise derive it from the configured IMPS_VAULT_PROMPT path.
 * Only the public-safe repos/<repo>.md hubs are read by memory.mjs.
 */
export function resolveVaultRoot(config = {}, env = process.env) {
    const explicit = (env.IMPS_VAULT_DIR || config.vaultDir || config.vault_dir || '').trim();
    if (explicit && existsSync(join(explicit, 'repos'))) return explicit;
    const prompt = resolveVaultPrompt(config, env);
    if (!prompt) return null;
    const root = dirname(dirname(prompt));
    return existsSync(join(root, 'repos')) ? root : null;
}

export const originUrl = (dir) => git(dir, 'remote', 'get-url', 'origin').out;

// ── ledger ────────────────────────────────────────────────────────────────
export const rows = () => (existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);

// ── provenance ────────────────────────────────────────────────────────────
// Which kit commit and which machine produced a run. Every ledger row and
// dispatch cycle carries these, so "this behaved differently" can be answered
// without guessing which machine was running what (#61).
export const kitSha = () => {
    try {
        return spawnSync('git', ['-C', HERE, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', windowsHide: true }).stdout.trim() || null;
    } catch {
        return null;
    }
};
// Resolve machine name once, shared across all four record types:
// heartbeat issues, claim comments, ledger rows, dispatch events.
// Falls back to hostname if IMPS_MACHINE and config.machine are both unset.
export function resolveMachine(config = {}, env = process.env) {
    return (env.IMPS_MACHINE || '').trim() || config.machine || hostname();
}
export const machineName = () => resolveMachine({}, process.env);
// How many edit-less tool calls a run may make: env, then ~/.imps/config.json, then defaults.
export function resolveNoEditTurns(config = {}, env = process.env) {
    // An empty string is "unset", not 0 (Number('') is 0); only an explicit 0 disables.
    const set = (v) => (v == null || String(v).trim() === '' ? undefined : v);
    const n = Number(set(env.IMPS_NO_EDIT_TURNS) ?? set(config.noEditTurns) ?? DEFAULTS.noEditTurns);
    return Number.isInteger(n) && n >= 0 ? n : DEFAULTS.noEditTurns;
}
// How many tool-call turns an imp may use: config, then defaults; 0 disables.
export function resolveMaxTurns(config = {}) {
    const set = (v) => (v == null || typeof v === 'boolean' || String(v).trim() === '' ? undefined : v);
    const n = Number(set(config.maxTurns) ?? DEFAULTS.maxTurns);
    return Number.isInteger(n) && n >= 0 ? n : DEFAULTS.maxTurns;
}
// Check if the kit repo has uncommitted changes (used for provenance in ledger rows).
export function isGitDirty(path) {
    try {
        const r = spawnSync('git', ['-C', path, 'status', '--porcelain'], { encoding: 'utf8', windowsHide: true });
        return r.status === 0 && r.stdout.trim().length > 0;
    } catch {
        return false;
    }
}
// A cross-process lock around every ledger write. update() reads the whole file, patches one row and renames a
// temp file over it, while imp.mjs appends a row when a run starts: an append that landed between the read and
// the rename used to be lost. An exclusive lock file (O_EXCL) serialises them. A lock is broken ONLY by age:
// nobody holds it for more than milliseconds, and checking the owner pid first is a check-then-delete race (the
// owner can finish and a new holder take the lock between the check and the unlink, which then deletes a live
// lock and lets two writers in). A crashed holder therefore costs at most LOCK_STALE_MS. IMPS_LEDGER_LOCK=0
// turns the lock off.
const LOCK = `${LEDGER}.lock`;
export const LOCK_STALE_MS = 10_000;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let lockDepth = 0;
export function withLedgerLock(fn, { timeoutMs = 15_000 } = {}) {
    if (process.env.IMPS_LEDGER_LOCK === '0' || lockDepth > 0) return fn(); // reentrant: update() -> save()
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            const fd = openSync(LOCK, 'wx');
            writeFileSync(fd, String(process.pid));
            closeSync(fd);
            break;
        } catch (e) {
            // Windows reports EPERM/EACCES (not EEXIST) while another process's delete of the lock is still pending.
            if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
            let age = 0;
            try {
                age = Date.now() - statSync(LOCK).mtimeMs;
            } catch (er) {
                // Vanished between our failed create and this stat: retry the create at once. Never unlink here: a new
                // holder may already have made a fresh lock at the same path, and deleting it lets two writers in.
                if (er.code === 'ENOENT') continue;
            }
            if (age > LOCK_STALE_MS) { try { unlinkSync(LOCK); } catch { /* someone else broke it first */ } continue; }
            if (Date.now() > deadline) throw new Error(`ledger lock busy for ${timeoutMs} ms (${LOCK})`);
            sleepSync(15 + Math.floor(Math.random() * 25));
        }
    }
    lockDepth++;
    try {
        return fn();
    } finally {
        lockDepth--;
        try { unlinkSync(LOCK); } catch { /* already gone */ }
    }
}
// Atomic: a crash mid-write must not truncate the run history.
export const save = (all) => withLedgerLock(() => {
    const tmp = `${LEDGER}.${process.pid}.tmp`;
    writeFileSync(tmp, all.map((r) => JSON.stringify(r)).join('\n') + '\n');
    // Windows can refuse the rename for a moment while another process (a viewer, an indexer) has the file open.
    for (let attempt = 0; ; attempt++) {
        try {
            renameSync(tmp, LEDGER);
            return;
        } catch (e) {
            if (attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
            sleepSync(25 * (attempt + 1));
        }
    }
});
export function update(id, patch) {
    return withLedgerLock(() => {
        const all = rows();
        const r = all.find((x) => x.id === id);
        if (!r) throw new Error(`no run ${id} in ${LEDGER}`);
        Object.assign(r, typeof patch === 'function' ? patch(r) : patch);
        save(all);
        return r;
    });
}

export const COMMIT_RECOVERY_CLAIM_TTL_MS = 10 * 60_000;

// Claim a run's one-shot commit recovery atomically through the ledger lock.
// A live, fresh claim blocks a second gate process; stale claims may be recovered.
export function claimCommitRecovery(id, now = Date.now()) {
    let claimed = false;
    const claimedAt = new Date(now).toISOString();
    const row = update(id, (current) => {
        const existing = current.commitRecovery;
        const at = Date.parse(existing?.claimedAt || '');
        const fresh = Number.isFinite(at) && now - at < COMMIT_RECOVERY_CLAIM_TTL_MS;
        const holderAlive = existing?.pid ? isPidAlive(Number(existing.pid)) : fresh;
        if (existing?.inProgress && fresh && holderAlive) return {};
        if (existing?.attempted && !existing.inProgress) return {};
        claimed = true;
        return {
            outcome: null,
            commitRecovery: {
                attempted: true,
                pass: null,
                inProgress: true,
                claimedAt,
                pid: process.pid,
            },
        };
    });
    return { claimed, row, claimedAt: claimed ? claimedAt : null };
}
/** Append one run row under the same lock update() takes. */
export const appendRow = (row) => withLedgerLock(() => appendFileSync(LEDGER, JSON.stringify(row) + '\n'));

// ── processes ─────────────────────────────────────────────────────────────
const LOG_FILE = join(HOME, 'logs', 'tool-errors.log');
mkdirSync(dirname(LOG_FILE), { recursive: true });
const RISK_COLORS = { low: '0e8a16', medium: 'fbca04', high: 'b60205' };

/** Create the `risk:<level>` label if the repo lacks it, and return its name. */
export function ensureRiskLabel(slug, level) {
    const name = `risk:${level}`;
    sh('gh', ['label', 'create', name, '-R', slug, '-c', RISK_COLORS[level], '-d', 'Risk class, set from the changed paths (imps/STANDARD.md)', '--force']);
    return name;
}

/** Put exactly one `risk:*` label on a PR. */
export function applyRiskLabel(url, slug, level) {
    // Add before removing: if the add fails, the old label stays rather than leaving none.
    const added = sh('gh', ['pr', 'edit', url, '--add-label', ensureRiskLabel(slug, level)]);
    if (added.code) return added;
    for (const other of Object.keys(RISK_COLORS).filter((l) => l !== level))
        sh('gh', ['pr', 'edit', url, '--remove-label', `risk:${other}`]);
    return added;
}

export const sh = (bin, args, opts = {}) => {
    const start = Date.now();
    const r = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, ...opts });
    const entry = {
        timestamp: new Date().toISOString(),
        command: `${bin} ${JSON.stringify(args)}`,
        exit: r.status,
        durationMs: Date.now() - start,
    };
    try { appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n'); } catch (_) {}
    return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
};
export const git = (wt, ...args) => sh('git', ['-C', wt, ...args]);

applyGitLf();

export const RUNNER_COMMIT_TRAILER = 'Co-Authored-By: 9router imp <noreply@anthropic.com>';

/** The pre-commit hooks that failed, by name only: ` (hook: mypy (python))`, or '' when the output names none. */
export const failedHooks = (out = '') => {
    const names = [...String(out).matchAll(/^(.{1,60}?)\.{3,}\s*Failed\s*$/gm)].map((m) => m[1].trim());
    return names.length ? ` (hook: ${names.slice(0, 4).join(', ')})` : '';
};

/**
 * Commit an imp's uncommitted work for it, deterministically (#256). Models that stop with edits in the
 * tree (Nemotron: commit-recovery-failed, vigil#437) lose the run even when the work is right, and a
 * second model prompt to commit is as fallible as the first. Stages exactly the changed paths inside the
 * brief's `allow:` list that the gate would not deny anyway, and makes one commit with the imp trailer.
 * Returns { pass, reason, paths }; pass only when the tree is clean afterwards (any leftover change, such as
 * an allowed-but-denied lockfile edit, fails it so the model recovery path still runs).
 */
export function autoCommitScoped(wt, allow = [], issue = '') {
    const status = spawnSync('git', ['-C', wt, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8', windowsHide: true });
    if (status.status !== 0) return { pass: false, reason: 'git status failed', paths: [] };
    const paths = inScopeChanged(String(status.stdout || '').trimEnd(), allow).filter((p) => !isDeniedPath(p));
    if (!paths.length) return { pass: false, reason: 'no in-scope changed path to commit', paths };
    const subject = `imp: work for #${issue} (runner commit)`;
    // A pre-commit hook that tidies a file aborts the commit and expects another one with the tidied file: kryptos lost
    // 12 runs to this. The hook is never skipped, so one that still fails ends the attempt, and its name is the reason.
    for (let attempt = 1; ; attempt++) {
        for (const p of paths) {
            if (git(wt, 'add', '--', p).code) return { pass: false, reason: 'git add failed', paths };
        }
        const c = git(wt, 'commit', '-q', '-m', [subject, '', RUNNER_COMMIT_TRAILER].join(String.fromCharCode(10)));
        if (!c.code) break;
        const tidied = git(wt, 'diff', '--name-only', '--', ...paths).out;
        if (attempt >= 3 || !tidied) return { pass: false, reason: `git commit failed${failedHooks(`${c.out}\n${c.err}`)}`, paths };
    }
    const after = spawnSync('git', ['-C', wt, 'status', '--porcelain'], { encoding: 'utf8', windowsHide: true });
    if (String(after.stdout || '').trim()) return { pass: false, reason: 'worktree not clean after the runner commit', paths };
    return { pass: true, reason: null, paths };
}

// Everything prGuard needs about one issue: its state, every imp/<n>-* PR, and
// merged PRs whose body closes it. Throws when a lookup fails (fail closed).
export function lookupIssueGuard(slug, issue) {
    const view = sh('gh', ['issue', 'view', String(issue), '-R', slug, '--json', 'state']);
    const list = sh('gh', ['pr', 'list', '-R', slug, '--state', 'all', '--search', `head:imp/${issue}-`, '--json', 'number,state,headRefName,mergedAt']);
    const body = sh('gh', ['pr', 'list', '-R', slug, '--state', 'merged', '--search', `#${issue} in:body`, '--json', 'number,body']);
    if (view.code !== 0 || list.code !== 0 || body.code !== 0) throw new Error(`cannot look up #${issue}: ${view.err || list.err || body.err}`);
    return {
        issueState: JSON.parse(view.out || '{}').state,
        prs: JSON.parse(list.out || '[]'),
        mergedPrs: JSON.parse(body.out || '[]').filter((p) => closesIssue(p.body, issue, slug)),
    };
}

export function cleanEnv(src = process.env, settings) {
    const keep = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'HOME',
        'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'ProgramFiles', 'ProgramData', 'HOMEDRIVE', 'HOMEPATH', 'DOCKER_HOST', 'IMPS_HOME'];
    const env = Object.fromEntries(keep.filter((k) => src[k]).map((k) => [k, src[k]]));
    applyGitLf(env, src); // built here, not copied: half of someone else's GIT_CONFIG_* set breaks every git command
    // Nothing from the dispatching session leaks in: no Claude/GitHub tokens.
    // Only the resolved router URL/key are passed (env first, settings.json fallback).
    const { baseUrl, key } = resolveRouter({ env: src, settings });
    env.ANTHROPIC_BASE_URL = baseUrl;
    if (key) env.ANTHROPIC_API_KEY = key;
    return env;
}

// One headless `claude -p` run. Streams the transcript to `transcript`,
// prints tool calls, enforces the wall-clock limit, and returns the summary.
// Never useful to a worker, and each is a way out of the worktree.
const ALWAYS_DENY = ['PowerShell', 'WebFetch', 'WebSearch', 'Task', 'Skill', 'NotebookEdit', 'Monitor', 'CronCreate', 'ScheduleWakeup', 'SendMessage', 'PushNotification'];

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
function spawnFailed(t0) {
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
    const t0 = Date.now();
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
        child = spawn(bin, args, { cwd, env: pinnedModelEnv(env || cleanEnv(), model), stdio, windowsHide: true });
    } catch (e) { // e.g. an env value with a NUL byte throws synchronously: close the transcript, report like a failed spawn
        console.error(`spawn failed: ${e.message}`);
        await new Promise((done) => out.end(done));
        return spawnFailed(t0);
    }
    let buf = '';
    let toolTurns = 0;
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
                            child.kill('SIGTERM');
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
                if (uses.length && noEditByTurn && !edited && toolTurns + 1 > noEditByTurn && !capped && !noEdit && !stalled) {
                    noEdit = true;
                    console.log(`  ${noEditByTurn} tool calls with no edit; stopping`);
                    child.kill('SIGTERM');
                }
                if (uses.length) {
                    toolTurns++;
                    if (guardEnabled && guardSettings && process.env.IMPS_PROGRESS_NUDGE !== '0' && !noEdit && !capped) {
                        const nudge = progressNudge({ toolTurns, edited, noEditByTurn, maxTurns, sent: progressSent, elapsedMs: Date.now() - t0, budgetMs: Number(minutes) * 60_000 });
                        if (nudge) writeStdin({ type: 'user', message: { role: 'user', content: nudge } });
                    }
                    if (maxTurns > 0 && toolTurns > maxTurns && !capped && !stalled) {
                        capped = true;
                        console.log(`  turn cap ${maxTurns} reached; stopping`);
                        child.kill('SIGTERM');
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
    const timer = setTimeout(() => child.kill('SIGTERM'), Number(minutes) * 60_000);
    const limits = watchdog || watchdogLimits();
    const watch = setInterval(() => {
        if (stalled || resultSeen || capped || noEdit) return; // the first stop reason wins
        const v = stallVerdict({ now: Date.now(), startedAt: t0, firstReplyAt, lastEventAt, pendingTools, ...limits });
        if (!v) return;
        stalled = { ...v, at: Date.now() };
        console.log(`  router stall: ${v.kind === 'first-reply' ? 'no model reply' : 'no model event'} in ${v.sec}s; stopping`);
        child.kill('SIGTERM');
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
    await new Promise((done) => out.end(done));
    if (spawnError) return spawnFailed(t0);
    const metrics = summarizeRun(events, { startedAt: t0, endedAt: Date.now() });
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

// One plain chat completion through 9router (OpenAI format): no agent loop, no tools, no
// 30k-token session resent every turn. For read-only work whose whole input fits in one prompt
// (reviews). Returns the same shape the review path reads from runClaude.
export async function chat({ prompt, model = 'MAX', maxTokens = 6000, minutes = 6, stream = false, effort = null }) {
    const env = cleanEnv();
    const t0 = Date.now();
    try {
        const res = await fetch(`${env.ANTHROPIC_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.ANTHROPIC_API_KEY}` },
            body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens, stream, ...(effort ? { reasoning_effort: effort } : {}), ...(stream ? { stream_options: { include_usage: true } } : {}) }),
            signal: AbortSignal.timeout(Number(minutes) * 60_000),
        });
        // Streaming: headers arrive at once, so Node's 300 s headers timeout cannot kill a long completion
        // (a 60 KB bugbot review took over 5 min and ended "fetch failed", 2026-11-21).
        if (stream && res.ok && res.body) {
            let state = {};
            let rest = '';
            const decoder = new TextDecoder();
            for await (const chunk of res.body) ({ state, rest } = foldChatStream(state, rest + decoder.decode(chunk, { stream: true })));
            ({ state } = foldChatStream(state, `${rest}\n`));
            const u = state.usage || {};
            return {
                end: state.finish === 'length' ? 'length' : 'success',
                finalText: state.content || '',
                served: state.model ? [state.model] : [], turns: 1, toolErrors: 0, durationMs: Date.now() - t0,
                tokens: { input: u.prompt_tokens || 0, output: u.completion_tokens || 0, cacheRead: u.prompt_tokens_details?.cached_tokens || 0, cacheWrite: 0 },
            };
        }
        const body = await res.json().catch(() => ({}));
        if (!res.ok) return { end: `http-${res.status}`, finalText: '', served: [], turns: 1, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, durationMs: Date.now() - t0, toolErrors: 0 };
        const u = body.usage || {};
        return {
            end: body.choices?.[0]?.finish_reason === 'length' ? 'length' : 'success',
            finalText: body.choices?.[0]?.message?.content || '',
            served: body.model ? [body.model] : [], turns: 1, toolErrors: 0, durationMs: Date.now() - t0,
            tokens: { input: u.prompt_tokens || 0, output: u.completion_tokens || 0, cacheRead: u.prompt_tokens_details?.cached_tokens || 0, cacheWrite: 0 },
        };
    } catch (e) {
        return { end: 'chat-error', error: e.message, finalText: '', served: [], turns: 1, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, durationMs: Date.now() - t0, toolErrors: 0 };
    }
}

// ── brief ─────────────────────────────────────────────────────────────────
// Every brief gets PREAMBLE.md (the shared, RSI-maintained rules) in front.
// The hash of the combined prompt ties each outcome to a prompt version.
// Bounded wait until no running container mounts the brief's `imp-nm-*` volume, so this step's `npm ci` cannot
// race another (npm ENOTEMPTY, exit 217). Fail-open without docker. Returns ms waited. Kill switch: IMPS_VOLUME_WAIT=0.
export function waitForFreeVolumes(cmd, { maxMs = 300_000, pollMs = 5_000, ps = dockerPsVolume, sleep = sleepSync, log = console.log } = {}) {
    if (process.env.IMPS_VOLUME_WAIT === '0') return 0;
    const vols = nmVolumes(cmd);
    let waited = 0;
    for (const v of vols) {
        let noted = false;
        while (waited < maxMs) {
            const busy = ps(v);
            if (!busy) break;
            if (!noted) { log(`waiting for ${busy} running container(s) on volume ${v} to finish (npm ENOTEMPTY guard)`); noted = true; }
            sleep(pollMs);
            waited += pollMs;
        }
    }
    return waited;
}
function dockerPsVolume(volume) {
    const r = spawnSync('docker', ['ps', '-q', '--filter', `volume=${volume}`], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    if (r.status !== 0 || r.error) return 0;
    return String(r.stdout || '').split(/\r?\n/).filter(Boolean).length;
}

export function loadBrief(path, wt) {
    const { meta, body } = parseBrief(readFileSync(path, 'utf8'));
    const preamble = readFileSync(join(HERE, 'PREAMBLE.md'), 'utf8');
    const fill = (s) => s.replaceAll('{wt}', wt.replaceAll('\\', '/')).replaceAll('{issue}', meta.issue || '').replaceAll('{runtest}', RUNTEST);
    // The gate's scope and size limits go in the prompt too, so the imp knows them.
    const limits = [
        meta.allow && `- You may only change files under: ${meta.allow}. Anything else fails the gate.`,
        `- Non-test changes must stay under ${effectiveMaxLines(meta.maxLines)} changed lines; test files (\`tests/\`, \`*.test.*\`, \`*.spec.*\`) under ${effectiveMaxTestLines(meta.maxTestLines, meta.maxLines)}.`,
        (meta.test || meta.lint) && `- Run the tests and lint with exactly \`${RUNTEST}\` (no arguments, one command on its own). It runs this brief's test and lint commands for you. Never run the brief's docker/npm/npx commands yourself; they're denied.`,
    ].filter(Boolean).join('\n');
    // Vault playbook (IMPS_VAULT_PROMPT) is for humans / RSI logging — never
    // injected into the worker prompt (token cost). See resolveVaultPrompt().
    // Per-repo memory (memory.mjs): this machine's recent failures in the repo,
    // the kit's curated lessons for it, and a digest of the repo's agent docs.
    // Never fatal: a broken ledger line or unreadable doc just drops the section.
    let memory = '';
    try {
        memory = memorySection({ rows: rows(), repo: briefRepoName(meta.repo), kitDir: HERE, wt, vaultDir: resolveVaultRoot() });
    } catch { memory = ''; }
    // Scope map (scope-map.mjs): each allow: file's size and symbol outline, brief-named symbols starred. Never fatal.
    let map = '';
    try { if (scopeMapEnabled()) map = scopeMap(wt, fill(meta.allow || ''), body).text || ''; } catch { map = ''; }
    const prompt = fill(`${preamble}\n\n## Gate limits for this run\n${limits}\n\n${map ? `${map}\n\n` : ''}${memory ? `${memory}\n\n` : ''}---\n\n${body}`);
    const hash = createHash('sha1').update(prompt.replaceAll(wt.replaceAll('\\', '/'), '{wt}')).digest('hex');
    return { meta: applyRepoChecks(Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, fill(v)])), wt), prompt, hash };
}


// The one test command imps may run (no arguments; runtest.mjs runs the
// brief's test and lint). Forward slashes so the permission rule and the
// command the model types are the same string.
export const RUNTEST = `node ${join(HERE, 'runtest.mjs').split('\\').join('/')}`;

// ── model pool ────────────────────────────────────────────────────────────
// Which models a run may use. `prefer` orders the free combos 9router rotates
// through; `fallback` is the paid floor.
//
// Quota is machine state, not code: it lives in IMPS_HOME, because the runner
// checkout is hard-reset to origin/main before every cycle. Keeping it in the
// checkout meant a reset (a) wiped the counter back to its committed value and
// (b) dirty-tree'd the checkout so update.ps1/setup.ps1 refused to run at all
// (#59). One counter per machine also matches what it measures — this
// machine's spend — and a per-machine home is what a second machine gets.
export const MODEL_POOL = { prefer: [], fallback: ['MAX'] };
const QUOTA = join(HOME, 'model_quota.json');

// Counters refill on a rolling window. Without one, a counter that can finally
// persist would run to 0 and stop the fleet permanently with no way back.
const QUOTA_WINDOW_MS = DEFAULTS.quotaWindowMs;
const QUOTA_DEFAULT = DEFAULTS.quotaPerWindow;
const windowStart = (now) => Math.floor(now / QUOTA_WINDOW_MS) * QUOTA_WINDOW_MS;

const readQuota = () => {
    try {
        const content = readFileSync(QUOTA, 'utf8');
        const parsed = JSON.parse(content);
        // Reject non-plain-object roots (null, array, primitive) — damaged quota
        // state must not silently reset the spend limit.
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('model_quota.json root is not a plain object');
        }
        return parsed;
    } catch (e) {
        // Missing file is normal on a fresh machine — return empty quota.
        if (e.code === 'ENOENT') return {};
        // Propagate other errors so the caller fails closed instead of treating
        // invalid state as unused quota.
        throw new Error(`invalid model_quota.json: ${e.message}`);
    }
};

// { model: { used, window } } — a stale window counts as unused.
// Legacy: model_quota.json once stored plain numbers (remaining quota).
// Convert them so existing files don't reset the counter.
const counter = (raw, model, now) => {
    const c = raw[model];
    if (typeof c === 'number') {
        // Legacy numeric value = remaining quota in that window.
        // Convert to consumed: used = DEFAULT - remaining.
        return { used: Math.max(0, QUOTA_DEFAULT - c), window: windowStart(now) };
    }
    if (!c || c.window !== windowStart(now)) return { used: 0, window: windowStart(now) };
    return { used: c.used || 0, window: c.window };
};

// Returns null when every model in the order is out of quota: the caller must
// stop rather than silently spend past the limit. Throws on invalid quota state
// so a damaged quota file cannot reset the spend limit.
export function pickModel(pool = MODEL_POOL, strategy = 'fallback', now = Date.now()) {
    const order = strategy === 'prefer' ? [...pool.prefer, ...pool.fallback] : [...pool.fallback, ...pool.prefer];
    const raw = readQuota();
    return order.find((m) => counter(raw, m, now).used < QUOTA_DEFAULT) || null;
}

// Reserve quota atomically: pick + decrement as one operation so concurrent
// runs cannot both see the same available slot and both execute (#64).
// Uses a retry loop with verification to handle concurrent callers.
export function reserveQuota(pool = MODEL_POOL, strategy = 'fallback', now = Date.now()) {
    const order = strategy === 'prefer' ? [...pool.prefer, ...pool.fallback] : [...pool.fallback, ...pool.prefer];

    for (let attempt = 0; attempt < 5; attempt++) {
        const raw = readQuota();
        const model = order.find((m) => counter(raw, m, now).used < QUOTA_DEFAULT);
        if (!model) return null;
        const c = counter(raw, model, now);
        const expectedUsed = c.used;
        raw[model] = { used: Math.min(QUOTA_DEFAULT, c.used + 1), window: c.window };
        mkdirSync(HOME, { recursive: true });
        const tmp = `${QUOTA}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n');
        renameSync(tmp, QUOTA);

        // Verify the write wasn't stomped by another process
        const verify = readQuota();
        if (verify[model]?.used === expectedUsed + 1 && verify[model]?.window === c.window) {
            return model;
        }
        // Another process modified the file; retry
    }
    // Too many retries — treat as quota exhausted to avoid live lock
    return null;
}

export function decrementQuota(model, now = Date.now()) {
    const raw = readQuota();
    const c = counter(raw, model, now);
    raw[model] = { used: Math.min(QUOTA_DEFAULT, c.used + 1), window: c.window };
    mkdirSync(HOME, { recursive: true });
    const tmp = `${QUOTA}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n');
    renameSync(tmp, QUOTA);
}

// What an imp may do in its worktree: edit, read-only and commit git, and
// RUNTEST. Never a general docker/npm/node permission (they could mount
// ~/.ssh or the Docker socket), and nothing that pushes.
export const IMP_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git add:*)',
    'Bash(git commit:*)', 'Bash(git log:*)', 'Bash(git checkout -- :*)', `Bash(${RUNTEST})`];
