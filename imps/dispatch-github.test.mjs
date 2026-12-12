// dispatch-github.mjs imports dispatch-ctx.mjs, which runs at import, so it is tested in a child process with a temp
// IMPS_HOME. The search cache is seeded, so gh is never called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CTX = new URL('./dispatch-ctx.mjs', import.meta.url).href;
const GITHUB = new URL('./dispatch-github.mjs', import.meta.url).href;
const SCRIPT = `
const c = await import(${JSON.stringify(CTX)});
const { searchOwners } = await import(${JSON.stringify(GITHUB)});
const args = ['--state', 'open'];
for (const owner of c.queueOwners) {
    c.searchCache.put(['search', 'prs', '--owner', owner, ...args], JSON.stringify([{ repository: { name: 'kept' } }, { repository: { name: 'skipped' } }]));
    c.excludedRepos.add((owner + '/skipped').toLowerCase());
}
const hits = searchOwners('prs', args, { cache: true });
console.log(JSON.stringify({ owners: c.queueOwners.length, sync: Array.isArray(hits), repos: hits.map((h) => h.repo ?? null) }));
`;

test('cached searchOwners returns tagged hits synchronously and drops excluded repos', () => {
    const home = mkdtempSync(join(tmpdir(), 'search-'));
    try {
        const r = spawnSync(process.execPath, ['--input-type=module', '-e', SCRIPT, '--', '--dry-run'],
            { encoding: 'utf8', env: { ...process.env, IMPS_HOME: home, IMPS_GH_CACHE: '1' } });
        assert.equal(r.status, 0, r.stderr);
        const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
        assert.equal(out.sync, true);
        assert.equal(out.repos.length, out.owners);
        for (const repo of out.repos) assert.match(String(repo), /kept$/);
    } finally { rmSync(home, { recursive: true, force: true }); }
});
