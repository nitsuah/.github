#!/usr/bin/env node
// Feeder: when the imp queue runs low, file narrow issues with exact briefs, from TASKS.md or for untested modules.
//   node feed.mjs [--dry-run] [--repo name]
// Opt-in: ~/.imps/config.json { "feed": true } (a --dry-run works without it and files nothing). groom.mjs runs it
// after each pass, so it needs no task of its own. Config: feedBelow, feedPerRun, feedDailyCap, feedRepos: [...].
// State: ~/.imps/feed.json. Every filed issue and skip reason: ~/.imps/feed.jsonl. Contract: STANDARD.md § Feeder.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULTS } from './defaults.mjs';
import { BRIEF_MARK, configNumber, parseBriefAuthors } from './lib.mjs';
import { HOME, chat, rows } from './runner.mjs';
import { groomEligible, fetchRepoTree, treeContext, treeExists } from './groom-select.mjs';
import { promotionVerdict } from './groom-promote.mjs';
import { FEED_DEFAULTS, buildBrief, criticPrompt, draftProblems, draftPrompt, fedOutcome, feedHold, parseVerdict, pickPrompt, repoPaused, testPrompt } from './feed-lib.mjs';
import { TEST_FILE, bestRecipe, moduleProblem, parseDraft, parsePick, parseTasks, pickProblem, taskKey, taskSkipReason, untestedModules } from './feed-tasks.mjs';

const { values: o } = parseArgs({ options: { 'dry-run': { type: 'boolean', default: false }, repo: { type: 'string' } } });
const dry = o['dry-run'];
const owner = DEFAULTS.owner;
const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return d; } };
const config = readJson(join(HOME, 'config.json'), {});
if (!dry && config.feed !== true) {
    console.log('feed: off (opt in with "feed": true in ~/.imps/config.json)');
    process.exit(0);
}

const limits = {
    ...FEED_DEFAULTS,
    below: configNumber(config, 'feedBelow', FEED_DEFAULTS.below),
    perRun: configNumber(config, 'feedPerRun', FEED_DEFAULTS.perRun),
    dailyCap: configNumber(config, 'feedDailyCap', FEED_DEFAULTS.dailyCap),
};
const gh = (args) => {
    const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(' ')}: ${String(r.stderr || r.error?.message || '').trim().slice(0, 200)}`);
    return r.stdout;
};
const file = (repo, path) => {
    try { return gh(['api', `repos/${owner}/${repo}/contents/${path}`, '-H', 'Accept: application/vnd.github.raw']).replace(/\r\n/g, '\n'); } catch { return null; }
};
const log = (e) => {
    console.log(`feed: ${JSON.stringify(e)}`);
    if (!dry) appendFileSync(join(HOME, 'feed.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`);
};

const STATE = join(HOME, 'feed.json');
const state = { fed: [], rejected: {}, ...readJson(STATE, {}) };
const save = () => { if (!dry) writeFileSync(STATE, `${JSON.stringify(state, null, 2)}\n`); };
const today = new Date().toISOString().slice(0, 10);

// Learn how earlier fed issues ended, so a repo whose briefs keep failing is paused.
for (const f of state.fed.filter((x) => !x.outcome).slice(-20)) {
    try {
        const i = JSON.parse(gh(['issue', 'view', String(f.issue), '-R', `${owner}/${f.repo}`, '--json', 'state,stateReason,labels']));
        f.outcome = fedOutcome({ ...i, labels: i.labels.map((l) => l.name) });
    } catch { /* decided next time */ }
}
save();

const ledger = rows();
let ready;
try {
    ready = JSON.parse(gh(['search', 'issues', '--owner', owner, '--state', 'open', '--label', 'imp:ready', '--limit', '100', '--json', 'number'])).length;
} catch (e) {
    log({ event: 'hold', reason: `queue unreadable: ${e.message}` });
    process.exit(0);
}
const hold = feedHold({ ready, filedToday: state.fed.filter((f) => f.at.startsWith(today)).length, rows: ledger, limits, circuitOpen: readJson(join(HOME, 'circuit.json'), {}).open === true });
if (hold) {
    log({ event: 'hold', reason: hold });
    if (!dry) process.exit(0);
}

// Repos with a brief that merged: newest first, and only their commands are ever used.
const merged = ledger.filter((r) => r.outcome === 'merged').sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
const recipes = new Map();
for (const repo of new Set(merged.map((r) => r.repo))) {
    const briefs = merged.filter((r) => r.repo === repo).slice(0, 12).map((r) => join(HOME, 'briefs', `${repo}-${r.issue}.md`)).filter(existsSync).map((p) => readFileSync(p, 'utf8'));
    const recipe = bestRecipe(briefs, repo);
    if (recipe) recipes.set(repo, recipe);
}
// Least recently fed first, so one repo cannot take every slot.
const lastFed = (repo) => state.fed.findLast((f) => f.repo === repo)?.at || '';
const wanted = o.repo ? [o.repo] : (Array.isArray(config.feedRepos) ? config.feedRepos : [...recipes.keys()]);
const repos = wanted.filter((r) => recipes.has(r)).sort((a, b) => lastFed(a).localeCompare(lastFed(b)));
let poster = null;
try { poster = gh(['api', 'user', '--jq', '.login']).trim(); } catch { /* the promotion check holds an unknown poster */ }

const ask = async (prompt, maxTokens) => {
    const r = await chat({ prompt, maxTokens, minutes: 8, stream: true });
    if (r.end !== 'success' || !r.finalText) throw new Error(`model call ended ${r.end}${r.finalText ? '' : ' with no text'}`);
    return r.finalText;
};

const setAside = (repo, key, why) => { state.rejected[`${repo}:${key}`] = { at: new Date().toISOString(), why }; };

/** Two tries at a draft: the second one sees exactly which checks the first one failed. */
async function draftFor(prompt, pick, contents, testOnly) {
    let problems = [];
    for (let n = 0; n < 2; n++) {
        const text = await ask(problems.length ? `${prompt}\n\nYour last answer was refused: ${problems.join('; ')}. Answer again in full.` : prompt, 8000);
        if (/^\W*NONE\W*:/m.test(text)) return { why: `drafter: ${text.trim().slice(0, 160)}` };
        const draft = parseDraft(text);
        // Test code in an edit block is only an illustration: the TESTS list is what the imp works from.
        draft.edits = draft.edits.filter((e) => e.file !== pick.test);
        problems = draftProblems(draft, contents, limits, testOnly);
        if (!problems.length) return { draft };
    }
    return { why: problems.join('; ') };
}
