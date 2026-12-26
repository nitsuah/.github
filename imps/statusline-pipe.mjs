// The concise status line: pipeline row, agents row, and (only when something needs action) an attention row.
// Pure renderers plus small local-file readers; nothing here touches the network or spawns a process.
// PR stage counts come from ~/.imps/statusline-prs.json (written by a detached refresher), never fetched here.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tailLines } from './watch.mjs';
import { bugbotActive } from './bugbot-lib.mjs';
import { issueFailures } from './attempts.mjs';

const COLOR = { green: 32, amber: 33, red: 31, dim: 2, bold: 1 };
const paint = (on) => (name, t) => (on ? `\u001b[${COLOR[name]}m${t}\u001b[0m` : t);
const MIN = 60_000;
/** Oldest-item age that makes a stage the bottleneck (red at twice this). */
export const STAGE_LIMIT = { build: 60 * MIN, gate: 15 * MIN, review: 30 * MIN, ci: 30 * MIN, merge: 15 * MIN };
export const STAGES = ['queue', 'build', 'gate', 'review', 'ci', 'merge'];
const mins = (ms) => (ms >= 90 * MIN ? `${Math.round(ms / 60 / MIN)}h` : `${Math.round(ms / MIN)}m`);
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const names = (line) => (line || '').replace(/\([^)]*\)/g, '').split(',').map((s) => s.trim()).filter((s) => s && !/^(none|-)$/i.test(s));

/** PR stage cache: { at, prs: [{ ref, stage: gate|review|ci|merge, since, need?: owner|fix }] }, or null when absent. */
export function readPrCache(home) {
    const j = readJson(join(home, 'statusline-prs.json'));
    return j && Array.isArray(j.prs) ? j : null;
}

const DAY = 24 * 3600_000;

/**
 * The imp half of `24h ✓ ✗`, from runs.jsonl rows (an outcome written days after the run counts when it happened).
 * ✓ = distinct PRs whose mergedAt is inside the window.
 * ✗ = distinct issues with a run in the window that truly failed: the run reached a verdict (gate failed, or its script
 * failed) and the dispatcher charges it to the issue (issueFailures: not infra, not superseded by its retry, not a free
 * stall), or its PR was closed unmerged. Runs with no verdict (broken brief, spawn or commit recovery) are skips.
 * An issue where that run, or a later one, has an open or merged PR is not counted.
 */
export function dayOutcomes(runs = [], now = Date.now()) {
    const recent = (t) => now - Date.parse(t) <= DAY;
    const key = (r) => `${r.repo}#${r.issue}`;
    const merged = new Set(runs.filter((r) => r.outcome === 'merged' && recent(r.mergedAt)).map((r) => r.pr || r.id));
    const landed = new Map();
    for (const r of runs) if (r.pr && (!r.outcome || r.outcome === 'open' || r.outcome === 'merged')) landed.set(key(r), Math.max(landed.get(key(r)) || 0, Date.parse(r.startedAt)));
    const judged = runs.filter((r) => r.gate?.pass === false || r.metrics?.end === 'script-failed' || (r.metrics?.end === 'script' && r.metrics.isError));
    const failed = new Set(runs.filter((r) => recent(r.endedAt) && !(landed.get(key(r)) >= Date.parse(r.startedAt))
        && (r.pr ? /^(abandoned|closed)$/.test(r.outcome || '') : issueFailures(judged, r.repo, r.issue, now - DAY) > 0)).map(key));
    return { merged: merged.size, failed: failed.size };
}

/** Items felguard's digest says only the owner can do (~/.imps/felguard-owner.json); ignored once two days old. */
export function readOwnerItems(home, now = Date.now()) {
    const j = readJson(join(home, 'felguard-owner.json'));
    return j && now - Date.parse(j.at) <= 2 * DAY && Array.isArray(j.refs) ? j.refs : [];
}

/**
 * Split waiting work by who can move it. `you`: the owner alone (needs-human label or park, felguard's owner digest,
 * a vuln needs-human item). `fix`: PRs that agents and sweeps handle (red checks, requested changes, bot threads).
 * The cache's labels win over an older park recorded in the dispatch log.
 */
export function waiting({ d, bugbot, vuln, cache, owner = [] }) {
    const short = (ref) => String(ref).split('/').pop();
    const cached = new Set((cache?.prs || []).map((p) => p.ref));
    const imp = (d?.prs || []).map((p) => ({ ...p, ref: `${p.repo}#${p.pr}` }));
    const att = (vuln?.attention || []).map(({ r, a }) => ({ ref: `${short(r?.repo || '')}#${r?.number}`, human: a?.action === 'needs-human' }));
    const you = new Set([
        ...owner.map(short),
        ...(cache?.prs || []).filter((p) => p.need === 'owner').map((p) => p.ref),
        ...imp.filter((p) => p.parked && !cached.has(p.ref)).map((p) => p.ref),
        ...att.filter((a) => a.human).map((a) => a.ref),
    ]);
    const fix = new Set([
        ...(cache?.prs || []).filter((p) => p.need === 'fix').map((p) => p.ref),
        ...imp.filter((p) => p.needsYou).map((p) => p.ref),
        ...(bugbot?.blocked || []).map((b) => short(b.pr)),
        ...att.map((a) => a.ref),
    ].filter((ref) => !you.has(ref)));
    return { you: [...you], fix: fix.size };
}

