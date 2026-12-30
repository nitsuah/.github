// What a run stopped by a limit leaves behind: processes the CLI started, containers that mount its worktree (killing the
// docker client does not stop them; they hold the repo's node_modules volume) and a half-made git index lock.
// Everything fails open: cleanup must never change a run's result.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

const exec = (bin, args, opts = {}) => spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, timeout: 30_000, ...opts });
const base = (p) => String(p).split(/[\\/]/).filter(Boolean).at(-1) || '';
// Only a run's own worktree (`<repo>-imp_<id>`): never a main checkout, whose containers may be someone's.
export const isRunWorktree = (wt) => /-imp_\w/.test(base(wt));

/** Every process below `pid` (POSIX; Windows kills the tree with taskkill instead). */
export function descendants(pid, run = exec) {
    const r = run('ps', ['-A', '-o', 'pid=,ppid=']);
    const rows = String(r.stdout || '').split('\n').map((l) => l.trim().split(/\s+/).map(Number));
    const found = [];
    for (let queue = [pid]; queue.length;) {
        const parent = queue.shift();
        for (const [child, ppid] of rows) if (ppid === parent && child > 1 && !found.includes(child)) { found.push(child); queue.push(child); }
    }
    return found;
}

/** Stops `child` and everything it started. Returns a function that kills whatever is still alive. */
export function stopTree(child, { run = exec, platform = process.platform, graceMs = 15_000, kill = process.kill.bind(process) } = {}) {
    if (platform === 'win32') {
        if (child.pid) run('taskkill', ['/F', '/T', '/PID', String(child.pid)]);
        child.kill('SIGTERM');
        return () => {};
    }
    const below = child.pid ? descendants(child.pid, run) : [];
    child.kill('SIGTERM');
    const finish = () => {
        clearTimeout(timer);
        for (const pid of below) { try { kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    };
    // A child that ignores SIGTERM, or a grandchild holding its pipes, would keep the run open for ever.
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(); }, graceMs);
    timer.unref?.();
    return finish;
}

/** Removes containers that mount one of these run worktrees; returns their ids. */
export function removeRunContainers(worktrees = [], run = exec) {
    const names = new Set([worktrees].flat().filter((w) => w && isRunWorktree(w)).map(base));
    if (!names.size) return [];
    const ids = String(run('docker', ['ps', '-aq']).stdout || '').split(/\s+/).filter(Boolean);
    if (!ids.length) return [];
    const mine = String(run('docker', ['inspect', '--format', '{{.Id}}|{{range .Mounts}}{{.Source}}|{{end}}', ...ids]).stdout || '')
        .split(/\r?\n/).filter(Boolean).map((l) => l.split('|'))
        .filter(([, ...sources]) => sources.some((s) => s.split(/[\\/]/).some((part) => names.has(part))))
        .map(([id]) => id);
    if (mine.length) run('docker', ['rm', '-f', ...mine], { timeout: 60_000 });
    return mine;
}

/** After a killed run: its containers, then the index lock a killed `git commit` leaves (it fails every later commit). */
export function cleanupKilledRun(wt, run = exec) {
    if (!wt || !isRunWorktree(wt)) return;
    removeRunContainers([wt], run);
    const dir = run('git', ['-C', wt, 'rev-parse', '--absolute-git-dir']);
    const gitDir = dir.status === 0 ? String(dir.stdout).trim() : '';
    if (gitDir) { try { rmSync(join(gitDir, 'index.lock'), { force: true }); } catch { /* left for a human */ } }
}
