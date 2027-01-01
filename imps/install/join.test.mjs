// node --test imps/install/join.test.mjs   (needs pwsh; skipped without it)
// The whole join, and the bootstrap before it, against fakes (join.harness.ps1): nothing on the machine that runs this changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const harness = join(dirname(fileURLToPath(import.meta.url)), 'join.harness.ps1');
const skip = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status !== 0 && 'pwsh not found';
const ALL = ['git', 'node', 'gh', 'docker', 'claude', 'winget'];

function machine(t) {
  const root = mkdtempSync(join(tmpdir(), 'join-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8').replace(/^\uFEFF/, '') : '');
  return {
    root,
    read,
    json: (p) => JSON.parse(read(p)),
    put(p, text) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); },
    run(scenario) {
      rmSync(join(root, 'calls.txt'), { force: true });
      const r = spawnSync('pwsh', ['-NoProfile', '-File', harness, '-Root', root, '-Scenario', JSON.stringify(scenario)], { encoding: 'utf8' });
      return { code: r.status, out: r.stdout + r.stderr, calls: read('calls.txt') };
    },
  };
}

test('a PC with nothing installed gets the tools, then joins as a worker', { skip }, (t) => {
  const m = machine(t);
  m.run({ have: [], params: { Install: true } });
  const r = m.run({ have: ALL, params: {} });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(m.json('home/config.json').roles, ['dispatch']);
  assert.equal(m.json('user-env.json').NINEROUTER_URL, 'http://localhost:20128/v1');
  assert.ok(existsSync(join(m.root, 'home/runs.jsonl')), 'warlock needs a ledger');
  assert.match(r.calls, /gh auth setup-git/);
  assert.match(r.calls, /setup\.ps1/);
  assert.match(r.out, /doctor\.ps1/);
});

test('claude on PATH is not enough: npm installs the binary the runner starts, with its install script allowed', { skip }, (t) => {
  const m = machine(t);
  const r = m.run({ have: ['git', 'node', 'gh', 'docker', 'npm'], params: { Install: true } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.calls, /npm install -g --allow-scripts=@anthropic-ai\/claude-code/);
});

test('a rerun keeps the config and the key, and reports repos it could not clone', { skip }, (t) => {
  const m = machine(t);
  const first = m.run({ have: ALL });
  assert.match(first.out, /nitsuah\/gone/);
  const again = m.run({ have: ALL, beats: ['imps heartbeat: NEWPC'] });
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /kept .*config\.json/);
  assert.match(again.out, /broken \(no commit/);
  assert.doesNotMatch(again.calls, /read-host|security-program/);
});

test('a half-finished setup with a config without roles is replaced; a machine with run history is refused', { skip }, (t) => {
  const m = machine(t);
  m.put('home/config.json', '{"rsi":true}');
  assert.equal(m.run({ have: ALL }).code, 0);
  assert.deepEqual(m.json('home/config.json').roles, ['dispatch']);
  assert.equal(m.json('home/config.json.bak').rsi, true);
  const control = machine(t);
  control.put('home/config.json', '{"rsi":true}');
  control.put('home/runs.jsonl', '{}\n');
  const r = control.run({ have: ALL });
  assert.equal(r.code, 1);
  assert.match(r.out, /control PC/);
  assert.doesNotMatch(r.calls, /setenv|setup\.ps1|powercfg/);
});

test('-Check writes nothing', { skip }, (t) => {
  const m = machine(t);
  const r = m.run({ have: ALL, params: { Check: true } });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.calls, /setenv|setup\.ps1|powercfg|config --global|repo clone|setup-git/);
  assert.equal(existsSync(join(m.root, 'home')), false);
});

test('an unreachable router says what to check and changes nothing', { skip }, (t) => {
  const m = machine(t);
  const r = m.run({ have: ALL, routerDown: true, params: { RouterUrl: 'http://CONTROLPC:20128' } });
  assert.equal(r.code, 1);
  assert.match(r.out, /Test-NetConnection controlpc -Port 20128/i);
  assert.match(r.out, /firewall/);
  assert.doesNotMatch(r.calls, /setenv/);
});

