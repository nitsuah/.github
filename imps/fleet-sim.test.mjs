// Three machines, one queue: the real dispatcher and its modules run as three processes with their own IMPS_HOME and
// machine name, against one fake GitHub (a `gh` on PATH over a shared JSON file). Only the runner (imp.mjs) and the fix
// round (fix.mjs) are fakes. Nothing real is read, written or called.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync, cpSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROUTER_SWITCH_PARK_MARK } from './router-switch-park.mjs';

const posix = { skip: process.platform === 'win32' ? 'the fake gh is a shebang script' : false };

const GH = `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
const dir = process.env.SIM_DIR;
for (;;) { try { fs.mkdirSync(dir + '/lock'); break; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } }
if (a[1] === 'rate_limit') { fs.rmdirSync(dir + '/lock'); process.exit(0); }
const s = JSON.parse(fs.readFileSync(dir + '/gh.json'));
const all = (f) => a.flatMap((x, i) => (x === f ? [a[i + 1]] : []));
const opt = (f) => all(f)[0];
const out = (v) => process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v));
const now = () => new Date().toISOString();
const item = (n) => s.items.find((i) => i.number === Number(n));
const view = (i) => ({ ...i, url: 'https://github.com/nitsuah/' + i.repo + '/' + (i.pr ? 'pull' : 'issues') + '/' + i.number, repository: { name: i.repo }, labels: i.labels.map((name) => ({ name })), author: { login: 'nitsuah' } });
const add = (i, body) => { const id = ++s.seq; i.comments.push({ id, body, createdAt: now(), created_at: now(), author: { login: 'nitsuah' }, authorAssociation: 'OWNER' }); return id; };
const body = () => (opt('-b') ?? opt('--body') ?? (opt('-f') || '').replace(/^body=/, ''));
let code = 0;
if (a[0] === 'search') {
    const index = fs.existsSync(dir + '/index.json') ? JSON.parse(fs.readFileSync(dir + '/index.json')) : s.items;
    out(index.filter((i) => Boolean(i.pr) === (a[1] === 'prs') && (a.includes('--merged') ? i.state === 'MERGED' : i.state === (opt('--state') || 'open').toUpperCase())
        && opt('--owner') === 'nitsuah' && all('--label').every((l) => i.labels.includes(l))).map(view));
} else if (a[0] === 'issue' && a[1] === 'view') out(view(item(a[2])));
else if (a[0] === 'issue' && a[1] === 'create' && opt('--label') === 'imps:leader') { s.lead = { number: 5000, state: 'open', body: body() }; out('https://github.com/nitsuah/.github/issues/5000'); }
else if (a[0] === 'issue' && a[2] === '5000') { if (a[1] === 'edit') s.lead.body = body(); if (a[1] === 'close') s.lead.state = 'closed'; }
else if (a[0] === 'issue' && a[1] === 'edit') {
    const i = item(a[2]);
    i.labels = [...new Set([...i.labels.filter((l) => !all('--remove-label').includes(l)), ...all('--add-label')])];
} else if (a[0] === 'issue' && a[1] === 'comment') out('https://github.com/x#issuecomment-' + add(item(a[2]), body()));
else if (a[0] === 'pr' && a[1] === 'list') out(s.items.filter((i) => i.pr && i.repo === opt('-R').split('/')[1] && (opt('--state') === 'all' || i.state === opt('--state').toUpperCase())
    && (!(opt('--search') || '').startsWith('head:') || i.head.startsWith(opt('--search').slice(5)))).map((i) => ({ ...view(i), headRefName: i.head })));
else if (a[0] === 'pr' && a[1] === 'view') out({ state: 'OPEN', mergedAt: null });
else if (a[0] === 'pr' && a[1] === 'close') item(a[2]).state = 'CLOSED';
else if (a[0] === 'sim-pr') {
    const [, repo, issue] = a;
    if (s.items.some((i) => i.pr && i.state === 'OPEN' && i.repo === repo && i.issue === Number(issue))) code = 1;
    else { const n = ++s.seq; s.items.push({ pr: true, repo, issue: Number(issue), number: n, state: 'OPEN', labels: ['imp'], body: 'Fixes #' + issue, head: 'imp/' + issue + '-x', comments: [], updatedAt: now() }); out('https://github.com/nitsuah/' + repo + '/pull/' + n); }
} else if (a[0] === 'api') {
    const path = a.find((x) => x.startsWith('repos/'));
    const byId = path?.match(/issues\\/comments\\/(\\d+)/);
    const list = path?.match(/issues\\/(\\d+)\\/comments/);
    if (!path) out('HTTP/2.0 200 OK\\nDate: ' + new Date().toUTCString() + '\\n\\n{}');
    else if (path.includes('/issues?state=open&creator=')) out(s.stop || []);
    else if (path.includes('/issues?labels=imps%3Aleader')) out(s.lead && s.lead.state === 'open' ? [s.lead] : []);
    else if (byId) {
        const i = s.items.find((x) => x.comments.some((c) => c.id === Number(byId[1])));
        if (a.includes('DELETE')) i.comments = i.comments.filter((c) => c.id !== Number(byId[1]));
        else i.comments.find((c) => c.id === Number(byId[1])).body = body();
    } else if (list && a.includes('-f')) out(String(add(item(list[1]), body())));
    else if (list) out(item(list[1]).comments);
    else out(path.includes('/commits/') ? '2026-01-01T00:00:00Z' : 'main');
}
fs.writeFileSync(dir + '/gh.json', JSON.stringify(s));
fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify({ m: process.env.IMPS_MACHINE, a: a.slice(0, 4) }) + '\\n');
fs.rmdirSync(dir + '/lock');
process.exitCode = code;
`;

