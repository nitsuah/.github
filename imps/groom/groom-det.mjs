#!/usr/bin/env node
// Deterministic grooming each warlock cycle (2026-12-02: 44 of 63 issues had no imp label). No model. Skip parked/
// safety/vuln/ux/security/bookkeeping/Austin-only/research; requeue a dropped passing brief once; template a brief-less
// issue or label imp:needs-brief. node groom-det.mjs [--dry-run] [--max 3]. Kill switch IMPS_GROOM=0 / config.groom=false.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { DEFAULTS } from '../defaults.mjs';
import { BRIEF_MARK, briefFromComments, parseBrief, briefRepoName, repoSlug, resolveQueueOwners, parseBriefAuthors } from '../lib.mjs';
import { lintBrief } from '../brieflint.mjs';
import { promotionVerdict } from './groom-promote.mjs';
import { fitCommand } from './groom-profile.mjs';
import { rankByWsjf, wsjfOn } from '../wsjf.mjs';
import { groomEligible, isGroomable, isEpic, namedPaths, fetchRepoTree, treeExists, SKIP_REPOS } from './groom-select.mjs';
import { recentBrief } from './groom-lib.mjs';
import { rateGate } from '../rate-gate.mjs';
import { ghCache, withCacheSync } from '../gh-cache.mjs';
import { withLeases } from '../lease.mjs';
import { roleGate } from '../roles.mjs';
import { runnerBaseCheck } from './groom-base.mjs';
import { stopGate } from '../fleet-stop.mjs';

export const GROOM_MARK = '<!-- imp-groom';
const SKIP_LABEL = /^(?:parked|safety-critical|ux-review|security|needs-review|blocked|wontfix|duplicate|epic|tracking|vuln:.*|bot:.*|felguard:(?:lane-.*|needs-austin|lockfile))$/i;
const BOOKKEEPING = /^\s*(?:imps (?:heartbeat|leader|lease|stop|fleet stop)\b|felguard: needs austin|repo-health|triage:|decision:)|\bheartbeat\b|roll-?up/i;
const AUSTIN_ONLY = /\b(?:YOKAI|GHASTLY)\b|\btoken has no access\b|\b(?:rotate|mint|set) (?:the |a |an )?(?:\w+ )?(?:token|secret|api key)\b|\bkey custody\b|\bprivate key\b|\bbilling\b|\bdashboard\b/i;
export const RESEARCH = /^\s*research\b|\bprimary sources?\b|\bverify\b[^.\n]{0,60}\bsources?\b/i;
const PARENT = /\btracking issue\b|\bparent (?:tracker|issue)\b|\bchild(?:ren)? (?:lifecycle|issues?)\b|<!-- imp-epic -->|<!-- imp-triage -->/i;
const FELL_OUT = /<!-- imp-commit-recovery-failed -->|<!-- felguard \{[^}]*"remedy":"split"[^}]*\} -->|<!-- imp-run \{[^}]*\} -->/;
const TEST_ISSUE = /^\s*test\b|\bunit coverage\b|\btest-only\b|\badd (?:a |focused )?tests?\b/i;
const SPLIT_ISSUE = /^\s*(?:refactor: )?split \S+\.\w+/i;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.\w+$|(?:^|\/)test_[\w-]+\.py$/i;
const BARE = /(?<![\w./-])[\w-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|css|html|vue|svelte)\b/g;

const names = (labels = []) => labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean);
export const briefHash = (brief) => createHash('sha256').update(String(brief).trim()).digest('hex').slice(0, 12);

/** Extract brief from issue body starting at <!-- imp-brief --> marker. Returns brief text or null. */
export function briefFromBody(body = '') {
    const text = String(body).replace(/\r\n/g, '\n').trimStart();
    // Marker-first only (#679): a marker quoted later in prose or an example is not a body brief.
    if (!text.startsWith(BRIEF_MARK)) return null;
    let briefText = text.slice(BRIEF_MARK.length);
    // Strip leading markdown fence if present
    briefText = briefText.trimStart();
    const fenceMatch = briefText.match(/^```(?:markdown|md)?\n([\s\S]*?)\n```/);
    if (fenceMatch) briefText = fenceMatch[1];
    return briefText.trim() + '\n';
}

