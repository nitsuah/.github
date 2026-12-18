#!/usr/bin/env node
// Swarm: one Sonnet lead per owned repo, 9router runners write code, Haiku for read sweeps.
// Brief: ~/.imps/swarm/LEAD.md, queue: ~/.imps/swarm/QUEUE.md, ledger: ~/.imps/swarm/ledger.jsonl
// Run 4 leads at a time. Never include security-program or 9router.
// node swarm.mjs [--repos fire,vigil] [--max 4] [--dry-run] [--only lead|runner|all]
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, readdirSync, statSync, renameSync, unlinkSync } from 'node:fs';
import { homedir, uptime, hostname } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { roleGate } from './roles.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME = process.env.IMPS_HOME || join(homedir(), '.imps');
const CODE = process.env.IMPS_CODE || join(homedir(), 'code');
const SWARM_HOME = join(HOME, 'swarm');
const LEAD_MD = join(SWARM_HOME, 'LEAD.md');
const QUEUE_MD = join(SWARM_HOME, 'QUEUE.md');
const LEDGER = join(SWARM_HOME, 'ledger.jsonl');
const REPORTS = join(SWARM_HOME, 'reports');
const LOCK = join(HOME, 'swarm.lock');
const STALE_LOCK_MS = 4 * 3600_000;

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const reposArg = opt('repos');
const maxLeads = Number(opt('max', '4'));
const dry = args.includes('--dry-run');
const only = opt('only', 'all');

function log(obj) { console.log(JSON.stringify({ at: new Date().toISOString(), ...obj })); }
function gh(a, input) { return spawnSync('gh', a, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] }); }
function ghJson(a) { const r = gh(a); return r.code ? null : JSON.parse(r.stdout || 'null'); }
function read(p) { try { return readFileSync(p, 'utf8'); } catch { return null; } }
function write(p, c) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, c); }
function append(p, c) { mkdirSync(dirname(p), { recursive: true }); appendFileSync(p, c + '\n'); }
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function readLock(p) { try { const t = readFileSync(p, 'utf8'); return JSON.parse(t); } catch { return null; } }
function lockIsStale(st) { if (!st) return true; const mtime = st.mtimeMs || Date.parse(st.startedAt || 0); return Date.now() - mtime > STALE_LOCK_MS || !alive(st.pid); }
function acquire(p, info) { if (dry) return true; const st = readLock(p); if (st && !lockIsStale(st)) return false; writeFileSync(p + '.tmp', JSON.stringify({ ...info, mtimeMs: Date.now() })); try { renameSync(p + '.tmp', p); } catch { return false; } return true; }
function release(p, info) { if (dry) return; const st = readLock(p); if (st && st.pid === info.pid) unlinkSync(p); }

if (!roleGate('swarm', { name: 'swarm' })) process.exit(0);
const lockInfo = { pid: process.pid, host: hostname(), startedAt: new Date().toISOString() };
if (!acquire(LOCK, lockInfo)) { log({ event: 'skip', reason: 'swarm lock held by another cycle' }); process.exit(0); }
process.on('exit', () => release(LOCK, lockInfo));

mkdirSync(SWARM_HOME, { recursive: true });
mkdirSync(REPORTS, { recursive: true });

const OWNERS = (process.env.IMPS_OWNERS || 'nitsuah,Nitsuah-Labs').split(',');
const EXCLUDE = new Set((process.env.SWARM_EXCLUDE || 'security-program,9router,opencut-classic,gods-eye-view,initiative-opensource-release,windirstat-mcp').split(',').map(s => s.toLowerCase()));

function repos() {
  const out = [];
  for (const o of OWNERS) {
    const list = ghJson(['repo', 'list', o, '--source', '--no-archived', '-L', '200', '--json', 'name,nameWithOwner,visibility,defaultBranchRef']);
    if (!list) continue;
    for (const r of list) if (!EXCLUDE.has(r.name.toLowerCase())) out.push({ full: r.nameWithOwner, vis: r.visibility, branch: r.defaultBranchRef?.name || 'main' });
  }
  return out;
}

