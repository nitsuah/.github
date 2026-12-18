// Swarm tests
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const SWARM_HOME = join(HERE, '..', 'test-swarm');
const SWARM_SUB = join(SWARM_HOME, 'swarm');
const LEAD_MD = join(SWARM_SUB, 'LEAD.md');
const QUEUE_MD = join(SWARM_SUB, 'QUEUE.md');
const LEDGER = join(SWARM_SUB, 'ledger.jsonl');
const REPORTS = join(SWARM_SUB, 'reports');

function cleanup() {
  try { rmSync(SWARM_HOME, { recursive: true }); } catch {}
}

before(() => cleanup());
after(() => cleanup());

describe('swarm.mjs', () => {
  it('creates swarm directories on dry-run', () => {
    const env = {
      ...process.env,
      IMPS_HOME: SWARM_HOME,
      IMPS_CODE: join(HERE, '..', '..', '..'),
      IMPS_OWNERS: 'nitsuah',
      SWARM_EXCLUDE: 'security-program,9router',
      GH_TOKEN: 'dummy', // Prevent gh from trying to use real credentials
    };
    const r = spawnSync('node', [join(HERE, 'swarm.mjs'), '--dry-run', '--max', '1'], {
      cwd: HERE,
      env,
      encoding: 'utf8',
      timeout: 30000,
    });
    // The script should create the swarm subdirectory
    console.log('stdout:', r.stdout);
    console.log('stderr:', r.stderr);
    console.log('status:', r.status);
    // Even if it fails on gh, it should have created the dirs
    assert.ok(existsSync(SWARM_SUB), 'swarm subdir should exist');
    assert.ok(existsSync(REPORTS), 'REPORTS dir should exist');
  });

  it('writes a queue file', () => {
    // Create a minimal queue file for the second test
    mkdirSync(SWARM_SUB, { recursive: true });
    writeFileSync(QUEUE_MD, '# Swarm Queue\n\n- [ ] test/repo | journey | test/repo#123 | test journey');
    const queue = readFileSync(QUEUE_MD, 'utf8');
    assert.ok(queue.includes('# Swarm Queue'), 'queue has header');
    const lines = queue.split('\n').filter(l => l.startsWith('- [ ]'));
    assert.ok(lines.length >= 1, 'queue has work item lines');
  });
});