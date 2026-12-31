// The real dispatcher against a fake GitHub and a fake runner: a provider that refuses the model must not mark the issue.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const posix = { skip: process.platform === 'win32' ? 'the fake gh is a shebang script' : false };

const GH = `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2), file = process.env.SIM_DIR + '/issue.json';
const i = JSON.parse(fs.readFileSync(file));
if (a[1] === 'rate_limit') { try { process.stdout.write(fs.readFileSync(process.env.SIM_DIR + '/limited', 'utf8')); } catch { process.stdout.write('{}'); } process.exit(0); }
const all = (f) => a.flatMap((x, n) => (x === f ? [a[n + 1]] : []));
const view = () => ({ ...i, url: 'https://github.com/nitsuah/one/issues/1', repository: { name: 'one' }, labels: i.labels.map((name) => ({ name })), author: { login: 'nitsuah' } });
let out = [];
if (a[0] === 'search') out = a[1] === 'issues' && (all('--state')[0] || 'open') === 'open' && !a.includes('--merged') && all('--label').every((l) => i.labels.includes(l)) ? [view()] : [];
else if (a[0] === 'issue' && a[1] === 'list') out = JSON.parse(fs.readFileSync(process.env.SIM_DIR + '/peers'));
else if (a[0] === 'issue' && a[1] === 'view') out = view();
else if (a[0] === 'issue' && a[1] === 'edit') i.labels = [...new Set([...i.labels.filter((l) => !all('--remove-label').includes(l)), ...all('--add-label')])];
else if (a[0] === 'api' && !a.some((x) => x.startsWith('repos/'))) out = 'HTTP/2.0 200 OK\\nDate: ' + new Date().toUTCString() + '\\n\\n{}';
else if (a[0] === 'api' && a.some((x) => x.includes('/issues?state=open&creator='))) out = [];
else if (a[0] === 'api') {
    const path = a.find((x) => x.startsWith('repos/')), text = (all('-f')[0] || '').replace(/^body=/, '');
    const byId = path.match(/issues\\/comments\\/(\\d+)/);
    if (byId) i.comments.find((c) => c.id === Number(byId[1])).body = text;
    else if (/\\/comments/.test(path) && text) i.comments.push({ id: (out = i.comments.length + 1), body: text, createdAt: new Date().toISOString(), created_at: new Date().toISOString(), author: { login: 'nitsuah' }, authorAssociation: 'OWNER' });
    else out = /\\/comments/.test(path) ? i.comments : path.includes('/commits/') ? '2026-01-01T00:00:00Z' : 'main';
}
fs.writeFileSync(file, JSON.stringify(i));
process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out));
`;

const IMP = `import fs from 'node:fs';
const [cmd, id] = process.argv.slice(2), dir = process.env.SIM_DIR, ledger = process.env.IMPS_HOME + '/runs.jsonl';
const rows = () => fs.readFileSync(ledger, 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l));
if (cmd === 'run') {
    if (fs.existsSync(dir + '/no-quota')) { console.log('every model in the pool is out of quota (x); run stopped'); process.exit(1); }
    const run = 'imp_' + Date.now() + '_1_one';
    const metrics = { end: 'success', turns: 9, toolTurns: 9, served: ['m'], isError: true, firstEditTurn: 3, finalText: 'API Error: 429 rate_limit_error' };
    fs.appendFileSync(ledger, JSON.stringify({ id: run, repo: 'one', issue: 1, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), metrics }) + '\\n');
    console.log(run);
} else if (cmd === 'gate') {
    fs.writeFileSync(ledger, rows().map((r) => JSON.stringify(r.id === id ? { ...r, gate: { pass: false, reasons: ['tests'] } } : r) + '\\n').join(''));
}
`;

