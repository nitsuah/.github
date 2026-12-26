// The groomer runs a new brief's test once on the unchanged base before `imp:ready`, so a command that cannot pass is told to
// its author instead of spending an imp. It takes a free lane (one check at a time, no container of its own beyond that lane)
// and records the result for the preflight (base-red.mjs heldBase). Anything it cannot do is left to the preflight.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CHECKS_FILE, MAIN_RED, baseKey, baseTail, failingFiles, preflightProblem, readChecks } from '../base-red.mjs';
import { hardware, machineLanes } from '../capacity.mjs';
import { refDirName, targetCheckout } from '../checkout.mjs';
import { isPidAlive } from '../lib.mjs';

export const CHECK_MS = 3 * 60_000;
const LOCK = 'base-check.lock';
const LABEL = 'imps.basecheck=1';
const NOT_A_VERDICT = /Cannot connect to the Docker daemon|error during connect|Docker Desktop/i;

/** True while a check holds a lane; the dispatcher counts it as a running imp. A dead or long-stuck holder does not count. */
export function baseCheckBusy(home, { alive = isPidAlive, now = Date.now() } = {}) {
    const file = join(home, LOCK);
    try {
        return now - statSync(file).mtimeMs < 10 * 60_000 && alive(Number(readFileSync(file, 'utf8')));
    } catch { return false; }
}

/**
 * Runs `cmd` for at most `ms` through `shell` (imp-worktree briefShell, the way the gate does). Output goes to a file: a
 * docker client that outlives the shell cannot hold the call open.
 */
export function runCapped(cmd, { cwd, shell, ms }) {
    const dir = mkdtempSync(join(tmpdir(), 'imps-base-'));
    const out = join(dir, 'out').replaceAll('\\', '/');
    try {
        const p = shell(cwd, `( ${cmd} ) >"${out}" 2>&1`, ms);
        return { status: p.status, error: p.error, output: existsSync(out) ? readFileSync(out, 'utf8') : '' };
    } finally {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* a leftover client still has it open */ }
    }
}

const removeContainers = () => {
    const ids = String(spawnSync('docker', ['ps', '-aq', '--filter', `label=${LABEL}`], { encoding: 'utf8', windowsHide: true, timeout: 30_000 }).stdout || '').split(/\s+/).filter(Boolean);
    if (ids.length) spawnSync('docker', ['rm', '-f', ...ids], { windowsHide: true, timeout: 60_000 });
};

/**
 * check(briefText) -> why the brief must not be queued, or null (passes, no verdict, or skipped).
 * deps: home, codeRoot, git(dir, ...args) -> { code, out }, loadBrief(path, wt), kitSha(), machine, rows(), shell(cwd, cmd, ms).
 */