/** Remove CHANGELOG.md from allow: list and clean up any trailing comma. */
function stripChangelogFromAllow(brief) {
    // Only the front matter, every allow: line (parseBrief keeps the last duplicate), and only
    // horizontal whitespace, so an empty allow: never swallows the next field.
    const m = /^(---\n)([\s\S]*?)(\n---)/.exec(brief);
    if (!m) return brief;
    const fm = m[2].replace(/^allow:[ \t]*(.*)$/gm, (match, allow) => {
        const parts = allow.split(',').map((p) => p.trim()).filter((p) => p && p.toLowerCase() !== 'changelog.md');
        return parts.length ? `allow: ${parts.join(', ')}` : 'allow:';
    });
    return m[1] + fm + m[3] + brief.slice(m[0].length);
}
const marks = (comments) => comments.map((c) => String(c.body || '').match(/<!-- imp-groom (\{.*?\}) -->/)).filter(Boolean).map((m) => { try { return JSON.parse(m[1]); } catch { return {}; } });

/** Why an issue is out of grooming's reach, or null. Checks only the issue itself (no API calls). */
export function skipReason(issue = {}) {
    const labels = names(issue.labels);
    if (labels.some((l) => l.startsWith('imp:'))) return 'already has an imp:* label';
    const bad = labels.find((l) => SKIP_LABEL.test(l));
    if (bad) return `label ${bad}`;
    const groomable = isGroomable(issue);
    if (!groomable.ok) return groomable.reason;
    if (SKIP_REPOS.has(String(issue.repo || '').toLowerCase())) return `repo ${issue.repo} is never groomed`;
    if (BOOKKEEPING.test(issue.title || '')) return 'bookkeeping issue';
    // Repo file paths are cut first (vigil#769: components/dashboard/…). namedPaths leaves URLs, so a console link still counts.
    const said = `${issue.title}\n${issue.body || ''}`;
    if (AUSTIN_ONLY.test(namedPaths(said, Infinity).reduce((t, f) => t.replaceAll(f, ' '), said))) return "needs Austin's machine, account or money";
    if (RESEARCH.test(issue.title || '')) return 'source research needs a browser session, not an imp';
    return null;
}

