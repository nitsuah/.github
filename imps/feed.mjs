#!/usr/bin/env node
// Feeder: when the imp queue runs low, file narrow issues with exact briefs: the next slice of big work, TASKS.md items, untested modules.
//   node feed.mjs [--dry-run] [--repo name]
// Opt-in: ~/.imps/config.json { "feed": true } (a --dry-run works without it and files nothing). The dispatcher starts it
// when the queue is low (feed-trigger.mjs), so it needs no task of its own.
// Config: feedBelow, feedPerRun, feedDailyCap, feedEveryMinutes, feedLanes, feedReadyPerRepo, feedRepos: [...].
// State: ~/.imps/feed.json. Every filed issue and skip reason: ~/.imps/feed.jsonl. Contract: STANDARD.md § Feeder.
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { feedLanes, reclaimDockerCache } from './capacity.mjs';
import { DEFAULTS } from './defaults.mjs';
import { missingImports, snapFinds } from './feed-repair.mjs';
import { feedOrder, feedPaused, pausedLine } from './feed-tiers.mjs';
import { BRIEF_MARK, configNumber, isPidAlive, normalizeRepoExclusions, parseBriefAuthors } from './lib.mjs';
import { discoverQueueCandidates } from './queue-discovery.mjs';
import { jobModel, maxOnlyRefusal } from './job-model.mjs';
import { acquireLock, releaseLock } from './locks.mjs';
import { HOME, chat, git, rows, runClaude } from './runner.mjs';
import { targetCheckout } from './checkout.mjs';
import { PLANNER_RULES, PLANNER_RUN, closeCheckout, evidence, openCheckout, plainAnswer, plannerAnswer, plannerOn, withEvidence } from './planner.mjs';
import { groomEligible, fetchRepoTree, treeContext, treeExists } from './groom/groom-select.mjs';
import { inScope, promotionVerdict, sensitiveTerm } from './groom/groom-promote.mjs';
import { FEED_DEFAULTS, RETRY_TRIES, buildBrief, fedElsewhere, handOff, inPool, epicDone, refusal, refusedBefore, retryDue, freshRefusal, criticPrompt, draftProblems, draftPrompt, fedOutcome, feedHold, parseVerdict, pauseReason, pickPrompt, repoPaused, testPrompt } from './feed-lib.mjs';
import { TASTE_DEFAULTS, TASTE_LABEL, parseTaste, tasteBody, tasteCandidates, tasteCriticPrompt, tasteProblem, tastePrompt, tasteRecord } from './tastemaker.mjs';
import { epicFiles, epicFinished, epicItem, epicPrompt, moveBrief, moveProblem, parseMove } from './feed-epic.mjs';
import { SIZE_DEFAULTS, countLines } from './guards/size-ratchet.mjs';
import { runnableCount } from './dispatch-quiet.mjs';
import { SPLIT_LABEL, doneSlices, ownerNotes, parseSlice, sliceHold, slicePrompt, sliceProblem, splitItem, tidySlice, folderList } from './feed-slice.mjs';
import { TEST_FILE, bestRecipe, moduleProblem, parseDraft, parsePick, parseTasks, pickProblem, taskKey, taskSkipReason, untestedModules } from './feed-tasks.mjs';
import { stopGate } from './fleet-stop.mjs';

const { values: o } = parseArgs({ options: { 'dry-run': { type: 'boolean', default: false }, repo: { type: 'string' }, force: { type: 'boolean', default: false } } });
const dry = o['dry-run'];
const owner = DEFAULTS.owner;
const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return d; } };
const config = readJson(join(HOME, 'config.json'), {});
// Paused by default until the backlog is cleaned (feed-tiers.mjs). A --dry-run files nothing, so it still runs.
const pause = feedPaused({ config, force: o.force });
if (pause.paused && !dry) {
    console.log(pausedLine(pause.why));
    process.exit(0);
}
if (!dry && config.feed !== true) {
    console.log('feed: off (opt in with "feed": true in ~/.imps/config.json)');
    process.exit(0);
}
if (!stopGate('feed')) process.exit(0);

