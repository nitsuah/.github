#!/usr/bin/env node
// One Claude Code statusLine for everything that runs unattended on this machine.
// Default (concise, see statusline-pipe.mjs): pipeline row, agents row, attention row only when needed.
// --verbose prints the older per-agent rows below. Fixed groups, same shape every time:
//
//   ● warlock  ok · cycle 2m ago · lanes 1/3 · queue 4 · 24h 7 pr / 12 fail
//     ■ fire#712    4m02s t12 e0 Edit            one row per running imp (max 3)
//   ○ bugbot   idle · 24h 98 reviews · 35 ⛔ / 62 ✓ · threads 104 ✓ / 8 ✗ · last 5m ago
//   ○ vuln     idle · 0 open · 11 merged · train 73m ago
//   ⚠ you      .github#447 3 blocking │ stash#494 partial │ fire#452 needs-human  (+2)
//   ▲ slow     supply: queue empty 34/35 cycles → brief imp:needs-brief issues
//
// Every agent row is `<state> <name> <state word> · <fields>`, fields always in the
// order queue/work → 24 h counts → recency. ● green working, ○ dim idle,
// ◐ yellow stale, ✗ red down. "you" and "slow" rows appear only when non-empty;
// "slow" comes from bottleneck.mjs (deterministic thresholds, no model calls).
// Read-only: no network, no writes, no child processes. A missing or broken vuln
// checkout never breaks or delays the other rows.
//
//   node imps/statusline.mjs [--verbose] [--no-color] [--home <imps home>] [--vuln <security-program/vuln dir>]
//
// settings.json: { "statusLine": { "type": "command",
//   "command": "node C:/Users/<you>/AppData/Local/imps-runner/imps/statusline.mjs", "refreshInterval": 5 } }
// IMPS_VULN_DIR overrides the vuln location; IMPS_VULN=0 hides the vuln row.
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { collect, tailLines } from './watch.mjs';
import { bugbotSummary, bugbotActive } from './bugbot-lib.mjs';
import { findBottlenecks } from './bottleneck.mjs';
import { conciseRows, readPrCache, swarmState } from './statusline-pipe.mjs';
import { refreshIfStale } from './statusline-prs.mjs';

const COLOR = { green: 32, yellow: 33, red: 31, cyan: 36, grey: 90, dim: 2, bold: 1 };
const paint = (color) => (name, t) => (color ? `\u001b[${COLOR[name]}m${t}\u001b[0m` : t);
const SEP = ' · ';
const NAME_W = 8;
const pad = (s, n) => (s.length >= n ? s : s + ' '.repeat(n - s.length));
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n);

/** Where the vuln pipeline lives: --vuln, IMPS_VULN_DIR, else <IMPS_CODE or ~/code>/security-program/vuln. */
export function vulnDir(o = {}, env = process.env) {
    if (env.IMPS_VULN === '0') return null;
    const dir = o.vuln || env.IMPS_VULN_DIR || join(env.IMPS_CODE || join(homedir(), 'code'), 'security-program', 'vuln');
    return existsSync(join(dir, 'watch.mjs')) && existsSync(join(dir, 'lib.mjs')) ? dir : null;
}

/** Whether the vuln pipeline is doing something: open PRs, workers, or something waiting on you. */
export const vulnActive = (s) => !!s && ((s.open || 0) > 0 || (s.running || 0) > 0 || (s.attention || []).length > 0);

export const ago = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 90) return `${s}s`;
    if (s < 5400) return `${Math.round(s / 60)}m`;
    if (s < 48 * 3600) return `${Math.round(s / 3600)}h`;
    return `${Math.round(s / 86400)}d`;
};