/** Repo files named in an issue: dir/file paths that exist, plus bare file names with one match in the tree. */
export function issueFiles(text = '', tree = []) {
    const exists = treeExists(tree);
    const out = namedPaths(text, 6).filter((p) => exists(p));
    for (const m of String(text).matchAll(BARE)) {
        const hits = tree.filter((p) => p.endsWith(`/${m[0]}`) || p === m[0]).filter((p) => !/(^|\/)(node_modules|dist|build|vendor)\//.test(p));
        if (hits.length === 1 && !out.includes(hits[0])) out.push(hits[0]);
    }
    return out.slice(0, 4);
}

/** One part of a split issue (split-plan.mjs): its own text only, or null. The parent's context names files of the other parts. */
export const partText = (body = '') => (/<!-- imp-split-child /.test(body) ? /^## Do this part only\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(body)?.[1].trim() || null : null);

/** Source files a part asks for that do not exist yet, in a folder the repo has. */
function newFiles(part, tree) {
    const exists = treeExists(tree);
    return namedPaths(part, 6).filter((p) => /\.\w+$/.test(p) && !exists(p) && p.includes('/') && exists(p.split('/').slice(0, 2).join('/'))).slice(0, 2);
}

/** The example's test command over the repo's whole suite, for a move with no test named after its file. Null for a runner we don't know. */
export function wholeSuite(cmd, exTests) {
    const [first, ...rest] = exTests, suffix = first.match(/\.(?:test|spec)\.\w+$/)?.[0];
    const all = /\b(?:vitest|jest|pytest)\b/.test(cmd) ? '' : /\bnode\b[^&|;]* --test\b/.test(cmd) && suffix && first.includes('/') ? ` ${first.slice(0, first.lastIndexOf('/'))}/*${suffix}` : null;
    return all === null ? null : rest.reduce((c, t) => c.replace(` ${t}`, ''), cmd.replace(` ${first}`, all));
}

/** The steps of a "split <file>" brief: one verbatim move into one new file beside it, everything still exported from the old one. */
const splitSteps = (file, tests) => ['## The change', `Move ONE cohesive group of top-level functions, hooks or constants out of \`${file}\` into ONE new file in the same folder, named for what it does. Take at most 300 lines, and enough to bring the file under 500 lines if one group can.`, '',
    '## Steps', '1. Create the new file with the imports the moved code needs, then the moved declarations exactly as they are, each exported.',
    `2. Delete them from \`${file}\`, import back the ones it still uses, and re-export every name it exported before, so no caller changes.`,
    '3. Change no logic, names or parameters, and touch no other file. The issue text below may list more parts: do only this one.',
    ...(tests.length ? [`4. ${tests.map((t) => `\`${t}\``).join(', ')} must pass unchanged.`] : ['4. No test is named after this file, so the whole test suite must pass unchanged.']), ''];

/** A templated brief from the issue text, or { reason } when one cannot be built without guessing. */
export function templateBrief({ repo, number, title = '', body = '', tree = [], example = null }) {
    if (!example) return { reason: 'no earlier brief in this repo to copy the test and lint commands from' };
    const ex = parseBrief(example).meta;
    const part = partText(body), scope = part || `${title}\n${body}`, created = part ? newFiles(part, tree) : [];
    let files = [...issueFiles(scope, tree), ...created];
    // "split <file>": a move brief for that one file. The usual 80 lines and no new files made these impossible (ats-fill#382, darkmoon#660-662).
    const target = (!part && SPLIT_ISSUE.test(title) && issueFiles(title, tree)[0]) || null;
    if (target && TEST_FILE.test(target)) return { reason: 'splits a test file: no test can show that every case survived the move, so a person or a lead does it' };
    if (target) files = [target, ...files.filter((p) => TEST_FILE.test(p))];
    const src = files.filter((p) => !TEST_FILE.test(p));
    if (!files.length) return { plan: true, reason: 'the issue names no file that exists on the default branch (name the file and function to change)' };
    const isTest = !target && TEST_ISSUE.test(scope);
    const exTests = [...String(ex.test || '').matchAll(/\S+\.(?:test|spec)\.\w+|\S*test_[\w-]+\.py/g)].map((m) => m[0]);
    // A package marker as a test argument collects nothing (pytest exit 5).
    if (/(?:^|[\s/])__init__\.py(?=$|[\s"':])/.test(String(ex.test || ''))) {
        return { reason: 'the earlier brief test command selects no test file; write this brief by hand' };
    }
    let tests = files.filter((p) => TEST_FILE.test(p));
    const stem = (f) => f.split('/').pop().replace(/\.\w+$/, '');
    for (const s of src) {
        if (stem(s) === '__init__') continue;
        tests.push(...tree.filter((p) => TEST_FILE.test(p) && new RegExp(`(?:^|/)(?:test_)?${stem(s).replace(/[^\w-]/g, '')}(?:[._-](?:test|spec))?\\.\\w+$`, 'i').test(p)));
    }
    tests = tests.filter((p) => !/\/(?:__init__|conftest)\.py$/.test(p));
    tests = [...new Set(tests)];
    // A test issue for code with no test file yet: a new file beside the repo's last tested file, same naming.
    const exT = exTests[0] || '', suffix = exT.match(/\.(?:test|spec)\.\w+$/)?.[0];
    const newTest = isTest && !tests.length && src.length && suffix ? `${exT.slice(0, exT.lastIndexOf('/') + 1)}${stem(src[0])}${suffix}` : '';
    if (newTest) tests = [newTest];
    if (isTest && !tests.length) return { reason: 'test issue, but no test file for the named code was found' };
    let test = String(ex.test || '');
    if (exTests.length) {
        const suite = target && !tests.length ? wholeSuite(test, exTests) : null; // a verbatim move changes nothing, so the whole suite can judge it
        if (!tests.length && !suite) return { reason: `the repo's test command targets ${exTests[0]}; name the test file for this change` };
        test = suite || exTests.slice(1).reduce((c, t) => c.replace(` ${t}`, ''), test.replace(exTests[0], tests[0]));
    }
    const allow = isTest ? tests : [...src, ...(target?.includes('/') ? [target.slice(0, target.lastIndexOf('/') + 1)] : []), ...tests];
    // The example's lint is copied only if every source file it names is one of this issue's files or tests, in the tree or not.
    // Tools (node_modules/.bin/eslint) are not targets.
    const lintFiles = (String(ex.lint || '').match(/[\w@./-]+\.(?:[cm]?[jt]sx?|py|go|rs|vue|svelte)\b/g) || []).filter((f) => !f.includes('node_modules/'));
    const lintLine = ex.lint && lintFiles.every((f) => files.includes(f) || tests.includes(f)) ? `lint: ${ex.lint}` : '';
    const bodyText = String(body).replace(/^\s*(?:~~~|\x60{3})?\s*markdown\s*\n/i, '').replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
    const clip = bodyText.replace(/```/g, '~~~').split('\n').filter((l) => !l.trim().startsWith('<!--') && !/^(?:allow|test|lint|maxLines):/i.test(l.trim())).join('\n').replace(/[<>]/g, '').trim().slice(0, 1200);
    const briefLines = ['---', `repo: ${repo}`, `issue: ${number}`, ...(target || (part && /\b(?:extract|move)\b/i.test(part)) ? ['move: true', 'maxMovedLines: 800'] : []), `maxLines: ${isTest || target || part ? 120 : 80}`, `allow: ${allow.join(',')}`, `test: ${fitCommand(test, tree)}`];
    if (lintLine) briefLines.push(fitCommand(lintLine, tree));
    briefLines.push('---', '## Goal', String(title).trim(), '', ...(target ? splitSteps(target, tests) : []), ...(part ? ['## Do this part only', part, ''] : []), '## From the issue', clip || '(no body)', '', '## Likely files',
        ...files.map((f) => `- \`${f}\`${created.includes(f) ? ' (new file)' : ''}`), ...(newTest ? [`- \`${newTest}\` (new file)`] : []), '', '## Acceptance',
        `- The test command passes${isTest ? ' with the new test(s) added' : ''}.`, '- Changes stay inside `allow:`; no unrelated refactors.',
        ...(isTest ? ['- Test-only: no runtime behaviour changes.'] : []));
    const brief = briefLines.join('\n');
    return { brief, created };
}