test('a refused key is forgotten so the rerun asks again', { skip }, (t) => {
  const m = machine(t);
  const r = m.run({ have: ALL, badKey: true });
  assert.equal(r.code, 1);
  assert.match(r.out, /refused that key/);
  assert.equal(m.json('user-env.json').NINEROUTER_KEY, undefined);
});

const MAIN = { have: ALL, max: true, params: { Main: true } };

test('-Main: makes the 9router .env, starts it pinned, and this PC runs every loop', { skip }, (t) => {
  const m = machine(t);
  const first = m.run(MAIN);
  assert.equal(first.code, 1, first.out);
  assert.match(first.out, /running but empty/);
  assert.doesNotMatch(first.calls, /read-host|setup\.ps1/, 'no key is asked for before there can be one');
  const env = m.read('code/9router/.env');
  const r = m.run(MAIN);
  assert.equal(r.code, 0, r.out);
  const made = [...env.matchAll(/^(\w+)=([0-9a-f]{24,})\r?$/gm)];
  assert.deepEqual(made.map((x) => x[1]), ['JWT_SECRET', 'API_KEY_SECRET', 'MACHINE_ID_SALT', 'INITIAL_PASSWORD']);
  assert.equal(new Set(made.map((x) => x[2])).size, 4, 'each is its own random value');
  for (const [, , value] of made) assert.ok(!(first.out + first.calls + r.out + r.calls).includes(value), 'no secret is printed');
  assert.match(r.calls, /docker compose --project-directory .*9router up -d/);
  const override = m.read('code/9router/docker-compose.override.yml');
  assert.match(override, /EMPTY_PEEK_DEADLINE_MS: "4000"/);
  assert.equal(override.match(/image: \S+@sha256:[0-9a-f]{64}/g).length, 2, 'both images are pinned');
  assert.match(override, /ports: !override \["127\.0\.0\.1:20128:20128"\]/);
  assert.match(first.calls, /git -C .*9router checkout -q [0-9a-f]{40}/);
  assert.equal(m.json('user-env.json').NINEROUTER_URL, 'http://127.0.0.1:20128/v1');
  assert.equal(m.json('home/config.json').roles, undefined, 'no roles means all of them');
  const { rsi, feedPaused, feedDailyCap, cooldownMs, dailyCap } = m.json('home/config.json');
  assert.deepEqual({ rsi, feedPaused, feedDailyCap, cooldownMs, dailyCap }, { rsi: false, feedPaused: false, feedDailyCap: 8, cooldownMs: 14400000, dailyCap: 150 });
  assert.equal(m.json('user-env.json').IMPS_LOCKFILE_LANE, undefined);
  assert.match(r.calls, /setup\.ps1 .*WithGroomer/);
  assert.match(r.calls, /repo clone nitsuah\/security-program/);
  assert.match(m.run({ ...MAIN, beats: ['imps heartbeat: NEWPC'] }).out, /kept .*config\.json/);
  assert.equal(m.read('code/9router/.env'), env, 'a rerun keeps the file');
});

test('-Main: a 9router that already runs on this PC is used as it is', { skip }, async (t) => {
  const listener = createServer().listen(20128, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => listener.close());
  const r = machine(t).run(MAIN);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /already runs here/);
  assert.doesNotMatch(r.calls, /clone.*9router|docker compose/);
});

test('-Main: a 9router without MAX or without the key says to import the backup', { skip }, (t) => {
  for (const s of [{ max: false }, { badKey: true }]) {
    const m = machine(t);
    m.put('code/9router/.env', 'x');
    const r = m.run({ ...MAIN, ...s });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /import the database exported/);
    assert.doesNotMatch(r.calls, /setup\.ps1/);
  }
});

