#!/usr/bin/env node
// Follow-up for PRs that merged with open findings (.github#872): one gated bugbot auto-fix on the branch
// bugbot/followup-<pr>, then one draft PR. Never merges. bugbot.mjs runs it at the end of a sweep.
//   node imps/followup.mjs [owner/repo] [--dry-run]
// Off: IMPS_FOLLOWUP=0, IMPS_BUGBOT=0 or bugbot.followup=false. Config (bugbot.*): followupPerDay, followupDays, followupEveryHours.
import { pathToFileURL } from 'node:url';
import { scanMerged, trustedLogins } from './followup-scan.mjs';
import { actionableFindings, canAutoFix, isLockfileOnly } from './bugbot-lib.mjs';
import { fetchPrPaths } from './checks.mjs';
import { applyAutoFix } from './bugbot-fixrun.mjs';
import { o, positionals, C, sweepOwners, log as ledger, events, gh as ghCli } from './bugbot-ctx.mjs';
import { roleGate } from './roles.mjs';
import { maxOnlyRefusal } from './job-model.mjs';
import { stopGate } from './fleet-stop.mjs';

export const PREFIX = 'bugbot/followup-';
const LABEL = 'bugbot:followup';
const DEFAULTS = { followup: true, followupPerDay: 3, followupDays: 3, followupEveryHours: 6 };
const RETRY_HOURS = 6; // a model or router failure earns one more try after this long; a failed fix is final

/** Are the lines the finding was left on (the end of its diff hunk) still together in the file? Pure. */
export function stillApplies(diffHunk = '', text = '') {
    const hunk = String(diffHunk).split('\n').filter((l) => !l.startsWith('@@'));
    if (!hunk.length || hunk.at(-1).startsWith('-')) return false; // left on a removed line: nothing to compare
    const anchor = hunk.filter((l) => !l.startsWith('-') && !l.startsWith('\\')).map((l) => l.slice(1).trimEnd()).slice(-3);
    return together(anchor, text);
}

/** Are these lines next to each other, in order, somewhere in the file? Braces and blanks alone match anywhere. Pure. */
function together(anchor, text) {
    if (!anchor.some((l) => l.trim().length > 3)) return false;
    const have = String(text).split('\n').map((l) => l.trimEnd());
    return have.some((_, i) => anchor.every((l, j) => have[i + j] === l));
}

const read = (run, args) => { const r = run(args); if (r.code) throw new Error(`gh ${args.slice(0, 3).join(' ')}: ${String(r.err).slice(0, 150)}`); return r.out; };

/** The blocker and major findings of a merged PR that still apply to the default branch, and where to fix them. */
function openFindings(slug, pr, { gh }) {
    const info = JSON.parse(read(gh, ['api', `repos/${slug}`]));
    if (info.archived) return { reason: 'archived repo' };
    const base = info.default_branch;
    const sha = read(gh, ['api', `repos/${slug}/commits/${encodeURIComponent(base)}`, '--jq', '.sha']).trim();
    const paths = fetchPrPaths(slug, pr.number, { run: gh });
    if (paths.error) throw new Error(paths.error);
    // Workflows run on a pushed branch, and a lockfile is not hand-edited.
    const prPaths = paths.currentPaths.filter((p) => !p.startsWith('.github/') && !isLockfileOnly([p]));
    const files = new Map();
    const fileAt = (path, ref = sha) => {
        const key = `${ref}:${path}`;
        if (!files.has(key)) {
            const r = gh(['api', `repos/${slug}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`, '-H', 'Accept: application/vnd.github.raw']);
            files.set(key, r.code ? '' : r.out); // gone from the default branch: the finding no longer applies
        }
        return files.get(key);
    };
    const open = pr.threads.filter((t) => prPaths.includes(t.path) && stillApplies(t.comments.nodes[0].diffHunk, fileAt(t.path)));
    const findings = actionableFindings(open.map((t) => ({ path: t.path, line: t.line, comments: t.comments.nodes })))
        .filter((f) => f.severity === 'blocker' || f.severity === 'major'); // threads: minors never drive a follow-up
    // A body finding names lines only, so compare the file at the reviewed commit with the default branch.
    for (const f of pr.body || []) {
        if (!f.commit || !prPaths.includes(f.file)) continue;
        const then = fileAt(f.file, f.commit).split('\n').map((l) => l.trimEnd());
        const anchor = then.slice(Math.max(0, f.start - 2), f.line);
        if (f.line > then.length || !together(anchor, fileAt(f.file))) continue;
        // The code goes first: it may be outside the PR's diff, and the prompt cuts a long detail.
        findings.push({ severity: f.severity, title: f.title, file: f.file, line: f.line, quote: '', detail: `Code at the cited lines:\n${anchor.join('\n').slice(-400)}\n\n${f.detail}` });
    }
    return findings.length ? { base, sha, prPaths, findings } : { reason: 'no blocker or major finding still applies' };
}