/** The grooming decision for one issue. comments = [{ author: { login }, body }]. */
export function decide({ issue, comments = [], briefAuthors = ['nitsuah'], owner = DEFAULTS.owner, tree = null, example = null, poster = owner }) {
    const skip = skipReason(issue);
    if (skip) return { action: 'skip', reason: skip };
    const brief = briefFromComments(comments, { allowedAuthors: briefAuthors });
    if (brief) {
        if (isEpic(issue) || PARENT.test(`${issue.body || ''}\n${comments.slice(-3).map((c) => c.body).join('\n')}`)) return { action: 'skip', reason: 'parent or tracker issue (its children carry the briefs)' };
        // Only re-enter work the kit dropped (commit recovery failed, felguard split); later discussion means a person decides.
        const last = String(comments.at(-1)?.body || '');
        if (!FELL_OUT.test(last) && !last.trimStart().startsWith(BRIEF_MARK)) return { action: 'skip', reason: 'has a brief, but discussion after it; not re-queued automatically' };
        const hash = briefHash(brief), lint = lintBrief(brief);
        if (marks(comments).some((m) => m.hash === hash)) return { action: 'hold', hash, reasons: ['fell out of the queue again after a groom requeue on this same brief; it needs a sharper brief or a split'] };
        return lint.problems.length ? { action: 'hold', hash, reasons: lint.problems.map((p) => `brieflint: ${p}`) } : { action: 'requeue', hash };
    }
    // Reuse a body brief only when the issue author is a brief author, the same trust check used for comment briefs.
    const bodyBrief = briefFromBody(issue.body);
    const bodyAuthorOk = briefAuthors.map((a) => String(a).toLowerCase()).includes(String(issue.author || '').toLowerCase());
    // Same eligibility the templating path applies: needs-human, parent, epic and similar issues stay out.
    const bodyElig = groomEligible({ ...issue, labels: names(issue.labels).filter((l) => l !== 'imp') }, { owner, trustedAuthors: briefAuthors });
    if (bodyBrief && bodyAuthorOk && bodyElig.ok) {
        let meta;
        try {
            ({ meta } = parseBrief(bodyBrief));
        } catch {
            meta = null;
        }
        if (meta) {
            const briefRepo = briefRepoName(meta.repo, owner);
            if (briefRepo === issue.repo && String(meta.issue) === String(issue.number)) {
                const cleaned = stripChangelogFromAllow(bodyBrief);
                const lint = lintBrief(cleaned);
                if (lint.problems.length) {
                    return { action: 'hold', hash: briefHash(cleaned), reasons: lint.problems.map((p) => `brieflint: ${p}`) };
                }
                // The same promotion checks a templated brief gets (unsafe format:/lint:, poster trust, depends, ...).
                const v = promotionVerdict({ issue: { ...issue, labels: names(issue.labels) }, briefText: cleaned, owner, trustedAuthors: briefAuthors, briefAuthors, poster, exists: tree ? treeExists(tree) : undefined });
                return v.promote ? { action: 'promote', brief: cleaned, hash: briefHash(cleaned) } : { action: 'hold', reasons: v.reasons, hash: briefHash(cleaned) };
            }
        }
    }
    const elig = groomEligible({ ...issue, labels: names(issue.labels).filter((l) => l !== 'imp') }, { owner, trustedAuthors: briefAuthors });
    if (!elig.ok) return { action: 'skip', reason: elig.reason };
    // A missing tree or example is usually a failed lookup (search rate limit), not a fact about the issue: retry next cycle.
    if (!tree || !example) return { action: 'skip', reason: !tree ? 'repo tree unavailable' : 'no earlier brief found in this repo to copy commands from' };
    const t = templateBrief({ ...issue, tree, example });
    if (t.reason) return { action: 'hold', reasons: [t.reason], plan: t.plan };
    const v = promotionVerdict({ issue: { ...issue, labels: names(issue.labels) }, briefText: t.brief, owner, trustedAuthors: briefAuthors, briefAuthors, poster, exists: (p) => treeExists(tree)(p) || t.created.includes(p) }); // a new file in a folder the repo has is not a guessed path
    return v.promote ? { action: 'promote', brief: t.brief, hash: briefHash(t.brief) } : { action: 'hold', reasons: v.reasons, hash: briefHash(t.brief) };
}

