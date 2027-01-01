#!/usr/bin/env node
// Report this machine's liveness, kit commit, and last cycle to GitHub, so
// "which machines are alive and current" is one `gh issue list` (#61).
//
//   node imps/heartbeat.mjs [--dry-run]
//
// Called at the end of a dispatch cycle. Opt-in: does nothing unless
// IMPS_HEARTBEAT=1 or config.json has "heartbeat": true — a second machine that
// should not advertise itself just leaves it off.
//
// There is one issue per machine, titled `imps heartbeat: <machine>`, living in
// the kit repo. Runs.jsonl and dispatch.jsonl are per machine; this is the only
// piece of state the fleet shares, and it is deliberately tiny.
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { activeRoles, leading } from './roles.mjs';
import { HOME, LEDGER, rows, kitSha, machineName } from './runner.mjs';
import { resolveMachine } from './runner.mjs';
import { DEFAULTS } from './defaults.mjs';
import { loopBudget, activeCooldowns, configNumber } from './lib.mjs';
import { outcomeWindow, isStalled, noticeOwed, lastNotice, circuitLine, OUTCOME_HOURS, STALLED_MARK, RECOVERED_MARK } from './outcomes.mjs';
import { readCircuit } from './circuit.mjs';
import { servedLine } from './switch-recover.mjs';
import { findHeartbeatIssue } from './heartbeat-lookup.mjs';

const dry = process.argv.includes('--dry-run');
const config = (() => {
    try {
        return JSON.parse(readFileSync(join(HOME, 'config.json'), 'utf8'));
    } catch {
        return {};
    }
})();

const enabled = config.heartbeat === true || ['1', 'true'].includes(String(process.env.IMPS_HEARTBEAT || '').toLowerCase());
if (!enabled) process.exit(0);

// Resolve machine name once, shared across all four record types:
// heartbeat issues, claim comments, ledger rows, dispatch events.
// Falls back to hostname if IMPS_MACHINE and config.machine are both unset.
const machine = machineName();
const title = `imps heartbeat: ${machine}`;
const repo = config.kitRepo || DEFAULTS.kitRepo;

