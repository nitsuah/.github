#!/usr/bin/env node
// Walk one PR to its merge with one command. On 2026-12-26 a session had run the same review / answer / dismiss / merge
// steps by hand about 500 times; every step already had a rule in the kit, only the order lived in someone's head.
// Usage: node imps/land.mjs owner/repo#n [--decision "what you checked"] [--minutes 30] [--dry-run]
// Exit: 0 merged, 2 stopped (the last line says what is missing), 3 still waiting at the time limit.
// Merging itself is merge-sweep.mjs for this one PR: same checks, holds, prove-green and merge role. Never --admin, never --auto.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { sweep, staleCodeRabbitBlock, MERGE_DECISION } from './merge-sweep.mjs';
import { proveGreen } from './prove-green.mjs';
import { riskAck, staleAck } from './risk-ack.mjs';
import { roleGate } from './roles.mjs';
import { unstickPr, bugbotStatus } from './unstick.mjs';
import { stopGate } from './fleet-stop.mjs';

export const MIN_DECISION = 40; // a reason, not "ok"
const WAIT = /^(checks pending|not mergeable \(unknown\)|prove-green: .*\(pending\)|could not read)/;

// A decision stands in for a review that is missing, never for one that found something or a check that failed.
const REVIEW_MISSING = /bugbot has not reviewed the head|bugbot only reviewed part|needs a bugbot approve verdict|needs a CodeRabbit approval/;

/**
 * The next step, from what is known now. Pure.
 *   check   `bugbot.mjs merge-check` output; `plan` this PR's merge-sweep dry-run row; `done` the steps already taken for this head
 *   -> { step: 'review' | 'decide' | 'dismiss' | 'sweep' | 'wait' | 'stop' | 'merged', reason }
 */
export function nextStep({ state = 'OPEN', check = null, plan = null, decision = '', done = new Set(), crOnlyBlock = false, acked = false } = {}) {
    const s = (step, reason) => ({ step, reason });
    if (state === 'MERGED') return s('merged', 'merged');
    if (state !== 'OPEN') return s('stop', `the PR is ${state.toLowerCase()}`);
    if (!plan) return s('wait', 'could not read the PR');
    if (plan.action === 'skip') return WAIT.test(plan.reason) ? s('wait', plan.reason) : s('stop', plan.reason);
    if (plan.action === 'risk-ack') return done.has('sweep') ? s('wait', 'risk check done; waiting for the guard to run again') : s('sweep', 'the risk check judges the guard');
    if (!check) return s('wait', 'could not run merge-check');
    if (!check.ok) {
        const why = (check.reviewGate?.ok ? check.riskGate?.reason : check.reviewGate?.reason) || 'the merge check failed';
        if (/^waiting for CodeRabbit/.test(why)) return s('wait', why);
        if (!REVIEW_MISSING.test(why)) return s('stop', why);
        if (!done.has('review')) return s('review', why);
        if (check.risk === 'high' && !acked) return s('stop', `${why}. A decision cannot stand in for the owner's risk-ack`);
        if (!decision) return s('stop', `${why}. Read the diff, then pass --decision "what you checked"`);
        if (!done.has('decide')) return s('decide', 'recording your decision');
    }
    // CodeRabbit is asked once to lift its own stale block. Only a recorded decision may dismiss it, and only when nobody else blocks.
    if (plan.action === 'approve') {
        if (!done.has('sweep')) return s('sweep', 'asking CodeRabbit to lift its stale block');
        if (decision && !done.has('decide')) return s('decide', 'recording your decision');
        if (decision && crOnlyBlock && !done.has('dismiss')) return s('dismiss', 'CodeRabbit did not lift its stale block');
        return s('wait', 'waiting for CodeRabbit to lift its stale block (or pass --decision)');
    }
    return s('sweep', 'every requirement is met');
}

const gh = (args) => { const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }); return { code: r.status ?? 1, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }; };
const json = (r) => { try { return JSON.parse(r.out); } catch { return null; } };
const BUGBOT = fileURLToPath(new URL('./bugbot.mjs', import.meta.url));
const bugbot = (...a) => { const r = spawnSync(process.execPath, [BUGBOT, ...a], { encoding: 'utf8', windowsHide: true }); return { out: r.stdout || '' }; };