// The runner: takes a moment (or waits for a release file), records who did the work, then gates and opens the PR.
const IMP = `import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
// The kit's own locked ledger: two lanes on one machine write it at once, and an unlocked rewrite dropped rows.
import { rows, update as set, appendRow } from './runner-ledger.mjs';
const [cmd, ...args] = process.argv.slice(2);
const { IMPS_MACHINE: machine, SIM_DIR: dir } = process.env;
if (cmd === 'run') {
    const brief = fs.readFileSync(args[args.indexOf('--brief') + 1], 'utf8');
    const repo = brief.match(/^repo: (.+)$/m)[1], issue = Number(brief.match(/^issue: (\\d+)$/m)[1]);
    const id = 'imp_' + Date.now() + '_' + issue + '_' + repo;
    appendRow({ id, repo, issue, machine, pid: process.ppid, startedAt: new Date().toISOString() });
    fs.appendFileSync(dir + '/work.jsonl', JSON.stringify({ machine, repo, issue }) + '\\n');
    console.log(id);
    const hold = dir + '/release-' + machine;
    const held = rows().filter((r) => r.issue === issue && r.repo === repo && !r.seed).length > 1 ? hold + '-retry' : hold;
    do { await new Promise((r) => setTimeout(r, 200)); } while (fs.existsSync(held + '.hold') && !fs.existsSync(held));
    set(id, { endedAt: new Date().toISOString(), metrics: { end: 'success', turns: 9, toolTurns: 9, served: ['m'] } });
} else if (cmd === 'gate') {
    const flaky = fs.existsSync(dir + '/flaky') && rows().filter((r) => !r.seed).length === 1;
    if (flaky) set(args[0], { model: 'p/aaa-1', metrics: { end: 'success', turns: 30, toolTurns: 30, toolErrors: 99, served: ['m'] } });
    const pass = !flaky && !fs.existsSync(dir + '/fail-gate');
    const noop = !pass && !flaky && fs.readFileSync(dir + '/fail-gate', 'utf8') === 'noop';
    if (!pass && !flaky && fs.readFileSync(dir + '/fail-gate', 'utf8') === 'timeout') set(args[0], { metrics: { end: 'killed-timeout', turns: 18, toolTurns: 18, firstEditTurn: 3, served: ['m'], durationMs: 900000 } });
    set(args[0], { gate: { pass, reasons: pass ? [] : [noop ? 'no commits' : 'tests exit 1'], testTail: noop ? '' : 'boom' }, ...(noop ? { metrics: { end: 'success', turns: 1, toolTurns: 1, served: ['m'] } } : {}) });
} else if (cmd === 'pr') {
    const r = rows().find((x) => x.id === args[0]);
    if (fs.existsSync(dir + '/fail-pr')) { // one refusal per line, the last one repeats
        const [first, ...rest] = fs.readFileSync(dir + '/fail-pr', 'utf8').split('\\n');
        if (rest.length) fs.writeFileSync(dir + '/fail-pr', rest.join('\\n'));
        console.log(first);
        process.exit(1);
    }
    const made = spawnSync('gh', ['sim-pr', r.repo, String(r.issue)], { encoding: 'utf8' });
    if (made.status) process.exit(1);
    set(r.id, { pr: made.stdout, outcome: 'open' });
    console.log(made.stdout);
}
`;