/**
 * Swarm leads, queued repos, running runners (3 h window) and 24 h ledger totals, from local files only. The totals are
 * PRs merged and closed unmerged, less the imp/* ones that runs.jsonl already counts. Ledger rows are dated by day, so
 * this window is coarse; runner_fail counts attempts, not failed items, and is not used.
 */
export function swarmState({ swarm, pmo, now = Date.now() }) {
    const s = { leads: 0, queued: 0, runners: 0, merged: 0, failed: 0, oldest: 0 };
    try {
        const q = readFileSync(join(swarm, 'QUEUE.md'), 'utf8');
        s.leads = names(q.match(/^running:(.*)$/m)?.[1]).length;
        s.queued = names(q.match(/^next[^:\n]*:(.*)$/m)?.[1]).length;
    } catch { /* no queue file */ }
    try {
        for (const f of readdirSync(pmo).filter((n) => n.endsWith('.prompt.md'))) {
            const base = join(pmo, f.slice(0, -'.prompt.md'.length));
            const age = now - statSync(join(pmo, f)).mtimeMs;
            if (age > 3 * 3600_000 || existsSync(`${base}.summary.md`)) continue;
            if (tailLines(`${base}.log`, 4096).some((l) => l.includes('exit='))) continue;
            s.runners++;
            s.oldest = Math.max(s.oldest, age);
        }
    } catch { /* no runner dir */ }
    try {
        for (const l of readFileSync(join(swarm, 'ledger.jsonl'), 'utf8').split('\n')) {
            const e = l.trim() ? JSON.parse(l) : null;
            if (e && now - Date.parse(`${e.date}T23:59:59Z`) <= 24 * 3600_000) { s.merged += (e.merged || 0) - (e.merged_imp || 0); s.failed += (e.closed_unmerged || 0) - (e.closed_imp || 0); }
        }
    } catch { /* no ledger or a torn line */ }
    return s;
}

/** Per-stage { n, oldest } from the sources; PR stages are null (unknown) while the cache is missing. */
export function stageCounts({ d, swarm, cache, now }) {
    const picked = Array.isArray(d?.cycle?.picked) ? d.cycle.picked.length : 0;
    const run = d?.running || [];
    const out = {
        queue: { n: Math.max(0, (Number(d?.cycle?.queued) || 0) - picked) + swarm.queued, oldest: 0 },
        build: { n: run.length + swarm.runners, oldest: Math.max(swarm.oldest, ...run.map((r) => now - r.t0), 0) },
    };
    for (const st of ['gate', 'review', 'ci', 'merge']) {
        const items = (cache?.prs || []).filter((p) => p.stage === st);
        out[st] = cache ? { n: items.length, oldest: Math.max(0, ...items.map((p) => now - p.since)) } : null;
    }
    return out;
}

/** Row 1: queue → build → gate → review → ci → merge ▸ 24h, with the slowest over-limit stage tagged. */
export function pipelineRow({ stages, cap = 3, merged = 0, failed = 0, color = true, now = Date.now() }) {
    const c = paint(color);
    let slow = null;
    for (const st of Object.keys(STAGE_LIMIT)) {
        const s = stages[st];
        if (s && s.oldest > STAGE_LIMIT[st] && (!slow || s.oldest > stages[slow].oldest)) slow = st;
    }
    const cell = (st) => {
        const s = stages[st];
        const label = st === 'build' ? `${st} ${s.n}/${cap}` : `${st} ${s ? s.n : '–'}`;
        if (!s || !s.n) return c('dim', label);
        return c(st === slow ? (s.oldest > 2 * STAGE_LIMIT[st] ? 'red' : 'amber') : 'green', label);
    };
    const tail = `${c('bold', '▸')} 24h ${c('green', `${merged}✓`)} ${failed ? c('red', `${failed}✗`) : c('dim', '0✗')}`;
    const tag = slow ? `   ${c(stages[slow].oldest > 2 * STAGE_LIMIT[slow] ? 'red' : 'amber', `[bottleneck: ${slow} ${mins(stages[slow].oldest)}]`)}` : '';
    return `${c('bold', '⛭')} ${STAGES.map(cell).join(c('dim', ' → '))} ${tail}${tag}`;
}

/** Row 2: one dot per agent. state is work | idle | error. */
export function agentsRow(agents, { color = true } = {}) {
    const c = paint(color);
    const dot = { work: c('green', '●'), idle: c('dim', '○'), error: c('red', '✖') };
    return agents.map((a) => `${dot[a.state] || dot.idle} ${a.state === 'error' ? c('red', a.name) : a.state === 'idle' ? c('dim', a.name) : a.name}${a.extra ? ` ${a.extra}` : ''}`).join(' ');
}