/** Run the steps until merged, stopped or out of time. Everything external is injectable. */
export async function land({ slug, number, decision = '', dry = false, minutes = 30, run = gh, bot = bugbot, one = null, print = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, status = bugbotStatus }) {
    const ref = `${slug}#${number}`;
    const sweepOne = one || ((d) => sweep({ repos: [slug], only: number, dry: d, stale: staleAck, riskAck, prove: proveGreen, log: logRow }));
    const until = now() + minutes * 60_000;
    let head = null, done = new Set(), last = '';
    for (;;) {
        const pr = json(run(['pr', 'view', String(number), '-R', slug, '--json', 'state,headRefOid,labels,reviews']));
        // Every step was judged on one commit: a new head starts over, and a decision about the old one no longer counts.
        if (pr && head && pr.headRefOid !== head) return { code: 2, reason: `the head moved from ${head.slice(0, 7)} to ${pr.headRefOid.slice(0, 7)}: run it again` };
        head ??= pr?.headRefOid ?? null;
        if (pr?.state === 'OPEN' && pr.labels.some((l) => l.name === 'needs-human') && !dry) print(`unstick: ${unstickPr({ run, slug, number, status }).reason}`);
        const open = pr?.state === 'OPEN';
        const n = nextStep({ state: pr?.state, decision, done, acked: pr?.labels?.some((l) => l.name === 'risk-ack'), crOnlyBlock: staleCodeRabbitBlock(pr?.reviews), plan: open ? (await sweepOne(true))[0] : null, check: open ? json(bot('merge-check', ref)) : null });
        if (`${n.step} ${n.reason}` !== last) print(`${ref} ${n.step}: ${n.reason}`);
        last = `${n.step} ${n.reason}`;
        if (n.step === 'merged') return { code: 0, reason: n.reason };
        if (n.step === 'stop' || dry) return { code: 2, reason: n.reason };
        if (n.step !== 'wait') {
            done.add(n.step);
            if (n.step === 'review') bot('review', ref);
            if (n.step === 'decide' && run(['pr', 'comment', String(number), '-R', slug, '--body', `${MERGE_DECISION}\n**Decision on \`${head}\`:** ${decision}\n\n_Recorded by \`land.mjs\`._`]).code) return { code: 2, reason: 'could not post the decision' };
            if (n.step === 'dismiss') {
                const reviews = json(run(['api', `repos/${slug}/pulls/${number}/reviews?per_page=100`])) || [];
                for (const r of reviews.filter((x) => x.state === 'CHANGES_REQUESTED' && /^coderabbitai/i.test(x.user?.login || ''))) run(['api', '-X', 'PUT', `repos/${slug}/pulls/${number}/reviews/${r.id}/dismissals`, '-f', 'event=DISMISS', '-f', `message=Every thread is resolved. ${decision}`]);
            }
            if (n.step === 'sweep') for (const r of await sweepOne(false)) if (r.result) print(`${ref} ${r.action}: ${r.result}${r.error ? ` (${r.error})` : ''}`);
        }
        if (now() >= until) return { code: 3, reason: `still waiting: ${n.reason}` };
        await sleep(n.step === 'wait' || n.step === 'sweep' ? 20_000 : 0);
    }
}

function logRow(row) {
    if (row.dry) return row;
    const f = join(process.env.IMPS_HOME || join(homedir(), '.imps'), 'merge-sweep.jsonl');
    mkdirSync(dirname(f), { recursive: true });
    appendFileSync(f, JSON.stringify({ at: new Date().toISOString(), by: 'land', ...row }) + '\n');
    return row;
}

export async function main(argv = process.argv.slice(2)) {
    const { values: o, positionals: [ref = ''] } = parseArgs({ args: argv, allowPositionals: true, options: { decision: { type: 'string', default: '' }, minutes: { type: 'string', default: '30' }, 'dry-run': { type: 'boolean', default: false } } });
    const m = ref.match(/^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/pull\/)(\d+)$/);
    if (!m) { console.error('usage: land.mjs owner/repo#n [--decision "what you checked"] [--dry-run]'); return 2; }
    if (o.decision && o.decision.trim().length < MIN_DECISION) { console.error(`--decision must say what you checked (${MIN_DECISION}+ characters)`); return 2; }
    if (!roleGate('merge', { name: 'land' }) || !stopGate('land', { argv })) return 2;
    const r = await land({ slug: m[1], number: Number(m[2]), decision: o.decision.trim(), dry: o['dry-run'], minutes: Number(o.minutes) || 30 });
    console.log(`${m[1]}#${m[2]} ${['landed', '', 'stopped', 'waiting'][r.code]}: ${r.reason}`);
    return r.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
