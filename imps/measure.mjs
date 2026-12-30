#!/usr/bin/env node
// The fleet evaluation's tables (docs/FLEET-EVAL-2026-12-27.md) from this machine's ledger and run transcripts (#1111).
//   node measure.mjs [--since 24h|7d|2026-12-24|all] [--json]
// Counts first model runs only: fix rounds are not ledger rows. A run whose transcript is not on this machine
// still counts in the ledger tables; the transcript tables say how many runs they could read.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { rows } from './runner-ledger.mjs';
import { MEMO_MARK } from './runtest-memo.mjs';

const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b.text || '').join('\n') : '');

export function sinceMs(since = 'all', now = Date.now()) {
    if (since === 'all') return 0;
    const m = /^(\d+)([hd])$/.exec(since);
    const at = m ? now - Number(m[1]) * (m[2] === 'h' ? 3600e3 : 86400e3) : Date.parse(since);
    if (!Number.isFinite(at)) throw new Error(`--since ${since}: use 24h, 7d, a date or all`);
    return at;
}

/** What one transcript says: failed Edits by kind, repeated test calls, refusals, test/tool time and the last test result. */
export function readTranscript(events) {
    const t = { edits: 0, editFails: {}, testRepeats: 0, writeRefused: 0, commandsRefused: 0, testMs: 0, toolMs: 0, lastTest: null };
    const open = new Map();
    for (const e of events) {
        if (e.type === 'system' && e.subtype === 'permission_denied') t.commandsRefused++;
        for (const c of Array.isArray(e.message?.content) ? e.message.content : []) {
            if (c.type === 'tool_use') open.set(c.id, { name: c.name, at: e._ts, test: c.name === 'Bash' && /runtest\.mjs/.test(String(c.input?.command || '')) });
            if (c.type !== 'tool_result') continue;
            const use = open.get(c.tool_use_id);
            if (!use) continue;
            const out = text(c.content);
            const ms = e._ts - use.at || 0;
            if (use.test) t.testMs += ms; else t.toolMs += ms;
            if (use.name === 'Edit') {
                t.edits++;
                if (c.is_error) {
                    const kind = /String to replace not found/.test(out) ? 'text not found' : /No changes to make/.test(out) ? 'no change'
                        : /matches of the string to replace/.test(out) ? 'several matches' : /has not been read/.test(out) ? 'file not read' : 'other';
                    t.editFails[kind] = (t.editFails[kind] || 0) + 1;
                }
            }
            if (use.name === 'Write' && /This Write would replace all/.test(out)) t.writeRefused++;
            if (/will be denied every time/.test(out)) t.commandsRefused++;
            if (use.test) {
                if (out.includes(MEMO_MARK)) t.testRepeats++;
                const exit = [...out.matchAll(/^── test exit (\d+)/gm)].pop();
                if (exit) t.lastTest = Number(exit[1]) ? 'red' : 'green';
            }
        }
    }
    return t;
}

// A resumed run (model switch) continues in <id>.resume<n>.jsonl beside the first transcript.
function events(path) {
    if (!path || !existsSync(path)) return null;
    const stem = basename(path).replace(/\.jsonl$/, '');
    const parts = [path, ...readdirSync(dirname(path)).filter((f) => f.startsWith(`${stem}.resume`)).sort().map((f) => join(dirname(path), f))];
    return parts.flatMap((p) => readFileSync(p, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }));
}

const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const count = (xs) => xs.reduce((m, x) => ({ ...m, [x]: (m[x] || 0) + 1 }), {});
const gateKind = (reason) => String(reason).replace(/\b\d+\b/g, 'N').replace(/(outside scope|denied path|high-risk path|unresolved conflict marker in|no test in new test file) .*/, '$1');