const OFF = ['BUGBOT', 'DEMONGUARD', 'FELGUARD', 'LOCKFILE_LANE', 'SPLIT', 'GROOM', 'MERGE_SWEEP', 'METRICS', 'RSI', 'GUARD_PINS', 'SEARCH_PACE', 'CIRCUIT', 'PREDISPATCH_PROBE', 'OVERFLOW', 'START_JITTER'];

const ONE_MAIN = [['control', undefined], ['desk1', ['dispatch']], ['desk2', ['dispatch']]];
async function fleet(t, issues, layout = ONE_MAIN) {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-'));
    const kit = join(dir, 'kit');
    cpSync(fileURLToPath(new URL('.', import.meta.url)), kit, { recursive: true, filter: (p) => !p.endsWith('.test.mjs') });
    writeFileSync(join(kit, 'imp.mjs'), IMP);
    writeFileSync(join(kit, 'fix.mjs'), 'import fs from "node:fs"; fs.appendFileSync(process.env.SIM_DIR + "/fix.jsonl", JSON.stringify({ machine: process.env.IMPS_MACHINE, id: process.argv[2] }) + "\\n");');
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'gh'), GH);
    chmodSync(join(dir, 'bin', 'gh'), 0o755);
    const items = issues.map(([repo, number]) => ({ repo, number, state: 'OPEN', title: `i${number}`, body: 'b', labels: ['imp:ready'], createdAt: '2026-01-01T00:00:00Z', comments: [
        { id: number, author: { login: 'nitsuah' }, authorAssociation: 'OWNER', createdAt: '2026-01-01T00:00:00Z', body: `<!-- imp-brief -->\n\`\`\`markdown\n---\nrepo: ${repo}\nissue: ${number}\ntest: true\nallow: src/a.js\n---\nChange src/a.js.\n\`\`\`` }] }));
    writeFileSync(join(dir, 'gh.json'), JSON.stringify({ seq: 1000, items }));
    const server = createServer((req, res) => res.end('{"model":"m"}'));
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    const machines = {};
    for (const [name, roles] of layout) {
        const home = join(dir, name);
        mkdirSync(join(home, 'imps'), { recursive: true });
        for (const [repo] of issues) mkdirSync(join(home, 'code', repo, '.git'), { recursive: true });
        writeFileSync(join(home, 'imps', 'config.json'), JSON.stringify({ roles, owners: ['nitsuah'], concurrency: 2, concurrencyBurst: 0, cooldownMs: 0 }));
        machines[name] = { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: home, IMPS_HOME: join(home, 'imps'), IMPS_CODE: join(home, 'code'), IMPS_MACHINE: name, SIM_DIR: dir,
            NINEROUTER_URL: `http://127.0.0.1:${server.address().port}`, NINEROUTER_KEY: 'test', IMPS_SIG_COOLING: '0', IMPS_SWEEP_DETACHED: '0', ...Object.fromEntries(OFF.map((k) => [`IMPS_${k}`, '0'])) };
    }
    const running = new Set();
    t.after(() => { for (const p of running) try { process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ } server.close(); rmSync(dir, { recursive: true, force: true }); });
    const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    const gh = () => JSON.parse(readFileSync(join(dir, 'gh.json'), 'utf8'));
    const cycle = (name, env = {}) => {
        const p = spawn(process.execPath, [join(kit, 'dispatch.mjs')], { env: { ...machines[name], ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        running.add(p);
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (out += d));
        const done = new Promise((r) => p.on('close', (code) => { running.delete(p); assert.ok(code === 0 || p.killed || code === null, out); r(out); }));
        return { p, done };
    };
    return {
        dir, gh, cycle, work: () => read('work.jsonl'), fixes: () => read('fix.jsonl'), calls: () => read('calls.jsonl'),
        run: (name, env) => cycle(name, env).done,
        issue: (n) => gh().items.find((i) => i.number === n),
        prs: () => gh().items.filter((i) => i.pr),
        hold: (name) => writeFileSync(join(dir, `release-${name}.hold`), ''),
        release: (name) => writeFileSync(join(dir, `release-${name}`), ''),
        /** As if the machine had not beaten for two hours. */
        age: (n) => {
            const s = gh();
            const old = new Date(Date.now() - 2 * 3600_000).toISOString();
            for (const c of s.items.find((i) => i.number === n).comments) c.body = c.body.replace(/("heartbeatAt":")[^"]+/, `$1${old}`).replace(/last heartbeat [^,;.]+\.\d+Z/, `last heartbeat ${old}`);
            writeFileSync(join(dir, 'gh.json'), JSON.stringify(s));
        },
        until: async (ok) => { for (let i = 0; i < 300; i++) { if (ok()) return; await new Promise((r) => { setTimeout(r, 100); }); } assert.fail('timed out'); },
    };
}

test('three machines picking the same queue at once do every issue exactly once', posix, async (t) => {
    const f = await fleet(t, [['one', 1], ['one', 2], ['two', 3], ['two', 4]]);
    const outs = await Promise.all(['control', 'desk1', 'desk2'].map((m) => f.run(m)));
    const said = () => JSON.stringify(outs); // shown on failure: which machine skipped or failed which issue, and why
    assert.deepEqual(f.work().map((w) => w.issue).sort(), [1, 2, 3, 4], said());
    assert.deepEqual(f.prs().map((p) => p.issue).sort(), [1, 2, 3, 4], said());
    for (const n of [1, 2, 3, 4]) assert.deepEqual(f.issue(n).labels, ['imp:pr']);
});

test('a slow run and an open PR are left alone by the other machines: no reclaim, no second run, no fix round', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    await f.run('control'); // control now owns a PR
    const s = f.gh();
    s.items.push({ repo: 'two', number: 2, state: 'OPEN', title: 'i2', body: 'b', labels: ['imp:ready'], createdAt: '2026-01-01T00:00:00Z', comments: [{ ...s.items[0].comments[0], id: 2, body: s.items[0].comments[0].body.replace('repo: one', 'repo: two').replace('issue: 1', 'issue: 2') }] });
    writeFileSync(join(f.dir, 'gh.json'), JSON.stringify(s));
    for (const m of ['control', 'desk1', 'desk2']) mkdirSync(join(f.dir, m, 'code', 'two', '.git'), { recursive: true });
    f.hold('control');
    const slow = f.cycle('control');
    await f.until(() => f.work().length === 2);
    const before = JSON.stringify(f.gh().items);
    const fixed = f.fixes().length;
    await Promise.all([f.run('desk1'), f.run('desk2')]);
    assert.equal(JSON.stringify(f.gh().items), before);
    assert.equal(f.work().length, 2);
    assert.deepEqual(f.fixes().slice(fixed), [], 'only the machine whose ledger has the run fixes its PR');
    f.release('control');
    await slow.done;
});

