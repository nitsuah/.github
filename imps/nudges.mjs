#!/usr/bin/env node
// Count the maintenance work a session still does by hand, from the shell calls in local Claude Code transcripts.
// Only category names and daily counts leave this file; commands, paths and text are never stored or printed.
// Usage: node imps/nudges.mjs [--days 7]. State: ~/.imps/nudges.json. Kill switch: IMPS_NUDGES=0. No model, no network.
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const LAND = 'land.mjs owner/repo#n';
/** category -> [what the command looks like, the command that replaces it (null: none yet)] */
export const CATEGORIES = {
    'PR status polling': [/gh pr (view|checks|list)/, 'agenda.mjs'],
    'reading loop logs': [/(dispatch|feed|bugbot|merge-sweep|felguard|runs)\.jsonl/, 'agenda.mjs'],
    'reading CI failure logs': [/--log-failed|gh run view/, null],
    'merging a PR': [/gh pr merge|landr\.sh/, LAND],
    'asking for a review': [/bugbot\.mjs"? (review|merge-check)/, LAND],
    'dismissing a review': [/\/dismissals|dismissPullRequestReview/, LAND],
    'answering review threads': [/resolveReviewThread|addPullRequestReviewThreadReply/, null],
    'editing labels': [/--(add|remove)-label/, 'unstick.mjs (hourly)'],
    'requeueing an issue': [/gh issue reopen|--add-label "?imp:ready/, 'unstick.mjs (hourly)'],
    'writing a brief': [/<!-- imp-brief/, null],
    'updating a PR from main': [/merge origin\/(main|master)/, null],
};
const RUNNER_DIR = /-imps-|-Temp-|-swarm-/i; // agents' own worktrees: their commands are not a person's manual work
export const MIN_WEEK = 60;
const DAY = 86400_000;
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Categories of one transcript line, with its day; null when it holds no shell call of ours. */
export function classify(line) {
    if (!line.includes('"tool_use"')) return null;
    let o;
    try { o = JSON.parse(line); } catch { return null; }
    if (o.type !== 'assistant' || !o.timestamp || !Array.isArray(o.message?.content)) return null;
    const cats = o.message.content.filter((b) => b.type === 'tool_use' && ['Bash', 'PowerShell'].includes(b.name))
        .flatMap((b) => Object.entries(CATEGORIES).filter(([, [re]]) => re.test(String(b.input?.command || ''))).map(([k]) => k));
    return cats.length ? { day: o.timestamp.slice(0, 10), cats } : null;
}

/** Recount the last `days` days from every transcript touched since then. Older days keep their stored counts. */
export async function count({ root = join(homedir(), '.claude', 'projects'), days = 7, now = Date.now(), old = {} } = {}) {
    const from = dayOf(now - days * DAY);
    const out = Object.fromEntries(Object.entries(old).filter(([d]) => d < from));
    for (const dir of existsSync(root) ? readdirSync(root).filter((d) => !RUNNER_DIR.test(d)) : []) {
        let files = [];
        try { files = readdirSync(join(root, dir)).filter((f) => f.endsWith('.jsonl')).map((f) => join(root, dir, f)).filter((f) => dayOf(statSync(f).mtimeMs) >= from); } catch { /* not a folder */ }
        for (const f of files) {
            for await (const line of createInterface({ input: createReadStream(f), crlfDelay: Infinity })) {
                const hit = classify(line);
                if (hit && hit.day >= from) for (const c of hit.cats) (out[hit.day] ||= {})[c] = (out[hit.day][c] || 0) + 1;
            }
        }
    }
    return out;
}

/** Calls per category in the last 7 days and the 7 before, most first. Pure. */
export function weeks(byDay, now = Date.now()) {
    const sum = (c, a, b) => Object.entries(byDay).filter(([d]) => d > dayOf(now - a * DAY) && d <= dayOf(now - b * DAY)).reduce((n, [, v]) => n + (v[c] || 0), 0);
    return Object.entries(CATEGORIES).map(([name, [, tool]]) => ({ name, tool, week: sum(name, 7, 0), before: sum(name, 14, 7) })).sort((a, b) => b.week - a.week);
}

/** One RSI proposal a month per category still done by hand this often, unless it already fell by half. Pure. */
export const nudgeProposals = (byDay, now = Date.now()) => weeks(byDay, now).filter((w) => w.week >= MIN_WEEK && w.week > w.before / 2).map((w) => ({
    key: `nudge:${w.name}:${dayOf(now).slice(0, 7)}`, kind: 'nudge', repo: '.github', brief: null,
    title: `imps RSI: ${w.name} is still manual`,
    body: `A session did this by hand **${w.week}** times in the last 7 days (${w.before} in the 7 before).\n\n${w.tool ? `\`${w.tool}\` exists for it. Find which cases it does not cover, or why it was not used, and close that gap in code.` : 'Nothing in the kit does it yet. Brief a deterministic command or an hourly step that does.'}`,
}));

export async function refresh({ home = process.env.IMPS_HOME || join(homedir(), '.imps'), days = 7 } = {}) {
    if (process.env.IMPS_NUDGES === '0') return {};
    const file = join(home, 'nudges.json');
    let old = {};
    try { old = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first run */ }
    const byDay = await count({ days, old });
    mkdirSync(home, { recursive: true });
    writeFileSync(file, JSON.stringify(byDay, null, 1) + '\n');
    return byDay;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { values: o } = parseArgs({ options: { days: { type: 'string', default: '7' } } });
    for (const w of weeks(await refresh({ days: Number(o.days) || 7 }))) console.log(`${String(w.week).padStart(5)} this week ${String(w.before).padStart(5)} before  ${w.name}${w.tool ? `  -> ${w.tool}` : ''}`);
}