// Last cycle this machine ran, from its own log.
const cycle = (() => {
    try {
        const lines = readFileSync(join(HOME, 'dispatch.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean);
        return JSON.parse(lines[lines.length - 1]);
    } catch {
        return null;
    }
})();

const today = new Date().toISOString().slice(0, 10);
const runsToday = rows().filter((r) => (r.startedAt || '').startsWith(today)).length;

// Local cooldowns from this machine's ledger and current kit SHA
// Same window the dispatcher uses: config.json `cooldownMs` overrides the default (#361).
const cooldownMs = configNumber(config, 'cooldownMs', DEFAULTS.cooldownMs);
const budget = loopBudget(rows(), Date.now(), { kit: kitSha(), cooldownMs });
const SLUG = /^[A-Za-z0-9._-]+$/;
const cooldowns = activeCooldowns(budget, Date.now(), cooldownMs).filter((c) => SLUG.test(c.repo) && c.repo !== '.' && c.repo !== '..');
const cooldownLines = cooldowns.length
    ? cooldowns.map((c) => `| ${c.repo} | \`${c.cooldownUntil}\` |`).join('\n')
    : '| none | |';

// Outcomes, not just liveness: runs tried vs. produced over the window, and the circuit breaker.
const outcomeHours = configNumber(config, 'outcomeHours', Number(process.env.IMPS_OUTCOME_HOURS) > 0 ? Number(process.env.IMPS_OUTCOME_HOURS) : OUTCOME_HOURS);
const outcome = outcomeWindow(rows(), Date.now(), outcomeHours);
const stalled = isStalled(outcome);
const circuit = readCircuit(HOME);

const body = [
    '<!-- imp-heartbeat -->',
    `| field | value |`,
    `| --- | --- |`,
    `| machine | \`${machine}\` |`,
    `| leads the fleet | ${activeRoles(config).has('merge') ? (leading(config) ? '**yes**' : 'standing by') : 'worker'} |`,
    `| kit sha | \`${kitSha() || 'unknown'}\` |`,
    `| last cycle | ${cycle ? `${cycle.at} (${cycle.event || 'cycle'})` : 'never'} |`,
    `| runs today | ${runsToday} |`,
    `| runs (24 h) | ${budget.runsLast24h} |`,
    `| runs (last ${outcome.hours} h) | ${outcome.attempted} tried, ${outcome.succeeded} produced, ${outcome.infra} infra |`,
    `| last successful run | ${outcome.lastSuccessAt || 'never'} |`,
    `| outcome | ${stalled ? '**stalled**' : 'ok'} |`,
    `| circuit | ${circuitLine(circuit)} |`,
    `| served (last run) | ${servedLine(rows())} |`,
    `| reported at | ${new Date().toISOString()} |`,
    '',
    '### Local cooldowns (this machine\'s ledger — not fleet-wide)',
    '| repo | cooldownUntil |',
    '| --- | --- |',
    cooldownLines,
    '',
    '_Written by `imps/heartbeat.mjs`. A machine whose row has not moved is not running._',
].join('\n');

const gh = (args) => spawnSync('gh', args, { encoding: 'utf8', windowsHide: true });

if (dry) {
    console.log(body);
    process.exit(0);
}

// Reuse this machine's issue if it exists; one per machine keeps the list short.
let unlisted = false; // a failed listing is not "no issue yet": creating one then would duplicate it
const match = findHeartbeatIssue((args) => { const r = gh(args); unlisted = r.status !== 0; return r; }, repo, title);
if (unlisted) {
    console.error('heartbeat skipped: could not list the heartbeat issues');
    process.exit(0);
}

// Edit the existing issue body instead of appending a comment so issue-list
// queries for heartbeat bodies always show current status.
const write = match
    ? gh(['issue', 'edit', String(match.number), '-R', repo, '--body', body])
    : gh(['issue', 'create', '-R', repo, '--title', title, '--body', body, '--label', 'imp']);

if (write.status !== 0) {
    // A heartbeat must never fail a cycle: the queue work is what matters.
    console.error(`heartbeat failed: ${(write.stderr || '').trim()}`);
    process.exit(0);
}
console.log(`heartbeat → ${repo} (${machine})`);

// One notice per stall and one per recovery, decided by the newest marker (like the watchdog). The label
// `imps:stalled` mirrors the state so `gh issue list -l imps:stalled` shows machines that are up but producing
// nothing. Kill switch: IMPS_OUTCOME_ALERT=0.
const number = match?.number || (String(write.stdout || '').match(/\/issues\/(\d+)/) || [])[1];
if (number && process.env.IMPS_OUTCOME_ALERT !== '0') {
    const view = gh(['issue', 'view', String(number), '-R', repo, '--json', 'comments,labels']);
    let comments = [];
    let labels = [];
    try {
        const j = JSON.parse(view.stdout || '{}');
        comments = (j.comments || []).map((c) => c.body);
        labels = (j.labels || []).map((l) => l.name);
    } catch { /* fall through with nothing owed */ }
    const owed = view.status === 0 ? noticeOwed(lastNotice(comments), stalled) : null;
    const owner = config.owner || DEFAULTS.owner;
    if (owed === 'stalled') {
        gh(['label', 'create', 'imps:stalled', '-R', repo, '-c', 'D93F0B', '-d', 'imps loop is alive but no run produced anything (heartbeat)', '--force']);
        const ok = gh(['issue', 'comment', String(number), '-R', repo, '--body', `${STALLED_MARK}\n@${owner} \`${machine}\` is alive but produced nothing: ${outcome.attempted} runs in the last ${outcome.hours} h, 0 passed the gate or opened a PR (${outcome.infra} were infra). Last success: ${outcome.lastSuccessAt || 'never'}. Circuit: ${circuitLine(circuit)}. Check 9router and \`~/.imps/dispatch.jsonl\` (\`router-unhealthy\`, \`circuit-open\`, \`infra-fail\`).`]);
        if (ok.status === 0 && !labels.includes('imps:stalled')) gh(['issue', 'edit', String(number), '-R', repo, '--add-label', 'imps:stalled']);
    } else if (owed === 'recovered') {
        const ok = gh(['issue', 'comment', String(number), '-R', repo, '--body', `${RECOVERED_MARK}\nRecovered: \`${machine}\` produced ${outcome.succeeded} successful run(s) in the last ${outcome.hours} h.`]);
        if (ok.status === 0) gh(['issue', 'edit', String(number), '-R', repo, '--remove-label', 'imps:stalled']);
    }
}
