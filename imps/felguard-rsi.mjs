// felguard RSI: when a failure class keeps recurring (or its remedies keep losing), propose a kit improvement as an
// imp:ready issue in the kit repo. The imps then open the PR, gated by the kit tests, bugbot and CodeRabbit like any
// other change, so felguard never edits the kit directly. Capped per day; one open proposal per class.
import { KIT_TEST } from './rsi/rsi-lib.mjs';
import { recurring, remedyStats, LADDERS } from './felguard-lib.mjs';

export const PROPOSAL_MARK = (cls) => `<!-- felguard-proposal cls=${cls} -->`;
export const proposalTitle = (cls) => `imps felguard: recurring "${cls}" failures`;

// Where each class is fixed in the kit, and what kind of change to try first.
const TARGETS = {
    infra: ['imps/stall.mjs, imps/circuit.mjs, imps/lib.mjs', 'a scaffolding fix: detect or ride out this router failure (watchdog, probe, backoff) so it stops costing runs'],
    'gate-artifact': ['imps/imp.mjs, imps/imp-gate.mjs, imps/imp-worktree.mjs, imps/lib.mjs', 'a gate fix: the work was committed and green, so make the gate stop failing it'],
    'slow-explore': ['imps/PREAMBLE.md', 'a prompt tweak: one PREAMBLE rule that gets the imp to its first edit sooner'],
    'missing-path': ['imps/brieflint.mjs, imps/PREAMBLE.md', 'a brieflint check (or PREAMBLE rule) that catches briefs naming paths that do not exist'],
    'brief-invalid': ['imps/brieflint.mjs, imps/brief.mjs', 'a brieflint/dispatcher agreement fix so a brief that lints clean is not rejected as invalid'],
    'brief-broken': ['imps/brieflint.mjs', 'a brieflint check that catches this broken test command before a brief is posted'],
    'test-fail': ['imps/PREAMBLE.md, imps/FIX.md', 'a prompt tweak: one lesson from the failing tests'],
    'too-big': ['imps/PREAMBLE.md, imps/STANDARD.md', 'a brief-sizing rule so work is split before it is briefed'],
    lockfile: ['imps/lockfile-lane.mjs', 'a deterministic lane case for this dependency fix (no model)'],
    'pr-ci': ['imps/fix.mjs, imps/FIX.md', 'a fix-sweep improvement for this CI failure'],
    'pr-review': ['imps/fix.mjs, imps/FIX.md', 'a fix-sweep improvement for this review pattern'],
    'pr-conflict': ['imps/fix.mjs', 'rebase or update-branch handling in the fix sweep'],
    unknown: ['imps/felguard-lib.mjs', 'a new felguard class (classifier rule + ladder) for these items'],
};

/** What felguard saw on each sample, inlined: the imp has no GitHub access, so it can't open them. */
export function evidenceLines(log = [], refs = []) {
    const lines = ['Evidence (from felguard\'s triage log; you cannot open these issues, so this is all there is):'];
    for (const ref of refs) {
        const t = [...log].reverse().find((e) => e.event === 'triage' && e.ref === ref);
        const clip = (x, n) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, n);
        lines.push(t ? `- ${ref}${t.title ? ` "${clip(t.title, 80)}"` : ''}: ${clip(t.why, 240) || 'no reason recorded'}${t.exact ? ` (exact: ${clip(t.exact, 120)})` : ''}` : `- ${ref}: no triage record`);
    }
    return lines;
}

/** The kit's own reports ("imps felguard: …", "imps RSI: …"). Counting them as blocked work made each report grounds for the next one. */
export const isSelfReport = (title = '') => /^\s*imps (?:felguard|RSI)\b/i.test(title);

export function remediesWork(stats = {}, cls, { minTries = 10, minRate = 0.8 } = {}) {
    let tries = 0, wins = 0;
    for (const [k, v] of Object.entries(stats)) {
        if (!k.startsWith(`${cls}:`) || k === `${cls}:kit-proposal`) continue;
        tries += v.tries; wins += v.wins;
    }
    return tries >= minTries && wins / tries >= minRate;
}

/**
 * Proposals due this cycle. log: felguard.jsonl rows; openTitles: open kit issue titles; filedToday: proposals already
 * filed in the last 24 h. A class qualifies when it recurs (>= 3 items in 3 days) or its ladder is exhausted (a 'proposal-due'
 * triage) on at least `minItems` different items: one stuck item says something about that item, not about the kit.
 * Entries older than `dueDays` are ignored, or a closed report would be filed again from the same old evidence. Returns [{ cls, title, body, brief }].
 */
export function dueProposals({ log = [], openTitles = [], filedToday = 0, cap = 1, now = Date.now(), kitName = '.github', minItems = 2, dueDays = 7 } = {}) {
    const stats = remedyStats(log);
    const own = new Set(log.filter((e) => e.event === 'triage' && isSelfReport(e.title)).map((e) => e.ref));
    const expired = (e) => e.status === 'proposal-due' && now - Date.parse(e.at) > dueDays * 86400_000;
    log = log.filter((e) => !own.has(e.ref) && !expired(e));
    const counts = new Map(recurring(log, now).map((r) => [r.cls, r]));
    for (const e of log) {
        if (e.event !== 'triage' || e.status !== 'proposal-due' || e.cls === 'human') continue;
        const r = counts.get(e.cls) || { cls: e.cls, count: 0, samples: [] };
        if (!r.samples.includes(e.ref)) r.samples.push(e.ref);
        r.count = Math.max(r.count, r.samples.length);
        counts.set(e.cls, r);
    }
    const open = new Set(openTitles);
    const out = [];
    for (const r of [...counts.values()].sort((a, b) => b.count - a.count)) {
        if (filedToday + out.length >= cap) break;
        if (r.count < minItems || remediesWork(stats, r.cls)) continue;
        const title = proposalTitle(r.cls);
        if (open.has(title) || !TARGETS[r.cls]) continue;
        const [allow, change] = TARGETS[r.cls];
        const table = (LADDERS[r.cls] || []).map((rem) => { const s = stats[`${r.cls}:${rem}`]; return `| ${rem} | ${s ? `${s.wins}/${s.tries}` : '0/0'} |`; });
        const body = [PROPOSAL_MARK(r.cls), `Felguard saw **${r.count}** item(s) blocked by \`${r.cls}\`: ${r.samples.slice(0, 5).join(', ')}.`, '', '| remedy | wins/tries |', '| --- | --- |', ...table, '', `Proposed: ${change}.`].join('\n');
        const brief = ['---', `repo: ${kitName}`, 'issue: (set after create)', 'maxLines: 120', `allow: ${allow}`, `test: ${KIT_TEST}`, '---',
            `## Recurring felguard class: \`${r.cls}\` (×${r.count})`, '', `Samples: ${r.samples.slice(0, 5).join(', ')}.`, '',
            ...evidenceLines(log, r.samples.slice(0, 5)), '',
            '### The fix', `Make ${change}. Keep it to the files in \`allow:\`, add or extend a test in the matching \`imps/*.test.mjs\`, and don't touch \`.github/workflows/\` or secrets.`, '',
            '### Done when', `- The change lands under \`allow:\` with a test; \`${KIT_TEST}\` passes.`, '- The PR body cites the sample items.'].join('\n');
        out.push({ cls: r.cls, title, body, brief });
    }
    return out;
}
