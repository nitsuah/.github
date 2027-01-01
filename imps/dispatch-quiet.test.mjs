import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockedKeys, runnableCount, hitRepo, blockedDue, noteBlocked, stepTimeoutMs, watchStep, degradedSteps, runDegradedCycle } from './dispatch-quiet.mjs';

test('hitRepo: a row without a repo yields null, never "undefined"', () => {
    assert.equal(hitRepo({ repo: 'vhs' }), 'vhs');
    assert.equal(hitRepo({ repository: { name: 'fire' } }), 'fire');
    assert.equal(hitRepo({ number: 731 }), null);
    assert.equal(hitRepo(), null);
});

test('blocked-dep logs once per blocker set, again when it changes, and again after a day', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bd-'));
    const file = join(dir, 'b.json');
    const out = [];
    const t = (blk, now) => noteBlocked({ repo: 'vhs', number: 5 }, blk, { file, now, emit: (e) => out.push(e) });
    try {
        const b1 = [{ repo: 'vhs', number: 1 }];
        assert.equal(t(b1, 0), true);
        for (let i = 1; i < 50; i++) assert.equal(t(b1, i * 60_000), false);
        assert.equal(t([...b1, { owner: 'o', repo: 'x', number: 2 }], 3_000_000), true);
        assert.deepEqual(out.at(-1).on, ['vhs#1', 'o/x#2']);
        assert.equal(t(b1, 3_100_000), true);
        assert.equal(t(b1, 3_100_000 + 25 * 3600_000), true);
        assert.equal(out.length, 4);
        assert.equal(noteBlocked({ repo: 'a', number: 1 }, b1, { file, now: 0, dry: true, emit: () => {} }), true);
        assert.equal(JSON.parse(readFileSync(file, 'utf8'))['a#1'], undefined);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    assert.equal(blockedDue(undefined, 'x'), true);
});

test('step time box: 20 min for sibling scripts, none for fix rounds and imps, configurable', () => {
    assert.equal(stepTimeoutMs('felguard.mjs', {}, {}), 20 * 60_000);
    assert.equal(stepTimeoutMs('fix.mjs', {}, {}), 0);
    assert.equal(stepTimeoutMs(undefined, {}, {}), 0);
    assert.equal(stepTimeoutMs('groom-det.mjs', { IMPS_STEP_TIMEOUT_MS: '5000' }, {}), 5000);
    assert.equal(stepTimeoutMs('groom-det.mjs', {}, { stepTimeoutMs: 9000 }), 9000);
    assert.equal(stepTimeoutMs('groom-det.mjs', { IMPS_STEP_TIMEOUT_MS: 'x' }, {}), 20 * 60_000);
});

test('watchStep kills a step that outruns its box and reports exit 124 and a step-timeout event', async () => {
    const p = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    const events = [];
    const step = watchStep(p, { script: 'felguard.mjs', limit: 150, kill: (c) => c.kill(), emit: (e) => events.push(e) });
    const r = await new Promise((res) => p.on('close', (code) => res(step.finish(code, 'partial'))));
    assert.equal(r.code, 124);
    assert.match(r.out, /timed out after 150 ms/);
    assert.deepEqual([events[0].event, events[0].step], ['step-timeout', 'felguard.mjs']);
});

test('watchStep: a quick step is untouched, a slow one logs step-slow', () => {
    const ev = [];
    let t = 0;
    const mk = () => watchStep({}, { script: 'x.mjs', limit: 0, kill() {}, emit: (e) => ev.push(e), now: () => t });
    t = 0; const a = mk(); t = 5000;
    assert.deepEqual(a.finish(0, 'ok'), { code: 0, out: 'ok' });
    assert.equal(ev.length, 0);
    t = 0; const b = mk(); t = 90_000;
    assert.equal(b.finish(0, 'ok').code, 0);
    assert.equal(ev[0].event, 'step-slow');
});

