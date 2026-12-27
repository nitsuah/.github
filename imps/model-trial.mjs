#!/usr/bin/env node
// What may this machine's model do? A fixed trial, graded by code only:
//   node imps/model-trial.mjs [--model <id>] [--json] [--write] [--keep]
// Coding tasks go through the path an imp takes (brief, preamble, tools, guards, think-cap, runtest); review tasks through
// chat.mjs. Exit 0 = code, 3 = review, 4 = none, 1 = error (an unreachable or rate-limited endpoint says nothing about a model).
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chatOnce } from './chat.mjs';
import { DEFAULTS } from './defaults.mjs';
import { DEFAULT_MODEL } from './job-model.mjs';
import { infraKind, transientText } from './infra.mjs';
import { parseReview } from './review-parse.mjs';
import { REVIEW_ATTEMPTS } from './review-attempts.mjs';
import { describeRouter, PROBE_MAX_TOKENS, resolveRouter } from './router-config.mjs';
import { cleanEnv, readHomeConfig, IMP_TOOLS, loadBrief, resolveNoEditTurns, runClaude } from './runner.mjs';
import { CODING_TASKS, REVIEW_TASKS } from './model-trial-tasks.mjs';
import { dockerTest, gradeCoding, gradeReview, materialize, TEST_SH, verdictOf, VERDICTS } from './model-trial-grade.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const defaultModel = () => DEFAULT_MODEL; // one line to swap for job-model.mjs machineModel()
export const TASK_MINUTES = 5;
export const LANES = 2;
/** Under the task limit, so a silent router ends as a stall (retried) and not as the model running out of time. */
const WATCHDOG = { firstReplySec: 180, idleSec: 240 };

/** Why a failed run may not be the model's fault, or null. */
export function endpointTrouble(m) {
    if (['spawn-failed', 'router-stall', 'model-switched'].includes(m.end)) return m.end;
    const text = String(m.finalText || '');
    return infraKind(m) || (m.isError && /^API Error/i.test(text) && transientText(text) ? 'api-error' : null);
}

/** One coding task in a fresh repo, with its own IMPS_HOME so runtest.mjs finds this run and the real ledger stays clean. */
export async function codingAttempt(task, { model, root, run = runClaude, test }) {
    const work = mkdtempSync(join(root, `${task.id}-`)), dir = join(work, 'repo'), home = join(work, 'home');
    mkdirSync(home);
    const base = materialize(task, dir), wt = dir.replaceAll('\\', '/'), brief = join(home, 'brief.md');
    writeFileSync(brief, `---\nrepo: trial/model-trial\nissue: 1\nallow: ${task.allow.join(', ')}\n`
        + `test: docker run --rm --network none -v "{wt}:/s:ro" node:22 sh -c "${TEST_SH}"\n---\n${task.brief}\n`);
    writeFileSync(join(home, 'runs.jsonl'), `${JSON.stringify({ id: task.id, worktree: wt, brief: brief.replaceAll('\\', '/'), baseSha: base })}\n`);
    const m = await run({
        cwd: dir, prompt: loadBrief(brief, dir).prompt, model, tools: IMP_TOOLS, minutes: TASK_MINUTES, budget: 15, maxTurns: DEFAULTS.maxTurns,
        noEditByTurn: resolveNoEditTurns(readHomeConfig()), transcript: join(work, 'transcript.jsonl'), env: { ...cleanEnv(), IMPS_HOME: home }, watchdog: WATCHDOG,
    });
    const g = await gradeCoding(task, dir, base, { test });
    return { pass: g.pass, turns: m.toolTurns, served: m.served, reason: g.pass ? g.reason : `${g.reason} (run ended ${m.end})`, trouble: g.pass ? null : endpointTrouble(m) };
}

/** One review task, asked the way review.mjs asks: REVIEW.md, the brief, the diff, and a second try with more room. */
export async function reviewAttempt(task, { model, ask = chatOnce }) {
    const prompt = `${readFileSync(join(HERE, 'REVIEW.md'), 'utf8')}\n\n---\n\n## The brief the imp was given (this is the scope)\n\n${task.brief}\n\n## The PR diff\n\n\`\`\`diff\n${task.diff}\n\`\`\`\n\n`
        + '**You cannot read other files in this mode: judge the diff and the context above only. Keep the reasoning short and end with the required `json` block.**';
    let m, turns = 0;
    for (const { maxTokens, extra, effort } of REVIEW_ATTEMPTS) {
        m = await ask({ model, prompt: prompt + extra, maxTokens, effort, minutes: 2 });
        turns++;
        if (!['success', 'length'].includes(m.end)) return { pass: false, turns, reason: `endpoint: ${m.end}`, trouble: m.end };
        if (!parseReview(m.finalText).error) break;
    }
    return { ...gradeReview(task, m.finalText), turns, served: m.served, trouble: null };
}