test('a machine that dies mid-run is reclaimed after 90 minutes, and takes nothing back when it returns', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    f.hold('control');
    const dead = f.cycle('control');
    await f.until(() => f.work().length === 1);
    process.kill(-dead.p.pid, 'SIGKILL');
    await f.run('desk1');
    assert.deepEqual(f.issue(1).labels, ['imp:working'], 'a young claim holds');
    f.age(1);
    await f.run('desk1');
    await f.run('control');
    assert.deepEqual(f.work().map((w) => w.machine), ['control', 'desk1']);
    assert.deepEqual(f.issue(1).labels, ['imp:pr']);
    assert.equal(f.prs().length, 1);
});

test('a machine that slept past its claim drops the run instead of opening a second PR or relabelling', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    f.hold('control');
    f.hold('desk1');
    const slept = f.cycle('control');
    await f.until(() => f.work().length === 1);
    f.age(1);
    const taker = f.cycle('desk1');
    await f.until(() => f.work().length === 2);
    f.release('control');
    await slept.done;
    assert.equal(f.prs().length, 0);
    assert.deepEqual(f.issue(1).labels, ['imp:working']);
    f.release('desk1');
    await taker.done;
    assert.equal(f.prs().length, 1);
    assert.deepEqual(f.issue(1).labels, ['imp:pr']);
});

