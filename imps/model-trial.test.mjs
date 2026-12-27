// model-trial.mjs with a fake runner and a fake chat: no model, no Docker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codingAttempt, endpointTrouble, main, reviewAttempt, runTrial, table } from './model-trial.mjs';
import { IMP_TOOLS } from './runner.mjs';
import { CODING_TASKS, REVIEW_TASKS } from './model-trial-tasks.mjs';

const quiet = () => {};
const attempts = (outcome) => {
    const calls = [];
    return { calls, attempt: async (task) => { calls.push(task.id); return { turns: 1, reason: 'r', trouble: null, ...outcome(task, calls) }; } };
};

test('a coding run gets what an imp gets, and an empty diff fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'trial-run-'));
    try {
        let seen, row, brief;
        const run = async (o) => {
            seen = o;
            row = JSON.parse(readFileSync(join(o.env.IMPS_HOME, 'runs.jsonl'), 'utf8'));
            brief = readFileSync(row.brief, 'utf8');
            return { end: 'success', toolTurns: 3, served: ['m'] };
        };
        const r = await codingAttempt(CODING_TASKS[0], { model: 'local/x', root, run, test: async () => true });
        assert.deepEqual([r.pass, r.turns, r.trouble, r.reason], [false, 3, null, 'no file changed (run ended success)']);
        assert.equal(seen.tools, IMP_TOOLS);
        assert.equal(seen.model, 'local/x');
        assert.equal(seen.minutes, 5);
        assert.equal(row.worktree, seen.cwd.replaceAll('\\', '/'));
        assert.ok(seen.prompt.includes('You are an **imp**') && seen.prompt.includes('runtest.mjs'), 'preamble and test command');
        assert.match(brief, /--network none .*\/s:ro/);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('reviews run first, and coding stops once four passed', async () => {
    const { calls, attempt } = attempts(() => ({ pass: true }));
    const out = await runTrial({ attempt, lanes: 1, log: quiet });
    assert.equal(out.verdict, 'code');
    assert.deepEqual(calls, [...REVIEW_TASKS, ...CODING_TASKS.slice(0, 4)].map((t) => t.id));
    assert.equal(out.results.find((r) => r.id === 'long-file').status, 'skip');
    assert.match(table({ model: 'm', ...out }), /long-file\s+skip[\s\S]*m: code\. This machine may run imps/);
});

test('two coding failures end it: review when the reviews passed, none when they did not', async () => {
    for (const [reviews, verdict] of [[true, 'review'], [false, 'none']]) {
        const { calls, attempt } = attempts((task) => ({ pass: task.diff ? reviews : false }));
        assert.equal((await runTrial({ attempt, lanes: 1, log: quiet })).verdict, verdict);
        assert.equal(calls.length, 4);
    }
});

test('a stall is retried once and said so; trouble that stays is an error, not a failed task', async () => {
    const once = attempts((task, calls) => (calls.length === 1 ? { pass: false, trouble: 'router-stall' } : { pass: true }));
    const ok = await runTrial({ attempt: once.attempt, lanes: 1, log: quiet });
    assert.equal(ok.verdict, 'code');
    assert.match(ok.results.find((r) => r.id === REVIEW_TASKS[0].id).reason, /retried after router-stall/);

    const dead = attempts(() => ({ pass: false, trouble: 'api-error' }));
    const out = await runTrial({ attempt: dead.attempt, lanes: 1, log: quiet });
    assert.equal(out.verdict, null);
    assert.equal(dead.calls.length, 2);
    assert.deepEqual([...new Set(out.results.map((r) => r.status))].sort(), ['error', 'skip']);
    assert.match(table({ model: 'm', ...out }), /m: error\. No verdict/);
});

test('which run endings are the endpoint and which are the model', () => {
    for (const end of ['router-stall', 'spawn-failed', 'model-switched']) assert.equal(endpointTrouble({ end }), end);
    assert.equal(endpointTrouble({ end: 'success', isError: true, toolTurns: 4, finalText: 'API Error: 429 rate limit' }), 'api-error');
    for (const end of ['success', 'killed-max-turns', 'no-edit-timeout']) assert.equal(endpointTrouble({ end, served: ['m'], toolTurns: 5 }), null);
    assert.equal(endpointTrouble({ end: 'killed-timeout', served: ['m'], toolTurns: 9, firstEditTurn: 2 }), null);
});

test('a review asks again with more room, and a dead endpoint is not a missed bug', async () => {
    const asked = [];
    const replies = [{ end: 'length', finalText: 'thinking' }, { end: 'success', finalText: '```json\n{"findings":[]}\n```' }];
    const r = await reviewAttempt(REVIEW_TASKS[1], { model: 'm', ask: async (o) => { asked.push(o); return replies[asked.length - 1]; } });
    assert.deepEqual([r.pass, r.turns, r.trouble], [true, 2, null]);
    assert.ok(asked[1].maxTokens > asked[0].maxTokens);
    assert.ok(asked[0].prompt.includes('imp reviewer') && asked[0].prompt.includes('DAY_MS'));
    const down = await reviewAttempt(REVIEW_TASKS[0], { model: 'm', ask: async () => ({ end: 'http-429', finalText: '' }) });
    assert.equal(down.trouble, 'http-429');
});

test('exit codes say the verdict, and --write stores it under IMPS_HOME', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'trial-home-')), before = process.env.IMPS_HOME, printed = [];
    process.env.IMPS_HOME = home;
    t.mock.method(console, 'error', quiet);
    t.mock.method(console, 'log', (s) => printed.push(s));
    t.after(() => { if (before === undefined) delete process.env.IMPS_HOME; else process.env.IMPS_HOME = before; rmSync(home, { recursive: true, force: true }); });
    const stored = join(home, 'model-trial.json');
    const exit = (outcome, check = async () => {}) => main(['--model', 'local/x', '--json', '--write'], { check, attempts: async (task) => ({ reason: 'r', trouble: null, ...outcome(task) }) });

    assert.equal(await exit(() => ({ pass: true }), async () => { throw new Error('unreachable'); }), 1);
    assert.equal(await exit(() => ({ pass: false, trouble: 'api-error' })), 1);
    assert.ok(!existsSync(stored), 'an error is not a verdict');
    assert.equal(await exit((task) => ({ pass: !!task.diff })), 3);
    assert.equal(await exit(() => ({ pass: false })), 4);
    assert.equal(await exit(() => ({ pass: true })), 0);
    const saved = JSON.parse(readFileSync(stored, 'utf8'));
    assert.deepEqual([saved.model, saved.verdict, saved.results.length, Object.keys(saved)], ['local/x', 'code', 7, ['model', 'verdict', 'at', 'results']]);
    assert.deepEqual(JSON.parse(printed.at(-1)), saved);
});