export function makeBaseCheck(deps) {
    const { home, codeRoot, git, loadBrief, kitSha, rows, config = {}, env = process.env, run = runCapped, hw = hardware, cleanup = removeContainers, machine = hostname() } = deps;
    return (briefText) => {
        if (env.IMPS_GROOM_BASE === '0' || env.IMPS_BASE_PREFLIGHT === '0' || config.groomBaseCheck === false) return null;
        const h = hw();
        const running = rows().filter((r) => !r.endedAt && r.machine === machine && isPidAlive(r.pid)).length;
        if (h.freeMb < 1500 || running >= machineLanes(config, h).base) return null;
        const lock = join(home, LOCK);
        if (baseCheckBusy(home)) return null;
        let dir, repoDir, wt;
        try {
            rmSync(lock, { force: true });
            writeFileSync(lock, String(process.pid), { flag: 'wx' });
        } catch { return null; }
        try {
            cleanup(); // a killed earlier check may have left its container
            dir = mkdtempSync(join(tmpdir(), 'imps-brief-'));
            const file = join(dir, 'brief.md');
            writeFileSync(file, briefText);
            const raw = briefText.match(/^repo:\s*(\S+)/m)?.[1], issue = Number(briefText.match(/^issue:\s*(\d+)/m)?.[1]);
            const target = targetCheckout(raw, { codeRoot, exists: existsSync, originOf: (d) => git(d, 'remote', 'get-url', 'origin').out });
            if (!issue || !target.checkedOut || git(target.path, 'fetch', '-q', 'origin').code) return null;
            const base = briefText.match(/^base:\s*(\S+)/m)?.[1] || git(target.path, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').out.replace(/^origin\//, '') || 'main';
            repoDir = target.path;
            wt = resolve(codeRoot, `${refDirName(raw)}-basecheck`);
            git(repoDir, 'worktree', 'remove', '--force', wt);
            if (git(repoDir, 'worktree', 'add', '-q', '--detach', wt, `origin/${base}`).code) return null;
            const bm = loadBrief(file, wt).meta;
            if (!bm.test || bm.mode === 'script') return null;
            const id = { repo: raw, issue, baseSha: git(wt, 'rev-parse', 'HEAD').out, kitSha: kitSha() };
            const key = baseKey(bm, wt);
            const seen = readChecks(home);
            let baseTest = seen.findLast((c) => c.repo === id.repo && c.issue === issue && c.baseSha === id.baseSha && c.kitSha === id.kitSha && c.baseTest.key === key)?.baseTest;
            if (!baseTest) {
                const t0 = Date.now();
                // Its own dependency volume: an imp of the same repo may be running `npm ci` in the shared one.
                const cmd = bm.test.replaceAll('docker run ', `docker run --label ${LABEL} `).replace(/imp-nm-([\w.-]+):/g, 'imp-nm-$1-basecheck:');
                const p = run(cmd, { cwd: wt, shell: deps.shell, ms: CHECK_MS });
                if (p.error || !Number.isInteger(p.status) || p.status === 137 || NOT_A_VERDICT.test(p.output)) return null;
                const exists = (f) => existsSync(join(wt, f));
                const broken = preflightProblem(p.status, p.output, bm, exists);
                baseTest = { key, exit: p.status, ms: Date.now() - t0, ...(broken ? { broken } : {}), tail: baseTail(p.output), files: failingFiles(p.output, bm.allow, exists) };
                const metrics = broken ? { end: broken.startsWith(MAIN_RED) ? 'main-red' : 'brief-broken', isError: true, turns: 0, toolTurns: 0, toolErrors: 0, tools: {}, served: [], finalText: broken } : null;
                const kept = [...seen.slice(-199), { ...id, check: true, at: new Date().toISOString(), baseTest, metrics }];
                writeFileSync(join(home, CHECKS_FILE), kept.map((c) => JSON.stringify(c)).join('\n') + '\n');
            }
            // A red default branch is not the brief's fault: it is queued, and the run reports it as before.
            if (!baseTest.broken || baseTest.broken.startsWith(MAIN_RED)) return null;
            const named = baseTest.files.length ? ` Failing test files: ${baseTest.files.map((f) => `\`${f}\``).join(', ')}.` : '';
            return `base check (exit ${baseTest.exit}): ${baseTest.broken}.${named}`;
        } catch (e) {
            console.log(`base check skipped: ${String(e.message).slice(0, 160)}`);
            return null;
        } finally {
            cleanup();
            if (wt) git(repoDir, 'worktree', 'remove', '--force', wt);
            if (dir) rmSync(dir, { recursive: true, force: true });
            rmSync(lock, { force: true });
        }
    };
}

/** The check wired to this runner's ledger, checkouts and shell. */
export async function runnerBaseCheck(config = {}) {
    const r = await import('../runner.mjs');
    const { briefShell } = await import('../imp-worktree.mjs');
    return makeBaseCheck({ home: r.HOME, codeRoot: r.CODE, git: r.git, loadBrief: r.loadBrief, kitSha: r.kitSha, machine: r.machineName(), rows: r.rows, shell: briefShell, config });
}
