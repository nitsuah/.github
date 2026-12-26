import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runnerRuns, buildLine, redAfterMerge, main } from './swarm-ledger.mjs';

const SINCE = '2026-12-18T00:00:00Z';
const pr = (number, branch, extra = {}) => ({ number, title: `t${number}`, headRefName: branch, state: 'MERGED', createdAt: '2026-12-18T01:00:00Z', mergedAt: '2026-12-18T02:00:00Z', closedAt: '2026-12-18T02:00:00Z', mergeCommit: { oid: `sha${number}` }, ...extra });
const FILES = [
    { name: 'vhs-10.log', text: 'work\nexit=0\n' },
    { name: 'vhs-11.log', text: 'work\nexit=1\n' },
    { name: 'vhs-11-fix.log', text: 'again\nexit=0\n' },
    { name: 'vhs-12.log', text: 'killed, no exit line\n' },
    { name: 'farm-3j-5.log', text: 'x\nexit=0\n' },
    { name: 'vhs-10.summary.md', text: 'ignored' },
];

test('runner logs: pass is a final exit=0; repo names with dashes and tags are parsed; other repos are ignored', () => {
    const runs = runnerRuns('vhs', FILES);
    assert.deepEqual(runs.map((r) => [r.id, r.tag, r.pass]), [[10, '', true], [11, '', false], [11, 'fix', true], [12, '', false]]);
    assert.equal(runnerRuns('farm-3j', FILES).length, 1);
});

test('the line has every field lead.sh uses and counts from GitHub state', () => {
    const prs = [
        pr(100, 'swarm/10'), pr(101, 'swarm/11'), pr(102, 'imp/12', { state: 'CLOSED', mergedAt: null }), pr(103, 'swarm/99', { state: 'OPEN', mergedAt: null, closedAt: null }),
        pr(104, 'feature/x'), pr(105, 'revert-100', { title: 'Revert "t100"' }), pr(90, 'swarm/9', { createdAt: '2026-12-01T00:00:00Z', mergedAt: '2026-12-01T01:00:00Z', closedAt: '2026-12-01T01:00:00Z' }),
    ];
    const l = buildLine({ repo: 'nitsuah/vhs', since: SINCE, prs, runs: runnerRuns('vhs', FILES), mainRed: [101], lead: 'sonnet', notes: 'n', date: '2026-12-18' });
    assert.deepEqual(Object.keys(l).slice(0, 11), ['date', 'repo', 'lead', 'items', 'merged', 'runner_pass', 'runner_fail', 'runner_relaunch', 'lead_direct', 'blocked', 'opened']);
    assert.equal(l.items, 4);
    assert.equal(l.merged, 2); // 100 and 101; 104 is not a swarm branch; 90 is before --since
    assert.equal(l.runner_pass, 2); assert.equal(l.runner_fail, 2); assert.equal(l.runner_relaunch, 1);
    assert.equal(l.lead_direct, 1); // swarm/99 has no runner log
    assert.deepEqual(l.blocked, [103]);
    assert.deepEqual(l.reverts, [105]);
    assert.deepEqual([l.merged_imp, l.closed_imp], [prs.filter((p) => p.headRefName.startsWith('imp/') && p.mergedAt > SINCE).length, prs.filter((p) => p.headRefName.startsWith('imp/') && p.state === 'CLOSED' && !p.mergedAt).length]);
    assert.equal(l.closed_unmerged, 1);
    assert.deepEqual(l.main_red_after, [101]);
    assert.equal(l.notes, 'n');
});

test('main red after a merge is read from the merge commit check runs', async () => {
    const run = (args) => {
        if (args[1].includes('commits?sha=main')) return { code: 0, out: JSON.stringify([{ sha: 'sha7' }, { sha: 'sha8' }]) };
        return { code: 0, out: JSON.stringify({ check_runs: [{ conclusion: args[1].includes('sha7') ? 'failure' : 'success' }] }) };
    };
    assert.deepEqual(await redAfterMerge('o/r', [pr(7, 'swarm/1'), pr(8, 'swarm/2')], run), [7]);
});

test('CLI prints the line, appends it with --write, and refuses missing args or a failed pr list', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sl-'));
    try {
        mkdirSync(join(home, 'pmo', 'swarm'), { recursive: true }); mkdirSync(join(home, 'swarm'));
        writeFileSync(join(home, 'pmo', 'swarm', 'vhs-10.log'), 'x\nexit=0\n');
        const run = (a) => (a[0] === 'pr' ? { code: 0, out: JSON.stringify([pr(100, 'swarm/10')]) } : { code: 0, out: JSON.stringify({ check_runs: [] }) });
        const out = [];
        assert.equal(await main(['nitsuah/vhs', '--since', '2000-01-01T00:00:00Z', '--notes', 'hi', '--write'], { run, print: (s) => out.push(s), home, now: new Date('2026-12-18T12:00:00Z') }), 0);
        const line = JSON.parse(readFileSync(join(home, 'swarm', 'ledger.jsonl'), 'utf8'));
        assert.deepEqual([line.repo, line.merged, line.runner_pass, line.lead_direct, line.date], ['vhs', 1, 1, 0, '2026-12-18']);
        assert.equal(await main(['nitsuah/vhs'], { run, print: () => {}, home }), 2);
        assert.equal(await main(['nitsuah/vhs', '--since', SINCE], { run: () => ({ code: 1, out: '' }), print: () => {}, home }), 2);
    } finally { rmSync(home, { recursive: true, force: true }); }
});