const dur = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    return s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor(s / 60) % 60).padStart(2, '0')}m` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
};

/** The shared row shape: `<glyph> <name> <state> · <fields>`. */
export function agentRow({ state, name, word, fields = [], color = true }) {
    const c = paint(color);
    const glyph = { work: c('green', '●'), idle: c('dim', '○'), stale: c('yellow', '◐'), down: c('red', '✗') }[state] || c('dim', '○');
    const head = `${glyph} ${c('bold', pad(name, NAME_W))}${state === 'idle' ? c('dim', word) : word}`;
    return [head, ...fields.filter(Boolean)].join(c('dim', SEP));
}

const counts = (c, ok, bad, okWord, badWord) => `${c('green', `${ok} ${okWord}`)} / ${bad ? c('red', `${bad} ${badWord}`) : c('dim', `0 ${badWord}`)}`;

/** The warlock (dispatch loop) row, plus one indented row per running imp. */
export function warlockRows(d, { color = true, lanes = null, maxRunning = 3 } = {}) {
    const c = paint(color);
    const h = d.health || { state: 'unknown' };
    const running = d.running || [];
    const state = d.lock || running.length ? 'work' : h.state === 'down' ? 'down' : h.state === 'stale' ? 'stale' : 'idle';
    const word = state === 'work' && !running.length ? 'cycling' : { work: 'working', idle: 'idle', stale: 'stale', down: 'down' }[state];
    const picked = Array.isArray(d.cycle?.picked) ? d.cycle.picked.length : 0;
    const queue = Math.max(0, (Number(d.cycle?.queued) || 0) - picked);
    const fields = [];
    if (h.lastCycle) fields.push(c(state === 'down' ? 'red' : state === 'stale' ? 'yellow' : 'dim', `cycle ${ago(d.now - h.lastCycle)} ago`));
    fields.push(`lanes ${running.length}/${lanes ?? 3}`);
    fields.push(queue ? c('cyan', `queue ${queue}`) : c('dim', 'queue 0'));
    if (d.day) fields.push(`24h ${counts(c, d.day.pr, d.day.fail, 'pr', 'fail')}`);
    const cool = Object.keys(d.cycle?.cooldown || {});
    if (cool.length) fields.push(c('yellow', `cooldown ${cool.slice(0, 2).map((k) => clean(k, 12)).join(',')}`));
    if (h.state !== 'ok' && h.skip) fields.push(c('red', clean(h.skip, 36)));
    const rows = [agentRow({ state, name: 'warlock', word, fields, color })];
    for (const r of running.slice(0, maxRunning)) {
        const errs = r.toolErrors > 0 ? c('red', `e${r.toolErrors}`) : c('dim', `e${r.toolErrors ?? 0}`);
        rows.push(`  ${c('cyan', '■')} ${pad(`${clean(r.repo, 14)}#${clean(r.issue, 6)}`, 20)} ${pad(dur(d.now - r.t0), 7)} t${pad(String(r.turns ?? '-'), 3)} ${errs} ${c('dim', clean(r.tool, 24))}`);
    }
    if (running.length > maxRunning) rows.push(c('dim', `  +${running.length - maxRunning} more running`));
    return rows;
}

/** Bugbot in one row. */
export function bugbotRow(s, { color = true, now = Date.now() } = {}) {
    const c = paint(color);
    const state = s.errorsLastHour >= 3 ? 'down' : bugbotActive(s, now) ? 'work' : 'idle';
    const fields = [`24h ${s.reviews} review${s.reviews === 1 ? '' : 's'}`];
    if (s.reviews) fields.push(`${c('red', `${s.changes} ⛔`)} / ${c('green', `${s.passed} ✓`)}${s.partial ? ` / ${c('yellow', `${s.partial} partial`)}` : ''}`);
    if (s.accepted || s.kept) fields.push(`threads ${c('green', `${s.accepted} ✓`)} / ${c('yellow', `${s.kept} ✗`)}`);
    if (s.lifted) fields.push(c('cyan', `${s.lifted} lifted`));
    if (s.errorsLastHour) fields.push(c('red', `${s.errorsLastHour} err/h`));
    if (s.lastAt) fields.push(c('dim', `last ${ago(now - s.lastAt)} ago`));
    if (state === 'idle' && s.lastSweepAt) fields.push(c('dim', `swept ${ago(now - s.lastSweepAt)} ago`));
    return agentRow({ state, name: 'bugbot', word: state === 'work' ? 'reviewing' : state === 'down' ? 'erroring' : 'idle', fields, color });
}

/** The vuln pipeline in one row. */
export function vulnRow(s, { color = true, now = Date.now() } = {}) {
    const c = paint(color);
    const active = vulnActive(s);
    const tick = s.lastTick?.t ? now - Date.parse(s.lastTick.t) : null;
    const stale = active && tick != null && tick > 2 * 3600_000;
    const fields = [s.open ? c('cyan', `${s.open} open`) : c('dim', '0 open')];
    if (s.running) fields.push(c('cyan', `${s.running} worker${s.running > 1 ? 's' : ''}`));
    if (s.unproven) fields.push(c('yellow', `${s.unproven} unproven`));
    fields.push(`${s.merged ?? 0} merged`);
    if (s.failures) fields.push(c('red', `${s.failures} fail/h`));
    if (tick != null) fields.push(c(stale ? 'yellow' : 'dim', `train ${ago(tick)} ago`));
    return agentRow({ state: stale ? 'stale' : active ? 'work' : 'idle', name: 'vuln', word: stale ? 'stale' : active ? 'working' : 'idle', fields, color });
}

/** Everything waiting on the owner, from every agent, in one row (max 3 shown). */
export function youRow(items, { color = true } = {}) {
    if (!items.length) return null;
    const c = paint(color);
    const shown = items.slice(0, 3).map((i) => `${i.ref} ${c('dim', i.why)}`).join(c('dim', ' │ '));
    const more = items.length > 3 ? c('dim', `  (+${items.length - 3})`) : '';
    return `${c('red', '⚠')} ${c('bold', pad('you', NAME_W))}${shown}${more}`;
}

/** The current bottleneck(s), worst first. */
export function slowRow(found, { color = true } = {}) {
    if (!found.length) return null;
    const c = paint(color);
    const [top, ...rest] = found;
    const tone = top.severity >= 2 ? 'red' : 'yellow';
    const also = rest.length ? c('dim', `  (also ${rest.map((r) => r.stage).join(', ')})`) : '';
    return `${c(tone, '▲')} ${c('bold', pad('slow', NAME_W))}${c(tone, top.stage)}: ${top.evidence} ${c('dim', `→ ${top.action}`)}${also}`;
}

const parseLines = (text) => text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

function readTail(file, bytes) {
    try { return existsSync(file) ? parseLines(tailLines(file, bytes).join('\n')) : []; } catch { return []; }
}

function bugbotState(home) {
    try {
        const file = join(home, 'bugbot.jsonl');
        if (!existsSync(file)) return null;
        const events = parseLines(readFileSync(file, 'utf8')).slice(-2000);
        let open = null;
        try {
            const o = JSON.parse(readFileSync(join(home, 'bugbot-open.json'), 'utf8'));
            if (Date.now() - Date.parse(o.at) < 3600_000) open = new Set(o.prs);
        } catch { /* no sweep yet */ }
        return bugbotSummary(events, Date.now(), { open });
    } catch { return null; }
}

async function vulnState(dir) {
    try {
        const url = (f) => pathToFileURL(join(dir, f)).href;
        const watch = await import(url('watch.mjs'));
        const lib = await import(url('lib.mjs'));
        return watch.summarize({ registry: lib.loadRegistry(), events: lib.recentEvents(400), workers: watch.workerStates() });
    } catch { return null; }
}

/** All rows, in group order. Each source is optional and fails soft. */
export function layout({ d, events = [], runs = [], bugbot = null, vuln = null, color = true, now = Date.now() }) {
    const rows = [];
    let lanes = null;
    for (let i = events.length - 1; i >= 0; i--) if (events[i].event === 'lanes') { lanes = events[i].lanes; break; }
    rows.push(...(d ? warlockRows(d, { color, lanes }) : [paint(color)('dim', '○ warlock  status unavailable')]));
    if (bugbot) rows.push(bugbotRow(bugbot, { color, now }));
    if (vuln) rows.push(vulnRow(vuln, { color, now }));
    const you = [];
    for (const p of d?.prs || []) if (p.needsYou) you.push({ ref: `${clean(p.repo, 14)}#${p.pr}`, why: p.review === 'request_changes' ? 'changes requested' : 'needs-human' });
    for (const b of bugbot?.blocked || []) if (!you.some((y) => y.ref === b.pr)) you.push({ ref: b.pr, why: b.why });
    for (const { r, a } of vuln?.attention || []) you.push({ ref: `${String(r?.repo || '').split('/').pop()}#${r?.number}`, why: a?.action || 'vuln' });
    const y = youRow(you, { color });
    if (y) rows.push(y);
    // Owner items for the `human` stage: imp PRs and vuln attention. Bugbot blocks have their own `review` stage.
    const needYou = (d?.prs || []).filter((p) => p.needsYou).length + (vuln?.attention || []).length;
    const s = slowRow(findBottlenecks({ events, runs, bugbot, vuln, needYou, now }), { color });
    if (s) rows.push(s);
    return rows;
}