export const groomCap = (value, fallback) => { if (value == null || String(value).trim() === '') return fallback; const n = Number(value); return Number.isFinite(n) && n >= 0 ? n : fallback; };

/** `run` (gh runner returning { code, out }) with repo-list and example-brief lookups served from the shared 10 minute cache in `dir`. */
export const cachedGh = (run, dir) => withCacheSync(run, { cache: ghCache({ dir }) });

/** Issues this groomer held for want of a brief: templates improve, so they are tried again each cycle. Anything a person or a failed run held stays held. */
const HELD = 'imp:needs-brief';
const onlyHeld = (labels) => labels.includes(HELD) && labels.every((l) => l === HELD || !l.startsWith('imp:'));
const templateHold = (comments, briefAuthors) => marks(comments).at(-1)?.action === 'hold' && !marks(comments).at(-1).hash && !briefFromComments(comments, { allowedAuthors: briefAuthors });

/** One grooming pass. gh(args) -> { code, out }. Returns { promoted, requeued, held, skipped, rows }. */
export function runGroomDet({ gh, config = {}, briefAuthors = ['nitsuah'], max = 3, holdMax = 5, dry = false, log = () => {}, wsjf = wsjfOn(), check = null }) {
    const parse = (s, d) => { try { return JSON.parse(s || ''); } catch { return d; } }, text = (args) => { const r = gh(args); if (r.code) throw new Error(r.out); return r.out; };
    const excluded = new Set((config.excludeRepos || []).map((x) => String(x).toLowerCase()));
    const sum = { promoted: 0, requeued: 0, held: 0, skipped: 0, errors: 0, rows: [] };
    // A failed lookup is not "no issues": report it, or a broken groomer looks idle (it did for two weeks).
    const list = (args) => {
        const r = gh(args), rows = r.code === 0 ? parse(r.out, null) : null;
        if (Array.isArray(rows)) return rows;
        sum.errors++;
        log({ event: 'groom-lookup-error', call: args.slice(0, 2).join(' '), error: String(r.out ?? 'no output').slice(-200) });
        return [];
    };
    const poster = String(gh(['api', 'user', '--jq', '.login']).out || '').trim() || briefAuthors[0];
    // Every owner's issues are ranked together: the caps below are shared, so a Tier 3 issue under one owner must not take a slot
    // before a higher-scored one under another. IMPS_WSJF=0 keeps each owner's own order (oldest first).
    const entries = resolveQueueOwners(config, null, DEFAULTS.owner).flatMap((owner) => {
        const repos = new Set(list(['repo', 'list', owner, '--source', '--no-archived', '--limit', '200', '--json', 'name']).map((r) => r.name)); // --source: no forks
        const open = list(['search', 'issues', '--owner', owner, '--state', 'open', '--limit', '200', '--json', 'repository,number,title,labels,author,body'])
            .filter((h) => repos.has(h.repository.name) && !excluded.has(`${owner}/${h.repository.name}`.toLowerCase()))
            .sort((a, b) => a.number - b.number);
        return open.map((h) => ({ owner, h }));
    });
    const ranked = wsjf ? rankByWsjf(entries, ({ owner, h }) => ({ repo: owner + '/' + h.repository.name, title: h.title, labels: h.labels })) : entries;
    const ctx = new Map();
    for (const { owner, h } of ranked) {
        if (sum.promoted + sum.requeued >= max && sum.held >= holdMax) break;
        const held = onlyHeld(names(h.labels)), labels = held ? h.labels.filter((l) => (l.name ?? l) !== HELD) : h.labels;
        const issue = { repo: h.repository.name, number: h.number, title: h.title, body: h.body, labels, author: h.author?.login };
        if (skipReason(issue)) { sum.skipped++; continue; }
        const slug = repoSlug(issue.repo, owner);
        const view = gh(['issue', 'view', String(h.number), '-R', slug, '--json', 'comments']);
        const comments = view.code ? null : parse(view.out, null)?.comments;
        if (!comments) { // unread is not "no brief": a templated one would replace the brief that is there
            sum.errors++;
            log({ event: 'groom-lookup-error', call: 'issue view', error: String(view.out ?? 'no output').slice(-200) });
            continue;
        }
        if (held && !templateHold(comments, briefAuthors)) { sum.skipped++; continue; }
        const ck = owner + '/' + issue.repo;
        if (!ctx.has(ck)) ctx.set(ck, { tree: fetchRepoTree(text, owner, issue.repo), example: recentBrief((a) => parse(text(a), null), owner, issue.repo, { exclude: h.number }) });
        let d = decide({ issue, comments, briefAuthors, owner, poster, ...ctx.get(ck) });
        if (d.action === 'skip') { sum.skipped++; continue; }
        let ready = d.action !== 'hold'; const plan = !ready && Boolean(d.plan); // no file named: the feeder explores the repo and plans a slice
        if (held && !ready && !plan) { sum.skipped++; continue; } // still held, already said so
        if (ready ? sum.promoted + sum.requeued >= max : sum.held >= holdMax) continue;
        const broken = d.action === 'promote' && !dry && check?.(d.brief); // the test is tried once on the base (groom-base.mjs)
        if (broken) { d = { action: 'hold', hash: d.hash, reasons: [broken] }; ready = false; }
        const mark = `${GROOM_MARK} ${JSON.stringify({ action: d.action, hash: d.hash || null })} -->`;
        const note = d.action === 'promote' ? `${BRIEF_MARK}\n\`\`\`markdown\n${d.brief.trim()}\n\`\`\`\n${mark}\nDeterministic groom: templated from the issue; passed brieflint and the groomer's safety checks. Remove \`imp:ready\` to stop it.`
            : d.action === 'requeue' ? `${mark}\n**Groom:** this issue had a passing brief but no \`imp:*\` label, so nothing would run it. Back on \`imp:ready\`.`
                : `${mark}\n**Groom:** not queued for an imp yet:\n${d.reasons.map((r) => `- ${r}`).join('\n')}\n\n${plan ? 'Labelled \`imp:split\`: the feeder reads the repo and files the first slice with real file names.' : 'Fix the brief or the issue text; the groomer re-checks it each cycle.'}`;
        if (!dry) {
            const add = ready ? ['imp', 'imp:ready'] : [plan ? 'imp:split' : HELD];
            if (!ready) gh(['label', 'create', add[0], '-R', slug, '-c', 'fbca04', '--force']);
            if (gh(['issue', 'comment', String(h.number), '-R', slug, '--body', note]).code) continue;
            gh(['issue', 'edit', String(h.number), '-R', slug, ...add.flatMap((l) => ['--add-label', l]), ...(held ? ['--remove-label', HELD] : [])]);
        }
        sum[{ promote: 'promoted', requeue: 'requeued', hold: 'held' }[d.action]]++;
        sum.rows.push({ event: 'groom', ref: `${slug}#${h.number}`, action: d.action, ...(d.reasons ? { reasons: d.reasons } : {}), dry });
        log(sum.rows.at(-1));
    }
    return sum;
}