function readLead() { return read(LEAD_MD) || ''; }
function readQueue() { return read(QUEUE_MD) || ''; }
function writeQueue(body) { write(QUEUE_MD, body); }

function pickWork(allRepos) {
  const lead = readLead();
  const queue = readQueue();
  const leadMd = lead || '# Swarm Lead Brief\n\nNo LEAD.md yet. Create one with: work items, priority order, per-repo conventions, and the "Pattern notes" section to fold back.\n';
  // For now, pick from TASKS.md and bot:journey/bot:repo-health issues the imps aren't covering
  const work = [];
  for (const r of allRepos) {
    // bot:journey
    const journeys = ghJson(['issue', 'list', '-R', r.full, '--state', 'open', '--label', 'bot:journey', '-L', '10', '--json', 'number,title,updatedAt']);
    if (journeys) for (const j of journeys) work.push({ repo: r.full, type: 'journey', ref: `${r.full}#${j.number}`, title: j.title, priority: 'P1' });
    // bot:repo-health
    const health = ghJson(['issue', 'list', '-R', r.full, '--state', 'open', '--label', 'bot:repo-health', '-L', '5', '--json', 'number,title,updatedAt']);
    if (health) for (const h of health) work.push({ repo: r.full, type: 'health', ref: `${r.full}#${h.number}`, title: h.title, priority: 'P1' });
    // TASKS.md P0/P1
    try {
      const tasks = ghJson(['api', `repos/${r.full}/contents/docs/TASKS.md`]);
      if (tasks?.content) {
        const txt = Buffer.from(tasks.content, 'base64').toString('utf8');
        const lines = txt.split('\n');
        for (const l of lines) {
          if (/^\s*- \[ \]\s*(P0|P1)/i.test(l)) work.push({ repo: r.full, type: 'task', ref: `${r.full}#TASK`, title: l.slice(0, 120), priority: 'P0' });
        }
      }
    } catch {}
  }
  // Sort: P0 first, then by repo
  work.sort((a, b) => (a.priority === 'P0' && b.priority !== 'P0') ? -1 : (b.priority === 'P0' && a.priority !== 'P0') ? 1 : a.repo.localeCompare(b.repo));
  return work.slice(0, maxLeads * 2);
}

function launchLead(repo, workItem) {
  const base = readLead();
  const brief = `${base}\n\n## This lead's work\nRepo: ${repo}\nTask: ${workItem.title}\nRef: ${workItem.ref}\nType: ${workItem.type}\n\nRun the work. Hand code to 9router via launch.sh. Use Haiku only for read sweeps. Fold pattern notes back into LEAD.md.`;
  const taskFile = join(SWARM_HOME, `lead-${repo.replace('/', '__')}-${Date.now()}.md`);
  write(taskFile, brief);
  if (dry) { log({ event: 'dry-run', action: 'lead', repo, taskFile, work: workItem.ref }); return; }
  const r = spawnSync('bash', ['-c', `cd "${CODE}" && ~/.imps/pmo/bin/launch.sh "${repo}" "${workItem.ref}" "${taskFile}" "lead" 30 code`], { encoding: 'utf8', timeout: 60000, stdio: 'inherit' });
  log({ event: 'lead-launched', repo, work: workItem.ref, code: r.status });
}

function main() {
  const allRepos = repos();
  log({ event: 'swarm-start', repos: allRepos.length, maxLeads });
  const work = pickWork(allRepos);
  log({ event: 'picked', count: work.length });
  const now = new Date().toISOString();
  const queueBody = `# Swarm Queue (${now})\n\n` + work.map(w => `- [ ] ${w.repo} | ${w.type} | ${w.ref} | ${w.title}`).join('\n');
  writeQueue(queueBody);
  if (dry) { log({ event: 'dry-run-complete', queue: queueBody }); return; }
  let launched = 0;
  for (const w of work) {
    if (launched >= maxLeads) break;
    launchLead(w.repo, w);
    launched++;
  }
  log({ event: 'swarm-done', launched, picked: work.length });
}

try { main(); } catch (e) { log({ event: 'error', error: e.message }); process.exit(1); }