test('an issue that keeps failing gets two runs across the fleet, not two per machine', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    writeFileSync(join(f.dir, 'fail-gate'), '');
    for (const m of ['control', 'desk1', 'desk2', 'control', 'desk1']) await f.run(m);
    assert.equal(f.work().length, 2);
    assert.deepEqual(f.issue(1).labels, ['imp:failed']);
});

test('a brief that hit the time limit twice never runs a third time, on any machine, however it is requeued', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    writeFileSync(join(f.dir, 'fail-gate'), 'timeout');
    await f.run('control');
    assert.deepEqual(f.issue(1).labels, ['imp:ready'], 'the first timeout gets one retry');
    await f.run('desk1');
    assert.deepEqual(f.issue(1).labels, ['imp:failed']);
    const note = () => f.issue(1).comments.filter((c) => c.body.startsWith('<!-- imp-timeout-rebrief -->'));
    assert.equal(note().length, 1);
    assert.match(note()[0].body, /kept in the runner's local ledger/);
    assert.doesNotMatch(note()[0].body, /boom/, 'raw output is not posted unless the machine opted in');
    // Requeued as felguard does it: the same brief posted again with a "Start here" section, which resets the attempt cap.
    const requeue = (edit) => {
        const s = f.gh();
        const i = s.items[0];
        const brief = i.comments.find((c) => c.body.startsWith('<!-- imp-brief -->'));
        const at = new Date().toISOString();
        i.comments.push({ ...brief, id: ++s.seq, createdAt: at, created_at: at, body: edit(brief.body) });
        i.labels = ['imp:ready'];
        writeFileSync(join(f.dir, 'gh.json'), JSON.stringify(s));
    };
    requeue((b) => b.replace('Change src/a.js.', '## Start here (felguard)\nPrevious attempt: test failed.\n1. Open `src/a.js` first.\n\nChange src/a.js.'));
    await f.run('desk2'); // this machine's ledger is empty: GitHub alone says no
    assert.equal(f.work().length, 2);
    assert.deepEqual(f.issue(1).labels, ['imp:failed']);
    requeue((b) => b.replace('Change src/a.js.', 'Change only the default in src/a.js.'));
    await f.run('desk2');
    assert.equal(f.work().length, 3, 'a brief that asks for something else runs');
});

test('do-nothing runs on other machines use up the same free retries', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    writeFileSync(join(f.dir, 'fail-gate'), 'noop');
    for (const m of ['control', 'desk1', 'desk2', 'control', 'desk1', 'desk2', 'control']) await f.run(m);
    assert.equal(f.work().length, 3); // two free, then a third that counts and fails the issue, as on one machine
    assert.deepEqual(f.issue(1).labels, ['imp:failed']);
});

// The counts behind the API budget in the fleet notes: gh calls per cycle, printed by `node --test`.
test('gh calls of an idle cycle and a busy one', posix, async (t) => {
    const f = await fleet(t, [['one', 1], ['two', 2]]);
    const tally = async (name) => {
        const from = f.calls().length;
        await f.run(name);
        const n = { search: 0, graphql: 0, rest: 0 };
        for (const { a } of f.calls().slice(from)) n[a[0] === 'search' ? 'search' : a[0] === 'issue' || a[0] === 'pr' ? 'graphql' : 'rest'] += 1;
        return n;
    };
    for (const m of ['control', 'desk1']) {
        const busy = m === 'control' ? await tally(m) : null;
        if (busy) t.diagnostic(`busy (2 issues) ${JSON.stringify(busy)}`);
        t.diagnostic(`idle ${m} ${JSON.stringify(await tally(m))}`);
    }
});

