// What a run stopped by a limit leaves behind: processes the CLI started, containers that mount its worktree (killing the
// docker client does not stop them; they hold the repo's node_modules volume) and a half-made git index lock.
// Everything fails open: cleanup must never change a run's result.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

const exec = (bin, args, opts = {}) => spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, timeout: 30_000, ...opts });
const base = (p) => String(p).split(/[\\/]/).filter(Boolean).at(-1) || '';
// One spelling per directory: Docker Desktop reports a Windows path as C:\x, /host_mnt/c/x or /run/desktop/mnt/host/c/x.
const mountPath = (p) => {
    const raw = String(p).replace(/\\/g, '/');
    const windows = /^(?:[A-Za-z]:|\/(?:run\/desktop\/mnt\/host|host_mnt)\/[A-Za-z]\/)/.test(raw);
    const s = raw.replace(/^\/(?:run\/desktop\/mnt\/host|host_mnt)\//, '/').replace(/^([A-Za-z]):/, '/$1').replace(/\/+$/, '');
    return windows ? s.toLowerCase() : s; // only Windows paths are case-insensitive
};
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
        // A process outside the tree can still hold the pipes: stop waiting for it, as below.
        const release = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); }, graceMs);
        release.unref?.();
        return () => clearTimeout(release);
    }
    const below = new Set(child.pid ? descendants(child.pid, run) : []);
    child.kill('SIGTERM');
    const finish = () => {
        clearTimeout(timer);
        for (const pid of below) { try { kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    };
    // A child that ignores SIGTERM, or a grandchild holding its pipes, would keep the run open for ever.
    const timer = setTimeout(() => {
        if (child.pid) for (const pid of descendants(child.pid, run)) below.add(pid); // started since the first look
        child.kill('SIGKILL');
        finish();
        // A process already re-parented is in neither list and can hold the pipes: stop waiting for it.
        child.stdout?.destroy();
        child.stderr?.destroy();
    }, graceMs);
    timer.unref?.();
    return finish;
}

/** Removes containers that mount one of these run worktrees; returns their ids. */
export function removeRunContainers(worktrees = [], run = exec) {
    const roots = [worktrees].flat().filter((w) => w && isRunWorktree(w)).map(mountPath);
    if (!roots.length) return [];
    const ids = String(run('docker', ['ps', '-aq']).stdout || '').split(/\s+/).filter(Boolean);
    if (!ids.length) return [];
    const mine = String(run('docker', ['inspect', '--format', '{{.Id}}|{{range .Mounts}}{{.Source}}|{{end}}', ...ids]).stdout || '')
        .split(/\r?\n/).filter(Boolean).map((l) => l.split('|'))
        .filter(([, ...sources]) => sources.map(mountPath).some((s) => roots.some((r) => s === r || s.startsWith(`${r}/`))))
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