async function fleet(t) {
    const dir = mkdtempSync(join(tmpdir(), 'provider-limit-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const kit = join(dir, 'kit');
    cpSync(fileURLToPath(new URL('.', import.meta.url)), kit, { recursive: true, filter: (p) => !p.endsWith('.test.mjs') });
    writeFileSync(join(kit, 'imp.mjs'), IMP);
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'gh'), GH);
    chmodSync(join(dir, 'bin', 'gh'), 0o755);
    writeFileSync(join(dir, 'issue.json'), JSON.stringify({ number: 1, state: 'OPEN', title: 't', body: 'b', labels: ['imp:ready'], createdAt: '2026-01-01T00:00:00Z', comments: [
        { id: 1, author: { login: 'nitsuah' }, authorAssociation: 'OWNER', createdAt: '2026-01-01T00:00:00Z', body: '<!-- imp-brief -->\n```markdown\n---\nrepo: one\nissue: 1\ntest: true\nallow: src/a.js\n---\nChange src/a.js.\n```' }] }));
    const server = createServer((req, res) => res.end('{"model":"m"}'));
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    t.after(() => server.close());
    const tick = async (machine) => {
        const home = join(dir, machine);
        mkdirSync(join(home, 'imps'), { recursive: true });
        mkdirSync(join(home, 'code', 'one', '.git'), { recursive: true });
        writeFileSync(join(home, 'imps', 'config.json'), JSON.stringify({ roles: ['dispatch'], owners: ['nitsuah'], cooldownMs: 0, model: 'p/m', expectedModelFamilies: [], heartbeat: existsSync(join(dir, 'peers')) }));
        const off = ['BUGBOT', 'DEMONGUARD', 'FELGUARD', 'LOCKFILE_LANE', 'SPLIT', 'GROOM', 'MERGE_SWEEP', 'METRICS', 'RSI', 'GUARD_PINS', 'SEARCH_PACE', 'CIRCUIT', 'PREDISPATCH_PROBE', 'OVERFLOW', 'START_JITTER'];
        const env = { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: home, IMPS_HOME: join(home, 'imps'), IMPS_CODE: join(home, 'code'), IMPS_MACHINE: machine, SIM_DIR: dir,
            NINEROUTER_URL: `http://127.0.0.1:${server.address().port}`, NINEROUTER_KEY: 'test', IMPS_SIG_COOLING: '0', ...Object.fromEntries(off.map((k) => [`IMPS_${k}`, '0'])) };
        const p = spawn(process.execPath, [join(kit, 'dispatch.mjs')], { env, timeout: 60_000 });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (out += d));
        await new Promise((r) => { p.on('close', r); });
        return out;
    };
    return { dir, tick, issue: () => JSON.parse(readFileSync(join(dir, 'issue.json'), 'utf8')) };
}

const spent = JSON.stringify({ resources: { core: { remaining: 0, reset: Math.floor(Date.now() / 1000) + 600 } } });
for (const [name, flag, expected] of [['a provider 429 part-way through a run', '', /infra-fail/], ['a quota that runs out under the run', 'no-quota', /infra-fail/], ['a spent GitHub budget', 'limited', /core budget 0/], ["another machine's daily cap", 'peers', /"picked":\[\]/]]) {
    test(`${name} leaves the issue queued, not failed`, posix, async (t) => {
        const f = await fleet(t);
        if (flag) writeFileSync(join(f.dir, flag), flag === 'limited' ? spent : flag === 'peers' ? JSON.stringify([{ title: 'imps heartbeat: other', body: `| runs (24 h) | 100 |\n| reported at | ${new Date().toISOString()} |` }]) : '1');
        assert.match(await f.tick('desk1'), expected);
        assert.deepEqual(f.issue().labels, ['imp:ready']);
    });
}

test('a machine with no quota left claims nothing, and another machine takes the issue', posix, async (t) => {
    const f = await fleet(t);
    mkdirSync(join(f.dir, 'desk1', 'imps'), { recursive: true });
    const window = Math.floor(Date.now() / 86_400_000) * 86_400_000;
    writeFileSync(join(f.dir, 'desk1', 'imps', 'model_quota.json'), JSON.stringify({ 'p/m': { used: 1000, window } }));
    const out = [await f.tick('desk1'), await f.tick('desk1'), await f.tick('desk1')].join('');
    assert.equal(f.issue().comments.length, 1, 'only the brief: no claim comment');
    assert.deepEqual(f.issue().labels, ['imp:ready']);
    assert.equal(out.match(/"quota-spent"/g).length, 1, 'logged once');
    const second = await f.tick('desk2');
    assert.ok(f.issue().comments.some((c) => c.body.includes('desk2')), `desk2 claimed it; its cycle printed:\n${second}`);
});