test('-Main -From: takes over the packed state with this PC\'s paths, once', { skip }, (t) => {
  const m = machine(t);
  m.put('code/9router/.env', 'x');
  m.put('pack/imps-home/config.json', JSON.stringify({ feedDailyCap: 24, owners: ['nitsuah'], runnerPath: 'C:/old/runner', kitCodePath: 'C:/old/kit', codePath: 'C:/old' }));
  m.put('pack/imps-home/runs.jsonl', '{"id":"old"}\n');
  const go = { ...MAIN, params: { Main: true, From: join(m.root, 'pack') } };
  const r = m.run(go);
  assert.equal(r.code, 0, r.out);
  const cfg = m.json('home/config.json');
  assert.deepEqual([cfg.feedDailyCap, cfg.owners, cfg.runnerPath, cfg.kitCodePath], [24, ['nitsuah'], undefined, undefined]);
  assert.equal(cfg.codePath, join(m.root, 'code'));
  m.put('home/runs.jsonl', '{"id":"old"}\n{"id":"new"}\n');
  assert.match(m.run(go).out, /already has imps history/);
  assert.match(m.read('home/runs.jsonl'), /"new"/);
});

test('-Main refuses a worker PC, a remote router and a folder that is no handoff', { skip }, (t) => {
  const m = machine(t);
  assert.equal(m.run({ ...MAIN, params: { Main: true, RouterUrl: 'http://OLD:20128' } }).code, 1);
  assert.match(m.run({ ...MAIN, params: { Main: true, From: m.root } }).out, /handoff\.ps1/);
  m.put('home/config.json', '{"roles":["dispatch"]}');
  const r = m.run(MAIN);
  assert.equal(r.code, 1);
  assert.match(r.out, /set up as a worker/);
  assert.doesNotMatch(r.calls, /compose|setenv|setup\.ps1/);
});

test('handoff packs history and settings, never a token, log or transcript', { skip }, (t) => {
  const m = machine(t);
  for (const f of ['config.json', 'runs.jsonl', 'briefs/a.md', 'pmo/goal.log']) m.put('old/' + f, '{}');
  for (const f of ['gh_token', 'auth.json', 'x-secret.json', 'pmo/gh_token', 'pmo/.env', 'hourly.log', 'runs/a.jsonl', 'runs.jsonl.1.tmp']) m.put('old/' + f, 'no');
  m.put('old/briefs/leak.md', 'token ' + 'ghp_' + 'a'.repeat(36));
  const pack = () => spawnSync('pwsh', ['-NoProfile', '-File', join(dirname(harness), 'handoff.ps1'), '-To', join(m.root, 'pack'), '-HomePath', join(m.root, 'old'), '-Tasks', 'no-such-task', '-Force'], { encoding: 'utf8' });
  const r = pack();
  if (process.platform !== 'win32') return; // Get-ScheduledTask is Windows only
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /left out leak\.md/);
  const files = readdirSync(join(m.root, 'pack'), { recursive: true }).map((f) => String(f).replaceAll('\\', '/')).filter((f) => /\./.test(f) || /token/.test(f)).sort();
  assert.deepEqual(files, ['imps-home/briefs/a.md', 'imps-home/config.json', 'imps-home/pmo/goal.log', 'imps-home/runs.jsonl']);
  assert.equal(pack().status, 2, 'an existing pack is not overwritten');
});

const boot = (extra) => ({ script: 'bootstrap', params: { RouterUrl: 'http://CONTROLPC:20128' }, ...extra });

test('bootstrap: from a bare PC it stops for the WSL restart, then installs everything and hands over to join', { skip }, (t) => {
  const m = machine(t);
  const first = m.run(boot({ have: ['winget', 'wsl'], noWsl: true }));
  assert.equal(first.code, 2, first.out);
  assert.match(first.out, /RESTART/);
  assert.match(first.calls, /start wsl\.exe/);
  assert.doesNotMatch(first.calls, /winget install/);
  const r = m.run(boot({ have: ['wsl'], signedOut: true }));
  assert.equal(r.code, 0, r.out);
  for (const id of ['Git.Git', 'GitHub.cli', 'Microsoft.PowerShell', 'OpenJS.NodeJS.LTS', 'Docker.DockerDesktop']) assert.ok(r.calls.includes(id), id);
  assert.match(r.calls, /auth login .*--scopes workflow/);
  assert.match(r.calls, /git clone -q https:\/\/github\.com\/nitsuah\/\.github\.git/);
  assert.match(r.calls, /pwsh .*join\.ps1 -RouterUrl http:\/\/CONTROLPC:20128/);
});