/** Why this PR is not looked at, from what is already known. */
function skipReason(slug, pr, ctx) {
    if (String(pr.headRefName).startsWith(PREFIX)) return 'is itself a follow-up';
    if (pr.isCrossRepository) return 'fork';
    if (String(pr.headRefName).startsWith('dependabot/')) return 'dependency bump'; // a fix would undo the upgrade
    if ((pr.labels || []).some((l) => l.name === ctx.cfg.skipLabel)) return ctx.cfg.skipLabel;
    const mine = ctx.rows.filter((e) => e.event === 'bugbot-followup' && !e.dryRun && e.pr === pr.url);
    if (mine.length) {
        const tries = mine.filter((e) => e.stage === 'attempt').length;
        const last = mine.at(-1);
        if (tries !== 1 || last.stage !== 'failed' || !last.outage || ctx.now - Date.parse(last.at) < RETRY_HOURS * 3600_000) return 'already in the ledger';
    }
    const existing = JSON.parse(read(ctx.gh, ['pr', 'list', '-R', slug, '--head', `${PREFIX}${pr.number}`, '--state', 'all', '--json', 'url']));
    return existing.length ? `follow-up exists: ${existing[0].url}` : null;
}

async function followUp(slug, pr, ctx) {
    const { gh, log, dryRun } = ctx;
    const done = (action, reason) => ({ pr: pr.url, action, reason });
    const skipped = skipReason(slug, pr, ctx);
    if (skipped) return done('skip', skipped);
    const got = openFindings(slug, pr, ctx);
    if (got.reason) return done('skip', got.reason);
    const { base, sha, prPaths, findings } = got;
    const gate = canAutoFix({ findings, prPaths });
    if (!gate.ok) return done('skip', gate.reason);
    if (ctx.used >= ctx.cfg.followupPerDay) return done('deferred', `daily cap (${ctx.cfg.followupPerDay})`);
    ctx.used++;
    const branch = `${PREFIX}${pr.number}`;
    const where = [...new Set(findings.map((f) => `\`${f.file}:${f.line || '?'}\``))];
    if (dryRun) return done('would-open', `${findings.length} finding(s) at ${where.join(', ')}`);
    const note = (stage, extra = {}) => log({ event: 'bugbot-followup', stage, pr: pr.url, branch, ...extra });
    const fail = (reason, outage) => { note('failed', { reason, outage }); return done('failed', reason); };
    note('attempt'); // the row goes first: a crash after this is never retried
    // Creating the ref is also the claim between machines: it fails when the branch is already there.
    const ref = gh(['api', `repos/${slug}/git/refs`, '-f', `ref=refs/heads/${branch}`, '-f', `sha=${sha}`]);
    if (ref.code) return fail(`branch not created: ${ref.err.slice(0, 150)}`);
    let fix;
    try {
        fix = await ctx.fix({ url: pr.url, slug, number: pr.number, headSha: sha, headRef: branch }, findings, prPaths, base);
    } catch (e) { fix = { ok: false, reason: String(e.message).slice(0, 150) }; }
    if (!fix.ok) {
        gh(['api', '-X', 'DELETE', `repos/${slug}/git/refs/heads/${branch}`]); // nothing was pushed to it
        return fail(fix.reason, fix.outage);
    }
    const made = gh(['pr', 'create', '-R', slug, '--draft', '--head', branch, '--base', base,
        '--title', `fix: follow up on open review findings from #${pr.number}`,
        '--body', `#${pr.number} merged with ${findings.length} review finding(s) still open, at ${where.join(', ')}. This is bugbot's auto-fix for them against \`${base}\`. Check it against the reviews on #${pr.number} before marking it ready.`]);
    if (made.code) return fail(`draft PR not opened (fix is on ${branch}): ${made.err.slice(0, 150)}`);
    const url = made.out.trim().split('\n').at(-1);
    gh(['label', 'create', LABEL, '-R', slug, '-c', 'c5def5', '-d', 'bugbot follow-up to a merged PR', '--force']);
    gh(['pr', 'edit', url, '--add-label', LABEL]);
    const check = gh(['pr', 'view', url, '--json', 'labels', '--jq', '.labels[].name']);
    const labelled = !check.code && check.out.split('\n').map((l) => l.trim()).includes(LABEL);
    note(labelled ? 'opened' : 'label-failed', { followup: url });
    return done(labelled ? 'opened' : 'opened-unlabelled', url);
}