test('9router down: the model-free steps run in order, honour switches, and a failure does not stop the rest', async () => {
    assert.deepEqual(degradedSteps({}).map((s) => s[1][0]), ['demonguard', 'felguard', 'lockfile-lane', 'splitter', 'groom-det', 'merge-sweep']);
    assert.deepEqual(degradedSteps({ IMPS_FELGUARD: '0', IMPS_GROOM: '0' }).map((s) => s[1][0]), ['demonguard', 'lockfile-lane', 'splitter', 'merge-sweep']);
    const calls = [], ev = [];
    const node = async (args, script) => { calls.push(script); if (script === 'felguard.mjs') return { code: 1, out: 'boom' }; if (script === 'splitter.mjs') throw new Error('x'); return { code: 0, out: '' }; };
    const ran = await runDegradedCycle({ node, env: {}, emit: (e) => ev.push(e) });
    assert.equal(calls.length, 6);
    assert.equal(ran.length, 5);
    assert.deepEqual(ev.map((e) => e.event), ['degraded-step-error', 'degraded-step-error', 'degraded-cycle']);
    assert.deepEqual(await runDegradedCycle({ node, dry: true }), []);
    assert.deepEqual(await runDegradedCycle({ node, env: { IMPS_DEGRADED: '0' } }), []);
});

test('wiring: dispatch.mjs uses blockedDep and runs the degraded cycle only for a main cycle with the router down', () => {
    const d = readFileSync(new URL('./dispatch.mjs', import.meta.url), 'utf8');
    assert.match(readFileSync(new URL('./dispatch-pick.mjs', import.meta.url), 'utf8'), /blockedDep\(i, blockers\); continue;/);
    assert.doesNotMatch(d, /event: 'blocked-dep'/);
    assert.match(d, /probe: lastRouterHealth \}\);\r?\n\s*if \(!sweepOnly && !overflow\) await degradedCycle\(\);[^\n]*\n\s*if \(!sweepOnly && !dry && routerLost\([^\n]*\n\s*process\.exit\(0\);/);
    const p = readFileSync(new URL('./dispatch-proc.mjs', import.meta.url), 'utf8');
    assert.match(p, /watchStep\(p, \{ script, limit: stepTimeoutMs\(script/);
    const s = readFileSync(new URL('./dispatch-sweeps.mjs', import.meta.url), 'utf8');
    assert.match(s, /const repo = hitRepo\(issue\);/);
});

test('noteBlocked forgets an issue once its blockers are gone', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'q-')), 'b.json'), issue = { repo: 'a', number: 1 };
    noteBlocked(issue, [{ repo: 'a', number: 0 }], { file });
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))), ['a#1']);
    noteBlocked(issue, [], { file });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {});
});

test('runnableCount: split, parked and blocked rows do not make the queue look full', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runnable-'));
    const file = join(dir, 'blocked-dep.json');
    const rows = [{ repo: 'a', number: 1, labels: [{ name: 'imp:ready' }] }, { repo: 'a', number: 2, labels: [{ name: 'imp:ready' }, { name: 'imp:split' }] }, { repo: 'b', number: 3, labels: [{ name: 'imp:ready' }] }];
    assert.equal(runnableCount(rows, file), 2, 'no blocked file yet');
    writeFileSync(file, JSON.stringify({ 'b#3': { sig: 'b#1', at: new Date().toISOString() } }));
    assert.equal(runnableCount(rows, file), 1);
    rmSync(dir, { recursive: true });
});

test('blockedKeys: only briefs noted as blocked in the last day count, so stale entries do not hide ready work', () => {
    const now = Date.parse('2026-12-25T12:00:00Z');
    const keys = blockedKeys({ 'a#1': { sig: 'a#0', at: '2026-12-25T01:00:00Z' }, 'b#2': { sig: 'b#1', at: '2026-12-23T01:00:00Z' }, 'c#3': {} }, now);
    assert.deepEqual([...keys], ['a#1']);
    assert.equal(blockedKeys(null).size, 0);
});
