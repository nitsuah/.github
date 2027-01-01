#!/usr/bin/env node
// Stop every imps machine from GitHub, or one machine from its own disk. README "Stop the fleet".
//
//   node imps/fleet-stop.mjs status            exit 0 running, 3 stopped
//   node imps/fleet-stop.mjs on ["reason"]     every machine: opens the stop issue
//   node imps/fleet-stop.mjs off               every machine resumes: closes it
//   node imps/fleet-stop.mjs local on|off      this machine only (~/.imps/STOP or IMPS_STOP=1), no GitHub needed
//
// One machine from anywhere: `on --machine NAME`, `off --machine NAME`, or open an issue titled `imps stop: NAME`.
//
// Fleet stop: an open issue in the kit repo titled `imps fleet stop` by the owner or a config `stopAuthors` login.
// Anyone else's is ignored. When GitHub cannot be read the answer is "stopped", and the next tick asks again.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULTS } from './defaults.mjs';
import { homeConfig } from './roles.mjs';

export const STOP_TITLE = 'imps fleet stop';
const CACHE_MS = 60_000; // a "running" answer is reused this long by the loop entry points, never before a claim or merge
const MAX_PAGES = 10;

const homeDir = (env) => env.IMPS_HOME || join(homedir(), '.imps');
export const stopFile = (env = process.env) => join(homeDir(env), 'STOP');
export const stopAuthors = (config = {}) => [...new Set([DEFAULTS.owner, ...[config.stopAuthors ?? []].flat()].map((a) => String(a).trim().toLowerCase()).filter(Boolean))];
const tidy = (title) => String(title ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
export const machineStopTitle = (machine) => `imps stop: ${machine}`;
// Same order as runner.mjs resolveMachine, which imports too much to load here.
const thisMachine = (config = {}, env = process.env) => (env.IMPS_MACHINE || '').trim() || config.machine || hostname();

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function ghRun(args) {
    let r;
    for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) pause(3000);
        r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
        if (r.status === 0) break;
    }
    return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || String(r.error?.message || '') };
}

export function localStop(env = process.env) {
    if (['1', 'true'].includes(String(env.IMPS_STOP || '').toLowerCase())) return 'IMPS_STOP is set';
    const file = stopFile(env);
    return existsSync(file) ? `${file} exists` : null;
}

/** The open stop issues by trusted authors: the fleet's, or the ones with these `titles`. Throws when GitHub cannot be read. */
export function stopIssues({ run = ghRun, repo = DEFAULTS.kitRepo, authors = stopAuthors(), titles = [STOP_TITLE] } = {}) {
    const found = [];
    const wanted = new Set(titles.map(tidy));
    for (const author of authors) {
        for (let page = 1; ; page++) {
            if (page > MAX_PAGES) throw new Error(`more than ${MAX_PAGES * 100} open issues by ${author}`);
            const r = run(['api', `repos/${repo}/issues?state=open&creator=${encodeURIComponent(author)}&per_page=100&page=${page}`]);
            if (r.code) throw new Error(String(r.err || r.out || `gh exit ${r.code}`).trim().slice(0, 200));
            const list = JSON.parse(r.out);
            if (!Array.isArray(list)) throw new Error('GitHub did not answer with an issue list');
            found.push(...list.filter((i) => !i.pull_request && wanted.has(tidy(i.title)) && String(i.user?.login || '').toLowerCase() === author));
            if (list.length < 100) break;
        }
    }
    return found;
}

/** { stopped, source: 'local' | 'github' | 'machine' | 'unreadable', why }. `fresh: false` may reuse a recent "running" answer. */
export function stopState({ run = ghRun, env = process.env, config = homeConfig(env), fresh = true, now = Date.now() } = {}) {
    const local = localStop(env);
    if (local) return { stopped: true, source: 'local', why: local };
    const repo = config.kitRepo || DEFAULTS.kitRepo;
    const cache = join(homeDir(env), 'fleet-stop.json');
    if (!fresh) {
        try {
            const c = JSON.parse(readFileSync(cache, 'utf8'));
            if (c.repo === repo && now - c.at >= 0 && now - c.at < CACHE_MS) return { stopped: false };
        } catch { /* ask GitHub */ }
    }
    try {
        const mine = machineStopTitle(thisMachine(config, env));
        const found = stopIssues({ run, repo, authors: stopAuthors(config), titles: [STOP_TITLE, mine] });
        const issue = found.find((i) => tidy(i.title) === STOP_TITLE) || found[0];
        if (issue) return { stopped: true, source: tidy(issue.title) === STOP_TITLE ? 'github' : 'machine', why: `${repo}#${issue.number} is open` };
    } catch (e) {
        return { stopped: true, source: 'unreadable', why: `could not read ${repo} issues: ${String(e.message).slice(0, 200)}` };
    }
    if (!fresh) try { writeFileSync(cache, JSON.stringify({ at: now, repo })); } catch { /* ask again next time */ }
    return { stopped: false };
}

