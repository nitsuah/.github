// Shared plumbing for imp.mjs and review.mjs: the ledger, git/process
// helpers, the clean environment and the headless `claude -p` launcher.
// Everything that talks to a model goes through runClaude, so both workers
// get the same guardrails (clean env, 9router only, no shell splitting).
import { applyRepoChecks } from './repo-checks.mjs';
import { applyGitLf } from './git-lf.mjs'; import { homeConfig } from './roles.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, appendFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { memorySection } from './memory.mjs';
import { scopeMap, scopeMapEnabled } from './scope-map.mjs';
import { effectiveMaxLines, effectiveMaxTestLines, parseBrief, briefRepoName, closesIssue, REPEAT_GUARD_KINDS, nmVolumes, inScopeChanged, isDeniedPath, foldChatStream } from './lib.mjs';
import { DEFAULTS } from './defaults.mjs';
import { machineModel } from './job-model.mjs';
import { HOME, rows, sleepSync } from './runner-ledger.mjs';
export { cleanEnv, readHomeConfig, claudeBinCandidates, resolveClaudeBin, gateShell, watchPollMs, PROMPT_ARG_MAX, promptNeedsStdin, runClaude } from './runner-claude.mjs';
export { HOME, LEDGER, rows, LOCK_STALE_MS, withLedgerLock, save, update, COMMIT_RECOVERY_CLAIM_TTL_MS, claimCommitRecovery, appendRow } from './runner-ledger.mjs';

export { chat } from './chat.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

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

export const originUrl = (dir) => git(dir, 'remote', 'get-url', 'origin').out;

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
export const machineName = () => resolveMachine(homeConfig(), process.env);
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
    const r = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...opts });
    const entry = {
        timestamp: new Date().toISOString(),
        command: `${bin} ${JSON.stringify(args)}`,
        exit: r.status,
        durationMs: Date.now() - start,
    };
    try { appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n'); } catch (_) {}
    return { code: r.status ?? 1, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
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
            if (git(wt, 'add', '--', `:(literal)${p}`).code) return { pass: false, reason: 'git add failed', paths };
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
        `- Non-test changes must stay under ${effectiveMaxLines(meta.maxLines)} changed lines; test files (\`tests/\`, \`*.test.*\`, \`*.spec.*\`) under ${effectiveMaxTestLines(meta.maxTestLines, meta.maxLines)}.${/^true$/i.test(String(meta.move || '')) ? ' To move code into a new module run \`node imps/split-move.mjs <file> <start-end> <newfile>\` (verbatim, checked); never retype a moved block.' : ''}`,
        (meta.test || meta.lint) && `- Run the tests and lint with exactly \`${RUNTEST}\` (no arguments, one command on its own). It runs this brief's test and lint commands for you. Never run the brief's docker/npm/npx commands yourself; they're denied. Give that Bash call a timeout of 600000. If it is moved to the background anyway, Read \`.imp/runtest.log\` in the worktree: while its first line is \`runtest: running (invocation ...)\` this run has not finished, so do other allowed work and Read it again; once the first line is \`runtest: done (invocation ...)\`, the rest of the file is this run's result. Never sleep or read temp files.`,
    ].filter(Boolean).join('\n');
    // Vault playbook (IMPS_VAULT_PROMPT) is for humans / RSI logging — never
    // injected into the worker prompt (token cost). See resolveVaultPrompt().
    // Per-repo memory (memory.mjs): recent outcomes, kit lessons and repo-local docs.
    // Never fatal: unreadable docs simply drop the section.
    let memory = '';
    try {
        memory = memorySection({ rows: rows(), repo: briefRepoName(meta.repo), kitDir: HERE, wt, vaultDir: process.env.IMPS_VAULT_DIR, promptPath: process.env.IMPS_VAULT_PROMPT });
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
export const MODEL_POOL = { prefer: [], fallback: [machineModel()] };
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