export async function followupSweep({ repo = null, dryRun = false, force = false, gh = ghCli, log = ledger, rows = events(), fix = applyAutoFix,
    config = C, owners = sweepOwners, env = process.env, print = console.log, now = Date.now() } = {}) {
    const cfg = { ...DEFAULTS, ...config };
    if (env.IMPS_FOLLOWUP === '0' || env.IMPS_BUGBOT === '0' || cfg.followup === false) return { off: true, results: [] };
    const recent = (e, hours) => now - Date.parse(e.at) < hours * 3600_000;
    if (!dryRun && !force && !repo && rows.some((e) => e.event === 'bugbot-followup-sweep' && recent(e, cfg.followupEveryHours))) return { results: [] };
    // A dry run writes nothing, the ledger included.
    const say = dryRun ? (e) => print(JSON.stringify({ ...e, dryRun: true })) : log;
    const ctx = { gh, log: say, dryRun, fix, cfg, rows, now, used: rows.filter((e) => e.event === 'bugbot-followup' && e.stage === 'attempt' && recent(e, 24)).length };
    const results = [];
    const error = (where, e) => say({ event: 'bugbot-followup-error', where, error: String(e.message).slice(0, 200) });
    const since = now - cfg.followupDays * 86400_000;
    let repos = repo ? [repo] : [];
    for (const owner of repo ? [] : owners) {
        try {
            const list = JSON.parse(read(gh, ['repo', 'list', owner, '--no-archived', '--source', '--limit', '200', '--json', 'nameWithOwner,pushedAt']));
            repos.push(...list.filter((r) => Date.parse(r.pushedAt) >= since).map((r) => r.nameWithOwner));
        } catch (e) { error(owner, e); }
    }
    repos = repos.filter((r) => !cfg.skipRepos.includes(r.split('/')[1]));
    for (const r of repos.filter((x) => maxOnlyRefusal(x))) say({ event: 'bugbot-followup-max-only-refused', where: r, reason: maxOnlyRefusal(r) });
    repos = repos.filter((r) => !maxOnlyRefusal(r));
    const trusted = trustedLogins(gh, cfg.trustedAuthors || []);
    for (const slug of repos) {
        try {
            const { found, unread } = scanMerged({ repo: slug, since, run: gh, trusted });
            if (unread.length) error(slug, new Error(`could not read all threads of ${unread.join(', ')}`));
            for (const pr of found) {
                try { results.push(await followUp(slug, pr, ctx)); } catch (e) { error(pr.url, e); }
            }
        } catch (e) { error(slug, e); }
    }
    for (const r of results) print(`${r.action} ${r.pr}: ${r.reason}`);
    say({ event: 'bugbot-followup-sweep', repos: repos.length, candidates: results.length, opened: results.filter((r) => r.action.startsWith('opened')).length });
    return { results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && roleGate('bugbot', { name: 'bugbot followup' }) && stopGate('followup'))
    await followupSweep({ repo: positionals[0] || null, dryRun: o['dry-run'], force: true });