export async function statusRows({ home, vuln, color = true, verbose = false } = {}) {
    let d = null;
    try { d = collect(home); } catch { d = null; }
    const events = readTail(join(home, 'dispatch.jsonl'), 512 * 1024);
    const merged = new Map();
    for (const r of readTail(join(home, 'runs.jsonl'), 512 * 1024)) if (r.id) merged.set(r.id, { ...merged.get(r.id), ...r });
    const v = vuln ? await vulnState(vuln) : null;
    const bugbot = bugbotState(home);
    if (verbose) return layout({ d, events, runs: [...merged.values()], bugbot, vuln: v, color }).join('\n');
    refreshIfStale(home); // detached and lock-guarded; the render never waits on it
    const lanes = [...events].reverse().find((e) => e.event === 'lanes')?.lanes ?? 3;
    const swarm = swarmState({ swarm: join(home, 'swarm'), pmo: join(home, 'pmo', 'swarm') });
    return conciseRows({ d, bugbot, vuln: v, felguard: readTail(join(home, 'felguard.jsonl'), 64 * 1024), dispatch: events, swarm, cache: readPrCache(home), lanes, color }).join('\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const o = (() => {
        try {
            return parseArgs({ options: { home: { type: 'string' }, vuln: { type: 'string' }, verbose: { type: 'boolean' }, 'no-color': { type: 'boolean' } }, strict: false }).values;
        } catch { return {}; }
    })();
    const color = !o['no-color'] && !process.env.NO_COLOR;
    const home = o.home || process.env.IMPS_HOME || join(homedir(), '.imps');
    // Claude Code pipes session JSON on stdin; nothing here reads it, so nothing blocks.
    const text = await statusRows({ home, vuln: vulnDir(o), color, verbose: !!o.verbose });
    try { writeSync(1, `${text}\n`); } catch { /* closed pipe */ }
    process.exit(0);
}