// Exported so the root shim `imps/groom-det.mjs` can run it: the argv[1] guard below sees the shim, not this file.
export async function main() {
    const { values: o } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, max: { type: 'string' } } });
    const { HOME, sh } = await import('../runner.mjs');
    const baseConfig = (() => { try { return JSON.parse(readFileSync(join(HOME, 'config.json'), 'utf8')); } catch { return {}; } })();
    if (process.env.IMPS_GROOM === '0' || baseConfig.groom === false || !roleGate('warlocks', { name: 'groom-det', config: baseConfig }) || !stopGate('groom-det')) process.exit(0);
    const baseGh = (args) => { const r = sh('gh', args); return { code: r.code, out: r.out }; };
    const gh = process.env.IMPS_GH_CACHE === '0' ? baseGh : cachedGh(baseGh, join(HOME, 'gh-cache'));
    const config = withLeases(baseConfig, baseGh, { owners: resolveQueueOwners(baseConfig, null, DEFAULTS.owner) }); // leased repos join excludeRepos
    const gate = process.env.IMPS_RATE_GATE === '0' ? { skip: false } : rateGate(gh, { min: Number(config.minCoreRemaining) || undefined });
    if (gate.skip) { console.log(`groom: skipped, ${gate.why}`); process.exit(0); }
    const check = await runnerBaseCheck(config);
    const r = runGroomDet({ gh, config, check, briefAuthors: parseBriefAuthors(process.env.IMPS_BRIEF_AUTHORS), dry: Boolean(o['dry-run']) || process.env.IMPS_GROOM_DRY === '1',
        max: groomCap(o.max ?? process.env.IMPS_GROOM_MAX ?? config.groomMax, 3), holdMax: groomCap(process.env.IMPS_GROOM_HOLD_MAX, 5), log: (row) => console.log(JSON.stringify(row)) });
    console.log(`groom: promoted ${r.promoted}, requeued ${r.requeued}, held ${r.held}, skipped ${r.skipped}${r.errors ? `, lookup errors ${r.errors}` : ''}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