const limits = {
    ...FEED_DEFAULTS,
    below: configNumber(config, 'feedBelow', FEED_DEFAULTS.below),
    perRun: configNumber(config, 'feedPerRun', FEED_DEFAULTS.perRun),
    dailyCap: configNumber(config, 'feedDailyCap', FEED_DEFAULTS.dailyCap),
    readyPerRepo: configNumber(config, 'feedReadyPerRepo', FEED_DEFAULTS.readyPerRepo),
};
const gh = (args) => {
    // A pass runs for minutes, so look again before each issue it files.
    if (args[0] === 'issue' && args[1] === 'create' && !stopGate('feed', { fresh: true })) throw new Error('fleet stopped');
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

// One feeder at a time: groom-triggered and standalone runs share feed.json and would file the same task twice.
const LOCK = join(HOME, 'feed.lock');
const me = { pid: process.pid, startedAt: new Date().toISOString() };
const lockStale = (st) => { try { return isPidAlive(JSON.parse(st.text).pid) ? (Date.now() - st.mtimeMs > 3 * 3600_000 ? 'over 3 h old' : null) : 'owner gone'; } catch { return 'unreadable'; } };
if (!dry && !acquireLock(LOCK, me, lockStale)) { console.log('feed: another feeder run holds feed.lock'); process.exit(0); }
process.on('exit', () => { if (!dry) releaseLock(LOCK, me); });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130)); // so 'exit' runs and frees the lock

const STATE = join(HOME, 'feed.json');
const state = { fed: [], rejected: {}, ...readJson(STATE, {}), triedAt: new Date().toISOString() };
const save = () => { if (!dry) writeFileSync(STATE, `${JSON.stringify(state, null, 2)}\n`); };
// Asked each time: a pass can cross UTC midnight.
const today = () => new Date().toISOString().slice(0, 10);
const fedToday = () => state.fed.filter((f) => f.at.startsWith(today())).length;

// A run that died mid-filing left an issue with no brief: close it and free the task (it still counts for the day).
for (const f of state.fed.filter((x) => x.filing)) {
    try { gh(['issue', 'close', String(f.issue), '-R', `${owner}/${f.repo}`, '--reason', 'not planned', '--comment', 'The feeder stopped before this got its brief, so it is closed.']); } catch { /* closed by hand already */ }
    Object.assign(f, { rolledBack: true, outcome: 'rolled-back', filing: undefined });
}
// Learn how earlier fed issues ended, so a repo whose briefs keep failing is paused. Least recently checked first,
// so every undecided record is read in turn; outcomeAt (not the filing time) starts the pause.
const byChecked = (a, b) => ((a.checkedAt || '') < (b.checkedAt || '') ? -1 : 1);
for (const f of state.fed.filter((x) => !x.outcome).sort(byChecked).slice(0, 20)) {
    f.checkedAt = new Date().toISOString();
    try {
        const i = JSON.parse(gh(['issue', 'view', String(f.issue), '-R', `${owner}/${f.repo}`, '--json', 'state,stateReason,labels,comments']));
        f.outcome = fedOutcome({ ...i, labels: i.labels.map((l) => l.name) });
        // The gate found the copied command failing before any change: never copy that one again. felguard may have relabelled
        // the issue by now, so the comment decides (kryptos#401-404 all ran the same dead command).
        if (f.outcome !== 'done' && i.comments.some((c) => c.body.startsWith('<!-- imp-brief-broken -->'))) [f.broken, f.outcome] = [true, 'failed'];
        if (f.outcome) f.outcomeAt = f.checkedAt;
        // The work is still in TASKS.md or in the parent issue, and the feeder plans it afresh from there.
        if (!dry && f.outcome === 'failed' && i.state === 'OPEN' && i.labels.some((l) => l.name === SPLIT_LABEL)) {
            gh(['issue', 'close', String(f.issue), '-R', `${owner}/${f.repo}`, '--reason', 'not planned', '--comment', `<!-- imp-split -->\nClosed: ${f.broken ? 'its test command no longer runs, so the feeder will not use that command again' : 'the imps could not land this slice'}. The feeder plans it afresh.`]);
        }
    } catch { /* decided next time */ }
}
save();

const ledger = rows();
let ready;
try {
    // Only what an imp could run: three ready issues in an excluded repo used to count as half a queue, and six briefs waiting
    // on one unfinished dependency held the feeder shut for days.
    const rowsReady = JSON.parse(gh(['search', 'issues', '--owner', owner, '--state', 'open', '--label', 'imp:ready', '--limit', '100', '--json', 'number,repository,labels'])).map((i) => ({ ...i, searchedOwner: owner }));
    ready = runnableCount(discoverQueueCandidates(rowsReady, normalizeRepoExclusions(config.excludeRepos)), join(HOME, 'blocked-dep.json'));
} catch (e) {
    log({ event: 'hold', reason: `queue unreadable: ${e.message}` });
    process.exit(0);
}
const hold = feedHold({ ready, filedToday: fedToday(), rows: ledger, limits, circuitOpen: readJson(join(HOME, 'circuit.json'), {}).open === true });
if (hold) {
    log({ event: 'hold', reason: hold });
    if (!dry) process.exit(0);
}