// A machine whose clock is off: every Date in its dispatcher (not in the fake GitHub) is shifted.
const SKEW = `const R = Date; const off = Number(process.env.SIM_SKEW_MS || 0);
if (off && !String(process.argv[1]).endsWith('gh')) globalThis.Date = class extends R { constructor(...a) { super(...(a.length ? a : [R.now() + off])); } static now() { return R.now() + off; } };`;

test('a machine whose clock is three hours ahead does not free a live claim', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    writeFileSync(join(f.dir, 'skew.mjs'), SKEW);
    f.hold('control');
    const live = f.cycle('control');
    await f.until(() => f.work().length === 1);
    await f.run('desk1', { NODE_OPTIONS: `--import=${join(f.dir, 'skew.mjs')}`, SIM_SKEW_MS: String(3 * 3600_000) });
    assert.equal(f.work().length, 1);
    assert.deepEqual(f.issue(1).labels, ['imp:working']);
    f.release('control');
    await live.done;
    assert.equal(f.prs().length, 1);
});

test('a search that still shows imp:working does not put a failed issue back on imp:ready', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    f.hold('control');
    writeFileSync(join(f.dir, 'fail-gate'), '');
    const first = f.cycle('control');
    await f.until(() => f.work().length === 1);
    const lagging = JSON.stringify(f.gh().items); // the index as it was during the run
    f.release('control');
    await first.done;
    await f.run('desk1'); // the second and last attempt
    assert.deepEqual(f.issue(1).labels, ['imp:failed']);
    writeFileSync(join(f.dir, 'index.json'), lagging);
    await f.run('desk2');
    assert.deepEqual(f.issue(1).labels, ['imp:failed']);
    assert.equal(f.work().length, 2);
});

test('an issue put back on imp:ready during a run leaves the queue when the run opens its PR', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    f.hold('control');
    const run = f.cycle('control');
    await f.until(() => f.work().length === 1);
    const s = f.gh();
    s.items[0].labels = ['imp:ready']; // as a release by another machine leaves it, with nobody having taken it yet
    writeFileSync(join(f.dir, 'gh.json'), JSON.stringify(s));
    f.release('control');
    await run.done;
    assert.deepEqual(f.issue(1).labels, ['imp:pr']);
});

test('a machine that lost the issue during the retry run publishes nothing', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    const config = join(f.dir, 'control', 'imps', 'config.json');
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), pinnedModels: ['p/aaa-1', 'p/aaa-2'], expectedModelFamilies: ['aaa'] }));
    const at = new Date().toISOString();
    writeFileSync(join(f.dir, 'control', 'imps', 'runs.jsonl'), JSON.stringify({ seed: true, id: 'imp_1', repo: 'x', issue: 9, model: 'p/aaa-2', startedAt: at, endedAt: at, pr: 'x', gate: { pass: true, at } }) + '\n');
    writeFileSync(join(f.dir, 'flaky'), '');
    writeFileSync(join(f.dir, 'release-control-retry.hold'), '');
    const slept = f.cycle('control');
    await f.until(() => f.work().length === 2); // the first run failed, the retry is running
    rmSync(join(f.dir, 'flaky'));
    f.age(1);
    f.hold('desk1');
    const taker = f.cycle('desk1');
    await f.until(() => f.work().length === 3);
    writeFileSync(join(f.dir, 'release-control-retry'), '');
    await slept.done;
    assert.equal(f.prs().length, 0);
    assert.deepEqual(f.issue(1).labels, ['imp:working']);
    f.release('desk1');
    await taker.done;
    assert.equal(f.prs().length, 1);
});

test('a PR GitHub could not take goes back to the queue; one it refused after a blip is a failure', posix, async (t) => {
    for (const [refusals, label] of [['HTTP 502: Bad Gateway', 'imp:ready'], ['HTTP 502: Bad Gateway\nHTTP 403: Resource not accessible', 'imp:failed']]) {
        const f = await fleet(t, [['one', 1]]);
        const work = join(f.dir, 'kit', 'dispatch-work.mjs');
        writeFileSync(work, readFileSync(work, 'utf8').replace('[20_000, 60_000]', '[10, 10]'));
        writeFileSync(join(f.dir, 'fail-pr'), refusals);
        await f.cycle('desk1').done;
        assert.deepEqual(f.issue(1).labels, [label], refusals);
    }
});