/** A loop entry point's gate: true to run. A dry run writes nothing, so it always runs. */
export function stopGate(name, { argv = process.argv.slice(2), print = console.log, fresh = false, ...opts } = {}) {
    if (argv.includes('--dry-run')) return true;
    const s = stopState({ fresh, ...opts });
    if (!s.stopped) return true;
    print(JSON.stringify({ at: new Date().toISOString(), event: 'fleet-stopped', entry: name, source: s.source, why: s.why }));
    return false;
}

export function main(argv = process.argv.slice(2), { run = ghRun, env = process.env, config = homeConfig(env), print = console.log } = {}) {
    const at = argv.indexOf('--machine');
    const machine = at < 0 ? '' : String(argv[at + 1] || '').trim();
    if (at >= 0 && (!machine || machine.startsWith('--'))) { print('--machine needs a name'); return 2; }
    const [cmd, ...rest] = at < 0 ? argv : argv.toSpliced(at, 2);
    const title = machine ? machineStopTitle(machine) : STOP_TITLE;
    const repo = config.kitRepo || DEFAULTS.kitRepo;
    const authors = stopAuthors(config);
    if (cmd === 'status') {
        const s = stopState({ run, env, config });
        print(s.stopped ? `STOPPED (${s.source}): ${s.why}` : 'running');
        return s.stopped ? 3 : 0;
    }
    if (cmd === 'local' && ['on', 'off'].includes(rest[0])) {
        if (rest[0] === 'on') {
            mkdirSync(homeDir(env), { recursive: true });
            writeFileSync(stopFile(env), `${new Date().toISOString()}\n`);
        } else rmSync(stopFile(env), { force: true });
        const why = localStop(env);
        print(why ? `this machine is stopped: ${why}` : 'this machine is no longer stopped locally');
        return rest[0] === 'off' && why ? 1 : 0;
    }
    if (cmd === 'on') {
        const me = run(['api', 'user', '--jq', '.login']);
        const login = me.code ? '' : me.out.trim();
        if (!authors.includes(login.toLowerCase())) {
            print(`not stopped: gh is signed in as "${login || 'unknown'}", and only an issue by ${authors.join(' or ')} stops the fleet`);
            return 1;
        }
        const r = run(['issue', 'create', '-R', repo, '--title', title, '--body', rest.join(' ') || `Stop ${machine ? `the imps machine ${machine}` : 'every imps machine'}. Close this issue to resume.`]);
        print(r.code ? `not stopped: ${String(r.err || r.out).trim()}` : `${machine ? `stop for ${machine}` : 'fleet stop'} opened: ${r.out.trim()}`);
        return r.code ? 1 : 0;
    }
    if (cmd === 'off') {
        let issues;
        try { issues = stopIssues({ run, repo, authors, titles: [title] }); } catch (e) { print(`cannot read ${repo}: ${e.message}`); return 1; }
        let failed = 0;
        for (const i of issues) {
            const r = run(['issue', 'close', String(i.number), '-R', repo]);
            if (r.code) failed++;
            print(r.code ? `could not close ${repo}#${i.number}: ${String(r.err).trim()}` : `closed ${repo}#${i.number}`);
        }
        if (!issues.length) print(machine ? `no open stop for ${machine}` : 'no open fleet stop');
        const local = localStop(env);
        if (local) print(`this machine is still stopped locally: ${local}`);
        return failed ? 1 : 0;
    }
    print('usage: node imps/fleet-stop.mjs status | on ["reason"] [--machine NAME] | off [--machine NAME] | local on|off');
    return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