// Repos with a brief that merged: newest first, and only their commands are ever used.
const merged = ledger.filter((r) => r.outcome === 'merged').sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
const recipes = new Map();
for (const repo of new Set(merged.map((r) => r.repo))) {
    const briefs = merged.filter((r) => r.repo === repo).slice(0, 12).map((r) => join(HOME, 'briefs', `${repo}-${r.issue}.md`)).filter(existsSync).map((p) => readFileSync(p, 'utf8'));
    const recipe = bestRecipe(briefs, repo, state.fed.filter((f) => f.repo === repo && f.broken).map((f) => f.command));
    if (recipe) recipes.set(repo, recipe);
}
// Least recently fed first, so one repo cannot take every slot.
const lastFed = (repo) => state.fed.findLast((f) => f.repo === repo)?.at || '';
const wanted = o.repo ? [o.repo] : (Array.isArray(config.feedRepos) ? config.feedRepos : [...recipes.keys()]);
// Tier 1-2 only; Tier 3 joins at the end and is fed only when nothing above it filed (repo-tiers.json "feed").
// Each repo once: two lanes on one repo would share its checkout and could file the same task.
for (const r of wanted.filter((x) => maxOnlyRefusal(x))) log({ event: 'skip-max-only', repo: r, reason: maxOnlyRefusal(r) });
const fair = [...new Set(wanted)].filter((r) => recipes.has(r) && !maxOnlyRefusal(r)).sort((a, b) => lastFed(a).localeCompare(lastFed(b)));
const tiered = o.repo ? { order: fair, fallback: new Set() } : feedOrder(fair); // an explicit --repo is the owner's call
const repos = tiered.order;
let poster = null;
try { poster = gh(['api', 'user', '--jq', '.login']).trim(); } catch { /* the promotion check holds an unknown poster */ }

// Several repos are planned at once, so each has its own scratch state:
//   planned:  who answered for it: 'runner', 'chat' or both
//   checkout: its clean checkout: { repoDir, dir }, dir null when it could not be made
//   found:    what the runner read for the work at hand: the draft and the second review use it too
const scratch = new AsyncLocalStorage();
const briefModel = jobModel('brief', config);
/** With `look`, a read-only runner looks at the repo first. If it gives no answer, one plain 9router call answers from what it read. */
const ask = async (prompt, maxTokens, { repo = null, look = false } = {}) => {
    const s = scratch.getStore();
    if (look && plannerOn(config)) {
        if (!s.checkout) {
            const repoDir = targetCheckout(repo, { exists: existsSync, originOf: (d) => git(d, 'remote', 'get-url', 'origin').out }).path;
            s.checkout = { repoDir, dir: openCheckout(repoDir, join(HOME, 'plan', repo), git) };
        }
        const m = s.checkout.dir && await runClaude({ ...PLANNER_RUN, cwd: s.checkout.dir, model: briefModel, prompt: `${prompt}${PLANNER_RULES}`, transcript: join(HOME, 'plan', `${repo}.jsonl`) });
        try { s.found = m ? evidence(readFileSync(join(HOME, 'plan', `${repo}.jsonl`), 'utf8'), s.checkout.dir) : ''; } catch { s.found = ''; }
        const text = m && plannerAnswer(m);
        if (text) { s.planned.add('runner'); return text; }
        if (!s.found) log({ event: 'planner-fallback', repo, reason: m ? `${m.end}, ${m.toolTurns} lookups` : 'no checkout' });
    }
    s.planned.add(repo && s.found ? 'runner' : 'chat');
    if (repo) prompt = withEvidence(prompt, s.found);
    return plainAnswer((q) => chat({ model: briefModel, ...q }), { prompt, maxTokens, looked: Boolean(repo && s.found), patient: true });
};