test('only the machine with the warlocks role releases a router-switch park', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    const s = f.gh();
    s.items[0].labels = ['imp:failed'];
    s.items[0].comments.push({ id: 900, createdAt: '2026-01-01T00:00:00Z', body: `${ROUTER_SWITCH_PARK_MARK}\nrequeue-after: 2026-01-01T00:00:00Z` });
    writeFileSync(join(f.dir, 'gh.json'), JSON.stringify(s));
    await f.run('desk1');
    assert.deepEqual(f.issue(1).labels, ['imp:failed']);
    await f.run('control');
    assert.equal(f.work().length, 1);
});

const FULL = ['desk-a', 'desk-b', 'laptop'].map((n) => [n, undefined]);
const leads = (f) => FULL.map(([n]) => JSON.parse(readFileSync(join(f.dir, n, 'imps', 'leader.json'), 'utf8')).leading);

test('three full machines: each issue is worked once, one machine leads, and a stopped leader is replaced', posix, async (t) => {
    const f = await fleet(t, [['one', 1], ['two', 2], ['three', 3], ['four', 4]], FULL);
    await Promise.all(FULL.map(([n]) => f.run(n)));
    await Promise.all(FULL.map(([n]) => f.run(n))); // whoever lost a race picks again
    assert.deepEqual(f.work().map((w) => w.issue).sort(), [1, 2, 3, 4], 'no issue twice, none left');
    assert.equal(leads(f).filter(Boolean).length, 1);
    const leader = FULL[leads(f).indexOf(true)][0];
    await f.run(leader);
    assert.equal(FULL[leads(f).indexOf(true)][0], leader, 'the lead does not move while its holder runs');

    const s = f.gh();
    s.stop = [{ number: 98, title: `imps stop: ${leader}`, user: { login: 'nitsuah' } }];
    writeFileSync(join(f.dir, 'gh.json'), JSON.stringify(s));
    for (const [n] of FULL) { // as if the minute and five minutes for which answers are reused had passed
        rmSync(join(f.dir, n, 'imps', 'fleet-stop.json'), { force: true });
        const p = join(f.dir, n, 'imps', 'leader.json');
        writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), checkedAt: '2026-01-01T00:00:00Z' }));
    }
    await f.run(leader);
    assert.equal(leads(f).filter(Boolean).length, 0);
    for (const [n] of FULL.filter(([x]) => x !== leader)) await f.run(n);
    assert.equal(leads(f).filter(Boolean).length, 1);
    assert.notEqual(FULL[leads(f).indexOf(true)][0], leader);
});

const setStop = (f, on) => {
    const s = f.gh();
    s.stop = on ? [{ number: 99, title: 'imps fleet stop', user: { login: 'nitsuah' } }] : [];
    writeFileSync(join(f.dir, 'gh.json'), JSON.stringify(s));
};

test('one stop issue stops every machine, and closing it resumes them', posix, async (t) => {
    const f = await fleet(t, [['one', 1], ['two', 2]]);
    setStop(f, true);
    await Promise.all(['control', 'desk1', 'desk2'].map((m) => f.run(m)));
    assert.equal(f.work().length, 0);
    assert.deepEqual([f.issue(1).labels, f.issue(2).labels], [['imp:ready'], ['imp:ready']]);
    setStop(f, false);
    await f.run('desk1');
    assert.deepEqual(f.work().map((w) => w.issue).sort(), [1, 2]);
});

test('a stop opened mid-cycle lets the running imps open their PRs and claims nothing more', posix, async (t) => {
    const f = await fleet(t, [['one', 1], ['two', 2], ['three', 3], ['four', 4]]);
    f.hold('control');
    const cycle = f.cycle('control');
    await f.until(() => f.work().length === 2);
    setStop(f, true);
    f.release('control');
    await cycle.done;
    assert.equal(f.work().length, 2);
    assert.equal(f.prs().length, 2);
    assert.equal([1, 2, 3, 4].filter((n) => f.issue(n).labels.join() === 'imp:ready').length, 2);
});