/**
 * Run the tasks on `lanes` lanes. Reviews go first (seconds each); coding stops once the verdict is certain. Trouble that
 * is not the model's is retried once; if it stays, nothing more is started and the verdict stays null unless already settled.
 */
export async function runTrial({ attempt, lanes = LANES, log = console.error }) {
    const queue = [...REVIEW_TASKS, ...CODING_TASKS], results = [];
    let dead = false;
    const one = async (task) => {
        if (dead || (!task.diff && verdictOf(results))) return { status: 'skip', reason: dead ? 'endpoint trouble' : 'verdict already certain' };
        const t0 = Date.now(), tried = async () => attempt(task).catch((e) => ({ pass: false, reason: e.message, trouble: 'error' }));
        let r = await tried();
        const first = r.trouble;
        if (first && first !== 'spawn-failed') r = await tried();
        if (r.trouble) dead = true;
        const note = first ? ` [retried after ${first}]` : '';
        return { status: r.trouble ? 'error' : r.pass ? 'pass' : 'fail', reason: r.reason + note, seconds: Math.round((Date.now() - t0) / 1000), turns: r.turns, served: r.served };
    };
    let next = 0;
    await Promise.all(Array.from({ length: lanes }, async () => {
        while (next < queue.length) {
            const task = queue[next++];
            const r = { id: task.id, ...(await one(task)) };
            results.push(r);
            log(`${r.id}: ${r.status} (${r.reason})`);
        }
    }));
    const order = [...CODING_TASKS, ...REVIEW_TASKS].map((t) => t.id);
    results.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    return { verdict: verdictOf(results), results };
}

export function table({ model, verdict, results }) {
    const row = (...c) => `${c[0].padEnd(14)}${c[1].padEnd(7)}${c[2].padStart(5)}${c[3].padStart(7)}  ${c[4]}`;
    return [row('task', 'result', 'sec', 'turns', 'reason'), ...results.map((r) => row(r.id, r.status, String(r.seconds ?? '-'), String(r.turns ?? '-'), r.reason)),
        `${model}: ${verdict ? `${verdict}. ${VERDICTS[verdict].next}` : 'error. No verdict: the endpoint or the tools failed. Fix that and run again.'}`].join('\n');
}

/** Docker (with node:22) and one small completion must work before any task counts against the model. */
async function preflight(model, root) {
    if (!(await dockerTest(root))) throw new Error('the node:22 test container failed on an empty folder');
    const probe = await chatOnce({ model, prompt: 'Reply with the word ok.', maxTokens: PROBE_MAX_TOKENS, minutes: 3, tries: 2 });
    if (!['success', 'length'].includes(probe.end)) throw new Error(`model ${model} did not answer (${probe.end}); ${describeRouter(resolveRouter())}`);
}

export async function main(argv = process.argv.slice(2), { check = preflight, attempts } = {}) {
    const { values: o } = parseArgs({ args: argv, options: { model: { type: 'string' }, json: { type: 'boolean' }, write: { type: 'boolean' }, keep: { type: 'boolean' } } });
    const model = o.model || defaultModel();
    const print = console.log;
    console.log = console.error; // runClaude narrates every tool call: keep stdout for the answer
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'model-trial-'));
    try {
        await check(model, root);
        const attempt = (task) => (task.diff ? reviewAttempt(task, { model }) : codingAttempt(task, { model, root }));
        const trial = await runTrial({ attempt: attempts || attempt });
        const out = { model, verdict: trial.verdict, at: new Date().toISOString(), results: trial.results };
        print(o.json ? JSON.stringify(out, null, 2) : table(out));
        if (!out.verdict) return 1;
        if (o.write) {
            const home = process.env.IMPS_HOME || join(homedir(), '.imps');
            mkdirSync(home, { recursive: true });
            writeFileSync(join(home, 'model-trial.json'), `${JSON.stringify(out, null, 2)}\n`);
        }
        return VERDICTS[out.verdict].exit;
    } catch (e) {
        console.error(`model-trial: ${e.message}`);
        return 1;
    } finally {
        console.log = print;
        if (o.keep) console.error(`kept: ${root}`);
        else rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