test('bootstrap: virtualization off or Docker not running says what to do; -Check installs nothing', { skip }, (t) => {
  const m = machine(t);
  assert.match(m.run(boot({ have: ['winget', 'wsl'], noVirtualization: true })).out, /SVM Mode/);
  const down = m.run(boot({ have: [...ALL, 'pwsh', 'wsl'], dockerDown: true }));
  assert.equal(down.code, 2, down.out);
  assert.match(down.out, /accept the terms/);
  const check = m.run(boot({ have: ['winget', 'wsl'], params: { Check: true } }));
  assert.match(check.out, /Not installed yet/);
  assert.doesNotMatch(check.calls, /winget install|start |clone/);
});

const TOKEN = 'ab'.repeat(32);
const local = (extra) => ({ have: ALL, params: { LocalModel: true }, ...extra });
const withNode = (t) => {
  const m = machine(t);
  m.put('code/motor-pool/.env.model-node', `MODEL_NODE_TOKEN=${TOKEN}\nMODEL_NODE_PORT=11435\nMODEL_NODE_CONTEXT=32768\n`);
  return m;
};

test('-LocalModel uses the model node and never prints its token', { skip }, (t) => {
  const m = withNode(t);
  const r = m.run(local({ trial: 0 }));
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes(TOKEN) && !r.calls.includes(TOKEN));
  assert.doesNotMatch(r.calls, /read-host/);
  const env = m.json('user-env.json');
  assert.deepEqual([env.NINEROUTER_URL, env.NINEROUTER_KEY, env.IMPS_CLI_CONTEXT_TOKENS], ['http://127.0.0.1:11435/v1', TOKEN, '32768']);
  const cfg = m.json('home/config.json');
  assert.deepEqual([cfg.model, cfg.concurrency, cfg.roles], ['local-coder:30b', 1, ['dispatch']]);
  assert.match(r.calls, /node .*model-trial\.mjs --write/);
});

test('a model the trial does not pass for code writes no code, until a later run passes it', { skip }, (t) => {
  const m = withNode(t);
  for (const [trial, why] of [[3, /reviews only/], [4, /neither/], [1, /trial failed/]]) {
    const r = m.run(local({ trial }));
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(m.json('home/config.json').roles, [], r.out);
    assert.match(r.out, why);
    assert.match(r.out, /-RouterIp/);
  }
  m.run(local({ trial: 0 }));
  assert.deepEqual(m.json('home/config.json').roles, ['dispatch']);
});

test('-LocalModel stops before writing when the node is missing or its gate refuses an imp', { skip }, (t) => {
  const none = machine(t).run(local());
  assert.equal(none.code, 1);
  assert.match(none.out, /model-node\.ps1/);
  const r = withNode(t).run(local({ gateNoMessages: true }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /\/v1\/v1\/messages with x-api-key/);
  assert.doesNotMatch(r.calls, /setenv/);
});

test('doctor -Live passes only when a task sees everything and the model replies', { skip }, (t) => {
  const all = ['router http://router/v1', 'router-key', 'node', 'git', 'gh', 'docker', 'gh-auth'];
  const good = machine(t).run({ script: 'live', taskSees: all });
  assert.equal(good.code, 0, good.out);
  assert.match(good.calls, /claude http:\/\/router\/v1 .*--model MAX/);
  assert.match(good.calls, /schtasks \/Delete \/TN imps-probe/);
  const bad = machine(t).run({ script: 'live', taskSees: ['router http://localhost:20128/v1', ...all.slice(2)], silent: true });
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /cannot see: router http:\/\/router\/v1, router-key/);
  assert.match(bad.out, /no reply on MAX/);
});

test('bootstrap passes -Main and -From on to join', { skip }, (t) => {
  const m = machine(t);
  const r = m.run({ script: 'bootstrap', have: [...ALL, 'pwsh', 'wsl'], params: { Main: true, From: 'D:/pack' } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.calls, /join\.ps1 -Main -From D:\/pack/);
});