export function measure(all, { from = 0, read = events } = {}) {
    const runs = all.filter((r) => r.metrics && r.metrics.end !== 'brief-broken' && (Date.parse(r.startedAt) || 0) >= from)
        .map((r) => { const ev = read(r.transcript); return { r, m: r.metrics, t: ev && readTranscript(ev), pass: Boolean(r.gate?.pass) }; });
    const seen = runs.filter((x) => x.t);
    const timedOut = runs.filter((x) => x.m.end === 'killed-timeout');
    const caps = runs.filter((x) => x.m.thinkCap);
    const byCaps = (lo, hi) => { const g = caps.filter((x) => x.m.thinkCap.capped >= lo && x.m.thinkCap.capped <= hi); return { runs: g.length, passed: g.filter((x) => x.pass).length }; };
    const side = (pass) => { const g = runs.filter((x) => x.pass === pass); return { runs: g.length, medianSeconds: Math.round(median(g.map((x) => x.m.durationMs || 0)) / 1000), medianTurns: median(g.map((x) => x.m.toolTurns || x.m.turns || 0)) }; };
    const fails = {};
    for (const x of seen) for (const [k, n] of Object.entries(x.t.editFails)) fails[k] = (fails[k] || 0) + n;
    const tokens = (k) => sum(runs.map((x) => x.m.tokens?.[k] || 0));
    return {
        runs: runs.length, passed: runs.filter((x) => x.pass).length, timedOut: timedOut.length,
        timedOutLastTest: count(timedOut.filter((x) => x.t).map((x) => x.t.lastTest || 'never ran')),
        ends: count(runs.map((x) => x.m.end)), passing: side(true), failing: side(false),
        gateFailures: count(runs.filter((x) => x.r.gate && !x.pass).flatMap((x) => [...new Set((x.r.gate.reasons || []).map(gateKind))])),
        thinkCap: { requests: sum(caps.map((x) => x.m.thinkCap.requests)), capped: sum(caps.map((x) => x.m.thinkCap.capped)), atMost2: byCaps(0, 2), from3to6: byCaps(3, 6), atLeast7: byCaps(7, Infinity) },
        transcripts: seen.length, totalMs: sum(seen.map((x) => x.m.durationMs || 0)), testMs: sum(seen.map((x) => x.t.testMs)), toolMs: sum(seen.map((x) => x.t.toolMs)),
        edits: sum(seen.map((x) => x.t.edits)), editFails: fails, testRepeats: sum(seen.map((x) => x.t.testRepeats)),
        writeRefused: sum(seen.map((x) => x.t.writeRefused)), writeRefusedRuns: seen.filter((x) => x.t.writeRefused).length,
        commandsRefused: sum(seen.map((x) => x.t.commandsRefused)), commandsRefusedRuns: seen.filter((x) => x.t.commandsRefused).length,
        tokens: { metered: runs.filter((x) => x.m.tokens?.input || x.m.tokens?.output).length, input: tokens('input'), output: tokens('output') },
    };
}

export function render(s) {
    const pct = (a, b) => (b ? `${a} (${Math.round((100 * a) / b)}%)` : String(a));
    const list = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
    const table = (title, body) => [`## ${title}`, '', '| | |', '|---|---|', ...body.map(([k, v]) => `| ${k} | ${v} |`), ''];
    const c = s.thinkCap, model = Math.max(0, s.totalMs - s.testMs - s.toolMs);
    const share = (ms) => `${s.totalMs ? Math.round((100 * ms) / s.totalMs) : 0}%`;
    return [
        ...table('Runs', [
            ['Runs', s.runs], ['Passed the gate', pct(s.passed, s.runs)], ['Stopped by the time limit', pct(s.timedOut, s.runs)],
            ['Of those, last test run', list(s.timedOutLastTest)], ['Time on model / tests / other tools', `${share(model)} / ${share(s.testMs)} / ${share(s.toolMs)}`],
            ['Passing runs, median', `${s.passing.medianSeconds} s, ${s.passing.medianTurns} turns`], ['Failing runs, median', `${s.failing.medianSeconds} s, ${s.failing.medianTurns} turns`],
            ['Gate failures', list(s.gateFailures)], ['Run ends', list(s.ends)],
        ]),
        ...table(`Where the time and turns go (${s.transcripts} of ${s.runs} transcripts on this machine)`, [
            ['Requests capped', pct(c.capped, c.requests)], ['Capped replies per run', s.runs ? (c.capped / s.runs).toFixed(1) : 0],
            ['Passed, by caps in the run', `at most 2: ${c.atMost2.passed} of ${c.atMost2.runs}; 3-6: ${c.from3to6.passed} of ${c.from3to6.runs}; 7 or more: ${c.atLeast7.passed} of ${c.atLeast7.runs}`],
            ['Failed Edits', `${pct(sum(Object.values(s.editFails)), s.edits)} of ${s.edits}: ${list(s.editFails)}`],
            ['Tests run again with nothing changed', s.testRepeats], ['Whole-file Write refused', `${s.writeRefused} in ${s.writeRefusedRuns} runs`],
            ['Commands refused', `${s.commandsRefused} in ${s.commandsRefusedRuns} runs`],
            ['Tokens in / out', s.tokens.metered ? `${s.tokens.input} / ${s.tokens.output} (${s.tokens.metered} metered runs)` : 'the router reported none'],
        ]),
    ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { values: o } = parseArgs({ options: { since: { type: 'string', default: 'all' }, json: { type: 'boolean', default: false } } });
    const s = measure(rows(), { from: sinceMs(o.since) });
    console.log(o.json ? JSON.stringify(s) : render(s));
}