/** Nothing an imp can do here: make the product call for one waiting TASKS.md item and file it to be sliced (tastemaker.mjs). One per pass. */
const tasteOn = config.tastemaker === true || dry;
let tasteTries = 0; // up to RETRY_TRIES repos a pass, until one spec is filed
let tasted = false;
async function taste({ repo, all, tree, why }) {
    const tastedToday = (state.taste || []).filter((t) => t.at.startsWith(today())).length;
    if (!tasteOn || tasted || tasteTries >= RETRY_TRIES || tastedToday >= configNumber(config, 'tasteDailyCap', TASTE_DEFAULTS.dailyCap)) return null;
    const items = tasteCandidates(all, { repo, state });
    if (!items.length) return null;
    tasteTries++;
    const about = [file(repo, 'docs/FEATURES.md') ?? file(repo, 'FEATURES.md'), file(repo, 'README.md')].filter(Boolean).join('\n\n');
    const before = items.map((i, n) => refusedBefore(state.rejected[`${repo}:taste:${i.key}`]).replace(/^\s*Earlier/, `Item ${n + 1}: earlier`)).filter(Boolean);
    const prompt = tastePrompt({ repo, items, about, tree: treeContext(tree, { max: 400 }) }) + (before.length ? `\n\n# Refused before\n${before.join('\n')}` : '');
    let t;
    let bad = '';
    for (let n = 0; n < 2 && (n === 0 || !t.none); n++) {
        t = parseTaste(await ask(bad ? `${prompt}\n\nYour last answer was refused: ${bad}. Answer again in full.` : prompt, 12_000, { repo, look: n === 0 }), items.length);
        bad = tasteProblem(t, tree);
        if (!bad) break;
    }
    const item = items[t.item];
    if (bad) { setAside(repo, item ? `taste:${item.key}` : 'taste', bad); why.push(`taste: ${bad}`); return null; }
    const body = tasteBody(t, item, today());
    const critic = parseVerdict(await ask(tasteCriticPrompt({ item, spec: `${t.title}\n${body}` }), 8000, { repo }));
    if (!critic.ok) { setAside(repo, `taste:${item.key}`, `critic: ${critic.why}`); why.push(`taste critic: ${critic.why}`); return null; }
    if (tasted) return null; // another repo's spec was filed while this one was planned
    if (dry) return { tasted: `${repo} (dry run)`, task: item.title.slice(0, 80), brief: `${t.title}\n${body}` };
    for (const [l, c] of [[TASTE_LABEL, 'c5def5'], [SPLIT_LABEL, 'fbca04']]) {
        try { gh(['label', 'create', l, '-R', `${owner}/${repo}`, '-c', c]); } catch { /* exists */ }
    }
    const dir = mkdtempSync(join(tmpdir(), 'imp-taste-'));
    try {
        writeFileSync(join(dir, 'body.md'), body);
        const url = gh(['issue', 'create', '-R', `${owner}/${repo}`, '--title', t.title, '--body-file', join(dir, 'body.md'), '--label', `${TASTE_LABEL},${SPLIT_LABEL}`]).trim();
        (state.taste ||= []).push(tasteRecord(repo, item, Number(url.split('/').pop()), new Date().toISOString()));
        tasted = true;
        return { tasted: `${repo}#${url.split('/').pop()}`, task: item.title.slice(0, 80) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
}

const setAside = (repo, key, why) => { state.rejected[`${repo}:${key}`] = refusal(state.rejected[`${repo}:${key}`], why, [...scratch.getStore().planned].join('+'), new Date().toISOString()); };

/** Two tries at a draft: the second one sees exactly which checks the first one failed. */
async function draftFor(repo, prompt, pick, contents, testOnly, tree) {
    let problems = [];
    for (let n = 0; n < 2; n++) {
        const text = await ask(problems.length ? `${prompt}\n\nYour last answer was refused: ${problems.join('; ')}. Answer again in full.` : prompt, 16_000, { repo: testOnly ? null : repo });
        if (/^\W*NONE\W*:/m.test(text)) return { why: `drafter: ${text.trim().slice(0, 160)}` };
        const draft = parseDraft(text, contents);
        // Test code in an edit block is only an illustration: the TESTS list is what the imp works from.
        draft.edits = snapFinds(draft.edits.filter((e) => e.file !== pick.test), contents);
        problems = [...draftProblems(draft, contents, limits, testOnly), ...missingImports(draft.edits, tree, pick.create)];
        if (!problems.length) return { draft };
    }
    return { why: problems.join('; ') };
}

/** Source 1: an imp-sized TASKS.md item. Null (with the reason pushed to `why`) when none works out. */
async function fromTask({ repo, recipe, tree, items, why }) {
    const pick = parsePick(await ask(pickPrompt({ repo, items, tree: treeContext(tree, { max: 600 }), recipe }), 8000, { repo, look: true }), items.length);
    if (pick.none) {
        for (const i of items) setAside(repo, i.key, 'not picked');
        why.push(`nothing picked from ${items.length}: ${pick.none.slice(0, 100)}`);
        return null;
    }
    const item = items[pick.item];
    const no = (reason) => { setAside(repo, item.key, reason); why.push(`task "${item.title.slice(0, 50)}": ${reason}`); return null; };
    const bad = pickProblem(pick, tree, recipe);
    if (bad) return no(bad);
    const contents = {};
    for (const p of pick.sources) {
        const t = file(repo, p);
        if (t === null || t.split('\n').length > limits.maxFileLines) return no(`${p} is unreadable or over ${limits.maxFileLines} lines`);
        contents[p] = t;
    }
    const testExists = tree.includes(pick.test);
    const r = await draftFor(repo, draftPrompt({ repo, item, pick, contents, testText: testExists ? file(repo, pick.test) || '' : '' }), pick, contents, false, tree);
    return r.draft ? { item, pick, contents, draft: r.draft, testExists, testOnly: false } : no(r.why);
}

/** The next slice of work that is too big for one imp: an `imp:split` issue or a TASKS.md item. Null when there is none. */
async function fromSlice({ repo, recipe, tree, item, why }) {
    const no = (reason) => {
        setAside(repo, `slice:${item.key}`, reason);
        why.push(`slice of "${item.title.slice(0, 50)}": ${reason}`);
        const r = state.rejected[`${repo}:slice:${item.key}`];
        // Three plans refused, each told why the last ones were: the owner reviews it (felguard's digest label).
        for (const [i, args] of handOff({ r, parent: item.parent, slug: `${owner}/${repo}`, splitLabel: SPLIT_LABEL }).entries()) {
            if (dry) break;
            try { gh(args); } catch (e) { if (i) throw e; } // the label may exist already
        }
        return null;
    };
    const prompt = slicePrompt({ repo, item, recipe, tree: treeContext(tree, { max: 600 }), done: doneSlices(state.fed, repo, item.key), folders: folderList(tree, recipe) }) + refusedBefore(state.rejected[`${repo}:slice:${item.key}`]);
    let s;
    let bad = '';
    for (let n = 0; n < 2; n++) {
        s = tidySlice(parseSlice(await ask(bad ? `${prompt}\n\nYour last answer was refused: ${bad}. Choose again.` : prompt, 12_000, { repo, look: n === 0 })), tree);
        bad = s.slice ? sliceProblem(s, tree, recipe) : null;
        if (!bad) break;
    }
    if (s.done && item.parent && !dry) {
        gh(['issue', 'comment', String(item.parent), '-R', `${owner}/${repo}`, '--body', `<!-- imp-split -->\nNothing is left here that an imp can do: ${s.done}\n\nCheck it and close it, or add \`${SPLIT_LABEL}\` again with what is missing.`]);
        gh(['issue', 'edit', String(item.parent), '-R', `${owner}/${repo}`, '--remove-label', `${SPLIT_LABEL},imp:ready`]);
    }
    if (!s.slice || bad) return no(bad || (s.done ? `done: ${s.done}` : s.none));
    const contents = {};
    for (const p of new Set([...s.sources, ...s.read])) {
        const t = file(repo, p);
        if (t === null || t.split('\n').length > limits.maxFileLines) return no(`${p} is unreadable or over ${limits.maxFileLines} lines`);
        contents[p] = t;
    }
    if (s.create) contents[s.create] = null;
    const pick = { sources: s.sources, create: s.create, test: s.test };
    const work = { ...item, text: `${item.text}\n\nWrite only this slice of it: ${s.slice}` };
    const testExists = tree.includes(s.test);
    const r = await draftFor(repo, draftPrompt({ repo, item: work, pick, contents, testText: testExists ? file(repo, s.test) || '' : '' }), pick, contents, false, tree);
    if (r.draft?.edits.some((e) => !s.sources.includes(e.file) && e.file !== s.create)) return no('edits a file it was only given to read');
    return r.draft ? { item: work, pick, contents, draft: r.draft, testExists, testOnly: false, slice: s.slice } : no(r.why);
}

/** The next verbatim move off a file-split epic (feed-epic.mjs). Its brief is a `move: true` brief the imp follows; no drafter. */
async function fromEpic({ repo, recipe, tree, open, fresh, why }) {
    const [epic] = open.map((i) => epicItem(i, owner)).filter((i) => i && fresh(`slice:${i.key}`) && !sliceHold(state.fed, repo, i.key));
    if (!epic) return null;
    const no = (reason) => { setAside(repo, `slice:${epic.key}`, reason); why.push(`epic #${epic.parent}: ${reason}`); return null; };
    const listed = epicFiles(epic.text, tree);
    const sizes = {};
    let src = null;
    let text = '';
    for (const f of listed) {
        const t = file(repo, f);
        sizes[f] = t == null ? null : countLines(t);
        if (t != null && countLines(t) > SIZE_DEFAULTS.threshold) { src = f; text = t; break; }
    }
    if (!src && !epicFinished(listed, sizes, SIZE_DEFAULTS.threshold)) return no('no listed code file is still over the size threshold, and not every listed file was read (or none are listed); not closing the epic');
    if (!src) {
        if (!dry) for (const args of epicDone({ parent: epic.parent, slug: `${owner}/${repo}`, threshold: SIZE_DEFAULTS.threshold })) gh(args);
        why.push(`epic #${epic.parent}: done, closed`);
        return null;
    }
    const prompt = epicPrompt({ repo, file: src, text, epic: epic.text, recipe }) + refusedBefore(state.rejected[`${repo}:slice:${epic.key}`]);
    let m;
    let bad = '';
    for (let n = 0; n < 2 && !m?.none; n++) {
        m = parseMove(await ask(bad ? `${prompt}\n\nYour last answer was refused: ${bad}. Choose again.` : prompt, 12_000, { repo, look: n === 0 }));
        bad = moveProblem(m, tree, src, recipe, text);
        if (!bad) break;
    }
    if (bad) return no(bad);
    const title = `refactor: move ${m.names.length > 2 ? `${m.names.length} declarations` : m.names.join(' and ')} out of ${src.split('/').pop()}`.slice(0, 100);
    const why2 = `\`${src}\` is over ${SIZE_DEFAULTS.threshold} lines (epic #${epic.parent}). This moves ${m.names.join(', ')} into \`${m.create}\` verbatim, with re-exports, so no caller changes.`;
    return { item: epic, pick: { sources: [src], create: m.create, test: m.test }, contents: {}, testExists: tree.includes(m.test), testOnly: false, slice: true,
        draft: { title, why: why2, edits: [], tests: [] }, move: (issue) => moveBrief({ repo, issue, src, m, recipe }) };
}

/** Source 2: a small module no test is named after. Test only, so production code cannot change. */
async function fromModule({ repo, recipe, tree, fresh, why }) {
    const example = file(repo, tree.find((f) => TEST_FILE.test(f) && f.endsWith(recipe.ext)) || '') || '';
    let drafts = 0;
    for (const m of untestedModules(tree, recipe).filter((x) => fresh(taskKey(x.path)) && !state.fed.some((f) => f.repo === repo && f.key === taskKey(x.path) && !f.rolledBack)).slice(0, 25)) {
        if (drafts >= 2) break;
        const text = file(repo, m.path) || '';
        const bad = moduleProblem(text) || (tree.includes(m.test) ? `${m.test} exists` : null);
        if (bad) { setAside(repo, taskKey(m.path), bad); continue; }
        drafts++;
        const pick = { sources: [m.path], test: m.test };
        const contents = { [m.path]: text };
        const r = await draftFor(repo, testPrompt({ repo, pick, contents, example }), pick, contents, true, tree);
        const title = `No test file covers \`${m.path}\`.`;
        if (r.draft) return { item: { title, text: title, key: taskKey(m.path) }, pick, contents, draft: r.draft, testExists: false, testOnly: true };
        setAside(repo, taskKey(m.path), r.why);
        why.push(`${m.path}: ${r.why}`);
    }
    return null;
}

async function feedRepo(repo) {
    const recipe = recipes.get(repo);
    const info = JSON.parse(gh(['api', `repos/${owner}/${repo}`, '--jq', '{private,archived}']));
    if (info.private || info.archived) return { skip: 'private or archived' };
    const open = JSON.parse(gh(['issue', 'list', '-R', `${owner}/${repo}`, '--state', 'open', '--limit', '100', '--json', 'number,title,labels,body,author']));
    if (!dry && open.filter((i) => i.labels.some((l) => l.name === 'imp:ready')).length >= limits.readyPerRepo) return { skip: 'already has ready work' };
    const md = file(repo, 'TASKS.md') ?? file(repo, 'docs/TASKS.md') ?? '';
    // What another machine fed here: ~/.imps/feed.json is this machine's own.
    const past = JSON.parse(gh(['api', `repos/${owner}/${repo}/issues?state=all&creator=${owner}&per_page=100`]));
    state.fed.push(...fedElsewhere(past, repo, state.fed, new Set(open.map((i) => epicItem(i, owner)?.parent).filter(Boolean))));
    const fresh = (key) => freshRefusal(state.rejected[`${repo}:${key}`], key, { retryDays: limits.retryDays, planner: plannerOn(config) });
    const all = parseTasks(md);
    const items = all.filter((i) => !taskSkipReason(i) && fresh(i.key) && !state.fed.some((f) => f.repo === repo && f.key === i.key && !f.rolledBack)
        && groomEligible({ repo, title: i.title, body: i.text, labels: [], author: owner }, { owner }).ok).slice(0, 12);
    const tree = fetchRepoTree(gh, owner, repo);
    if (!tree || tree.truncated) return { skip: 'file list unavailable' };
    const why = [];
    // Split issues first: an imp already failed on them. Then whole small tasks, one slice of a big one, and tests for a module.
    const sliceable = (list) => list.filter((i) => fresh(`slice:${i.key}`) && !sliceHold(state.fed, repo, i.key));
    const splits = open.map((i) => splitItem(i, owner)).filter(Boolean);
    for (const i of splits) if (sensitiveTerm(inScope(i.text))) why.push(`#${i.parent} is held: it mentions "${sensitiveTerm(inScope(i.text))}"`);
    const [split] = sliceable(splits.filter((i) => !sensitiveTerm(inScope(i.text))));
    if (split) {
        const notes = ownerNotes(JSON.parse(gh(['issue', 'view', String(split.parent), '-R', `${owner}/${repo}`, '--json', 'comments'])).comments, owner);
        if (notes) split.text += `\n\n# Later notes from the owner (they win over the text above; if they say the work is wrong as written, plan what they ask for)\n${notes}`;
    }
    let work = split ? await fromSlice({ repo, recipe, tree, item: split, why }) : null;
    if (!work) work = await fromEpic({ repo, recipe, tree, open, fresh, why });
    if (!work && items.length) work = await fromTask({ repo, recipe, tree, items, why });
    for (const big of sliceable(all.filter((i) => !taskSkipReason(i))).slice(0, 2)) work ||= await fromSlice({ repo, recipe, tree, item: big, why });
    if (!work) work = await fromModule({ repo, recipe, tree, fresh, why });
    if (!work) { const t = await taste({ repo, all, tree, why }); if (t) return t; }
    if (!work) return { skip: why.join(' | ') || `no imp-sized task (${all.length} open) and no untested module` };
    const { item, pick, contents, draft, testExists, testOnly, slice } = work;
    const reject = (reason) => { setAside(repo, slice ? `slice:${item.key}` : item.key, reason); return { skip: [...why, reason].join(' | '), task: item.title.slice(0, 80) }; };
    if (open.some((i) => i.title.toLowerCase() === draft.title.toLowerCase())) return reject('an open issue has the same title');

    const brief = (issue) => (work.move ? work.move(issue) : buildBrief({ repo, issue, draft, pick, recipe, testExists }));
    // ownerKeywordHold: a model wrote this, so the owner's exemption from the sensitive-word hold does not apply.
    const verdict = promotionVerdict({
        issue: { repo, number: 1, title: draft.title, body: work.move ? draft.why : inScope(item.text), labels: [], author: owner },
        briefText: brief(1), owner, poster, briefAuthors: parseBriefAuthors(process.env.IMPS_BRIEF_AUTHORS), ownerKeywordHold: true,
        // sliceProblem already checked that the file to create sits beside others like it.
        exists: (p) => p === pick.create || treeExists(tree)(p),
        read: (p) => file(repo, p),
    });
    if (!verdict.promote) return reject(verdict.reasons.join('; '));
    // A move brief has no drafted code to review: moveProblem checked the names, the paths and the test.
    const critic = work.move ? { ok: true } : parseVerdict(await ask(criticPrompt({ item, brief: brief(1), contents, testOnly }), 12_000, { repo: testOnly ? null : repo }));
    if (!critic.ok) return reject(`critic: ${critic.why}`);
    if (dry) return { filed: `${repo} (dry run)`, task: item.title.slice(0, 80), brief: `${draft.title}\n${brief(1)}` };

    // Nothing below awaits, so repos planned at the same time cannot pass the daily cap together.
    if (fedToday() >= limits.dailyCap) return { skip: 'daily cap reached while this was planned' };
    const dir = mkdtempSync(join(tmpdir(), 'imp-feed-'));
    const body = (text) => { const p = join(dir, 'body.md'); writeFileSync(p, text); return p; };
    let issue;
    let rec = null;
    try {
        for (const [l, c] of [['no-changelog', 'ededed'], ['imp:ready', '0e8a16']]) {
            try { gh(['label', 'create', l, '-R', `${owner}/${repo}`, '-c', c]); } catch { /* exists */ }
        }
        const url = gh(['issue', 'create', '-R', `${owner}/${repo}`, '--title', draft.title, '--body-file', body(`${draft.why}\n\n${testOnly ? item.title : item.parent ? `Part of #${item.parent}.` : `${slice ? 'One slice of a TASKS.md item' : 'From TASKS.md'}: ${item.title}`}\n\nFiled by the imps feeder.`)]).trim();
        issue = Number(url.split('/').pop());
        // Recorded before anything else can fail, so the task is never filed twice (and the daily cap counts it).
        rec = { repo, issue, key: item.key, title: draft.title, command: recipe.test, planner: [...scratch.getStore().planned].join('+'), at: new Date().toISOString(), outcome: '', filing: true };
        state.fed.push(rec);
        save();
        gh(['issue', 'comment', String(issue), '-R', `${owner}/${repo}`, '--body-file', body(`${BRIEF_MARK}\nFiled by the imps feeder. Remove \`imp:ready\` to stop it.\n\`\`\`markdown\n${brief(issue)}\n\`\`\`\n`)]);
        gh(['issue', 'edit', String(issue), '-R', `${owner}/${repo}`, '--add-label', 'no-changelog,imp:ready']);
        delete rec.filing;
        if (item.parent) try { gh(['issue', 'comment', String(item.parent), '-R', `${owner}/${repo}`, '--body', `<!-- imp-split -->\nSplit off #${issue}: ${draft.title}. The next slice is planned when it merges.`]); } catch { /* the child links here anyway */ }
        return { filed: `${repo}#${issue}`, task: item.title.slice(0, 80) };
    } catch (e) {
        if (issue) {
            try { gh(['issue', 'close', String(issue), '-R', `${owner}/${repo}`, '--reason', 'not planned', '--comment', 'The feeder could not finish filing this, so it is closed.']); } catch { /* reported below */ }
        }
        // Rolled back: still counts toward today's cap, but the task may be fed again and is not a brief failure.
        if (rec) [rec.rolledBack, rec.outcome, rec.filing] = [true, 'rolled-back', undefined];
        throw e;
    } finally { rmSync(dir, { recursive: true, force: true }); }
}

let filed = 0;
let upper = 0; // filings in Tier 1-2 repos: Tier 3 is fed only while this is 0
async function feedOne(repo) {
    if (filed >= limits.perRun) return;
    if (fedToday() >= limits.dailyCap) return log({ event: 'hold', repo, reason: 'daily cap reached' });
    if (upper > 0 && tiered.fallback.has(repo)) return log({ event: 'skip', repo, reason: 'tier 3: fed only when Tier 1-2 filed nothing' });
    if (repoPaused(state.fed, repo)) return log({ event: 'skip', repo, reason: pauseReason(state.fed, repo) });
    const s = scratch.getStore();
    const startedAt = Date.now();
    const done = (e) => log({ ...e, planner: [...s.planned].join('+') || undefined, seconds: Math.round((Date.now() - startedAt) / 1000) });
    try {
        const r = await feedRepo(repo);
        if (r.filed) { filed++; if (!tiered.fallback.has(repo)) upper++; }
        done(r.filed ? { event: 'filed', issue: r.filed, task: r.task } : r.tasted ? { event: 'tasted', issue: r.tasted, task: r.task } : { event: 'skip', repo, reason: r.skip });
        if (r.brief) console.log(r.brief);
    } catch (e) { done({ event: 'error', repo, reason: String(e.message).slice(0, 240), call: e.call }); } finally {
        if (s.checkout) closeCheckout(s.checkout.repoDir, join(HOME, 'plan', repo), git);
    }
    save();
}
// One repo at a time took 1 h 40 min for 14 repos and filed one issue (2026-12-26). Tier 3 waits until every Tier 1-2 repo is done.
if (!dry) reclaimDockerCache();
const lanes = feedLanes(config);
for (const group of [repos.filter((r) => !tiered.fallback.has(r)), repos.filter((r) => tiered.fallback.has(r))]) {
    await inPool(group, lanes, (repo) => scratch.run({ planned: new Set(), checkout: null, found: '' }, () => feedOne(repo)));
}
log({ event: 'done', filed, repos: repos.length, ready, lanes });