test('a long fix round does not delay the next pick: the sweeps run outside the cycle (#1110)', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    await f.run('control'); // control now owns a PR in "one"
    const s = f.gh();
    s.items.push({ repo: 'two', number: 2, state: 'OPEN', title: 'i2', body: 'b', labels: ['imp:ready'], createdAt: '2026-01-01T00:00:00Z', comments: [{ ...s.items[0].comments[0], id: 2, body: s.items[0].comments[0].body.replace('repo: one', 'repo: two').replace('issue: 1', 'issue: 2') }] });
    writeFileSync(join(f.dir, 'gh.json'), JSON.stringify(s));
    mkdirSync(join(f.dir, 'control', 'code', 'two', '.git'), { recursive: true });
    // A fix round that lasts until it is told to end.
    writeFileSync(join(f.dir, 'kit', 'fix.mjs'), `import fs from "node:fs";
const dir = process.env.SIM_DIR;
fs.appendFileSync(dir + "/slow.jsonl", '"start"\\n');
while (fs.existsSync(dir) && !fs.existsSync(dir + "/fix-release")) await new Promise((r) => setTimeout(r, 50));
if (fs.existsSync(dir)) fs.appendFileSync(dir + "/slow.jsonl", '"end"\\n');
`);
    writeFileSync(join(f.dir, 'kit', 'demonguard.mjs'), 'import fs from "node:fs"; fs.appendFileSync(process.env.SIM_DIR + "/slow.jsonl", JSON.stringify("demonguard") + "\\n");');
    const slow = () => (existsSync(join(f.dir, 'slow.jsonl')) ? readFileSync(join(f.dir, 'slow.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
    const lock = join(f.dir, 'control', 'imps', 'dispatch-sweep.lock');
    await f.run('control', { IMPS_SWEEP_DETACHED: '1', INVOCATION_ID: '', IMPS_DEMONGUARD: '1' });
    assert.deepEqual(f.work().map((w) => w.issue), [1, 2], 'the cycle picked and ran the next issue');
    await f.until(() => slow().length > 0);
    assert.deepEqual(slow(), ['start'], 'the fix round is still going after the cycle ended');
    assert.ok(existsSync(lock), 'it holds the sweep lock, not the cycle lock');
    assert.ok(!existsSync(join(f.dir, 'control', 'imps', 'dispatch.lock')));
    writeFileSync(join(f.dir, 'fix-release'), '');
    await f.until(() => slow().length === 3 && !existsSync(lock));
    assert.deepEqual(slow(), ['start', 'end', 'demonguard'], 'demonguard never merges under a running fix round');
});

test('demonguard runs only under the sweep lock: a cycle skips it while a tick holds that, and the tick runs it', posix, async (t) => {
    const f = await fleet(t, [['one', 1]]);
    writeFileSync(join(f.dir, 'kit', 'demonguard.mjs'), 'import fs from "node:fs"; fs.appendFileSync(process.env.SIM_DIR + "/dg.jsonl", "1\\n");');
    const runs = () => (existsSync(join(f.dir, 'dg.jsonl')) ? readFileSync(join(f.dir, 'dg.jsonl'), 'utf8').trim().split('\n').length : 0);
    const imps = join(f.dir, 'control', 'imps');
    const held = () => JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString() });
    const env = { IMPS_DEMONGUARD: '1' };
    mkdirSync(imps, { recursive: true });
    writeFileSync(join(imps, 'dispatch-sweep.lock'), held());
    await f.run('control', env);
    assert.equal(runs(), 0, 'a tick holds the sweep lock');
    rmSync(join(imps, 'dispatch-sweep.lock'));
    await f.run('control', env);
    assert.equal(runs(), 1, 'the cycle holds it');
    writeFileSync(join(imps, 'dispatch.lock'), held());
    await f.run('control', env);
    assert.equal(runs(), 2, 'a sweep tick runs it too');
    assert.ok(!existsSync(join(imps, 'dispatch-sweep.lock')), 'and releases the lock');
});