/** Row 3, or null: needs-you refs (first two, +N), the agents' `to fix` count and aggregated error counts. */
export function attentionRow({ you = [], fix = 0, errors = [] }, { color = true } = {}) {
    const bits = errors.filter((e) => e.n > 0).map((e) => `${e.n} ${e.what}`);
    if (!you.length && !fix && !bits.length) return null;
    const c = paint(color);
    const refs = you.length ? `${you.length} need you: ${you.slice(0, 2).join(' ')}${you.length > 2 ? ` +${you.length - 2}` : ''}` : '';
    return `${c('amber', '⚠')} ${[refs, fix ? c('dim', `${fix} to fix`) : '', ...bits.map((b) => c('red', b))].filter(Boolean).join(c('dim', ' · '))}`;
}

/** Cut a row to `max` visible characters (ANSI-aware), closing any open colour. */
export function fit(row, max = 110) {
    let seen = 0;
    let out = '';
    for (const part of row.split(/(\u001b\[[0-9;]*m)/)) {
        if (part.startsWith('\u001b[')) { out += part; continue; }
        if (seen + part.length > max) return `${out}${part.slice(0, Math.max(0, max - seen - 1))}…\u001b[0m`;
        out += part;
        seen += part.length;
    }
    return out;
}

// Felguard runs inside the hourly dispatch tick (:07) and only writes felguard.jsonl when it acts, so a quiet hour or a
// sleeping machine is not a fault. Red needs evidence: the newest felguard.jsonl row is an error, or the newest dispatch
// felguard event is a non-zero run ('felguard-error'; dispatch logs it instead of querying the scheduled task).
export const FELGUARD_ACTIVE_MS = 2 * 3600_000;

/** Felguard dot: error (newest row an error, or the newest dispatch run failed), work (acted within 2 h), else idle. */
export function felguardState(rows = [], now = Date.now(), dispatch = []) {
    const at = (e) => Date.parse(e?.at);
    const last = [...rows].reverse().find((e) => Number.isFinite(at(e)));
    const run = [...dispatch].reverse().find((e) => /^felguard(-error)?$/.test(e?.event || '') && Number.isFinite(at(e)));
    if (run?.event === 'felguard-error' && (!last || at(run) >= at(last))) return 'error';
    if (!last) return 'idle';
    if (last.status === 'error' || last.event === 'error') return 'error';
    return now - at(last) <= FELGUARD_ACTIVE_MS ? 'work' : 'idle';
}

/** The three rows from already-collected sources (every source optional). */
export function conciseRows({ d, bugbot = null, vuln = null, felguard = null, dispatch = [], swarm, cache = null, runs = [], owner = [], lanes = 3, color = true, now = Date.now() }) {
    const stages = stageCounts({ d, swarm, cache, now });
    const cap = Math.max(lanes + swarm.leads, stages.build.n);
    const loopAge = d?.health?.lastCycle ? now - d.health.lastCycle : 0;
    const running = d?.running || [];
    const vulnTick = vuln?.lastTick?.t ? now - Date.parse(vuln.lastTick.t) : 0;
    const vulnBusy = !!vuln && ((vuln.open || 0) + (vuln.running || 0) > 0);
    const agents = [
        { name: 'warlock', state: !d || (!d.lock && loopAge > 2 * 3600_000 && d.health?.skip) ? 'error' : d.lock || running.length ? 'work' : 'idle' },
        { name: 'imps', state: running.length ? 'work' : 'idle' },
        ...(felguard ? [{ name: 'felguard', state: felguardState(felguard, now, dispatch) }] : []),
        { name: 'bugbot', state: !bugbot ? 'idle' : bugbot.errorsLastHour >= 3 ? 'error' : bugbotActive(bugbot, now) ? 'work' : 'idle' },
        ...(vuln ? [{ name: 'vuln', state: vulnBusy && vulnTick > 2 * 3600_000 ? 'error' : vulnBusy ? 'work' : 'idle' }] : []),
        { name: 'swarm', state: swarm.leads + swarm.runners ? 'work' : 'idle', extra: `${swarm.leads}·${swarm.runners}` },
    ];
    const { you, fix } = waiting({ d, bugbot, vuln, cache, owner });
    const day = dayOutcomes(runs, now);
    const staleCi = (cache?.prs || []).filter((p) => p.stage === 'ci' && !p.need && now - p.since > 2 * STAGE_LIMIT.ci).length;
    const rows = [
        pipelineRow({ stages, cap, merged: day.merged + swarm.merged, failed: day.failed + swarm.failed, color, now }),
        agentsRow(agents, { color }),
        attentionRow({ you, fix, errors: [{ n: staleCi, what: 'stale CI' }, { n: bugbot?.errorsLastHour || 0, what: 'bugbot err/h' }] }, { color }),
    ];
    return rows.filter(Boolean).map((r) => fit(r));
}
