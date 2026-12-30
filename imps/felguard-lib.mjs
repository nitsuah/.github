// felguard: the pure half. Classifies why an imp:failed / imp:needs-human item is stuck and picks a remedy
// from a ladder, learning from past outcomes. Default is to RESOLVE; a human is the last resort, only for a
// missing secret/credential, paid or billing actions, destructive actions, or YOKAI/GHASTLY machine access.
import { REBRIEF_MAX } from './rebrief.mjs';
import { createHash } from 'node:crypto';
import { isDeniedPath } from './lib.mjs';

export const FELGUARD_MARK = '<!-- felguard';
// Remedy ladders: the first rung not already tried on this item (and not proven useless fleet-wide) wins.
export const LADDERS = {
    infra: ['requeue', 'rebrief-focus', 'kit-proposal'],
    'gate-artifact': ['requeue', 'kit-proposal'],
    // rebrief-agent (rebrief.mjs) may run up to REBRIEF_MAX times; a ladder that still has not landed the issue ends with the owner.
    'slow-explore': ['rebrief-focus', 'rebrief-agent', 'split', 'kit-proposal', 'digest'],
    'missing-path': ['rebrief-focus', 'rebrief-agent', 'split', 'kit-proposal', 'digest'],
    // Not rebrief-focus: added prose leaves the base result as it was. The re-brief reads the base output from the issue note.
    'brief-broken': ['rebrief-agent', 'split', 'kit-proposal'],
    // The dispatcher rejected the brief's front matter before any run (imp-invalid-brief note): fix the brief, never split
    // (nitsuah-io#680: a 20-line brief went to imp:split over depends: []).
    'brief-invalid': ['rebrief-focus', 'kit-proposal'],
    // The brief hit the run limit twice (timeouts.mjs): only a different brief may run. No requeue, no rebrief-focus.
    timeout: ['rebrief-agent', 'split', 'digest'],
    'test-fail': ['requeue', 'rebrief-focus', 'rebrief-agent', 'split', 'digest'],
    // The imp edited and stopped without committing: a brief that says to commit early, then a smaller one.
    'no-commit': ['rebrief-focus', 'rebrief-agent', 'split', 'digest'],
    'too-big': ['rebrief-agent', 'split', 'kit-proposal', 'digest'],
    // A gate v2 guard (guards/gate-v2.mjs: deleted logic, baseline edit, second module, unloadable import): re-brief it.
    guard: ['rebrief-agent', 'rebrief-focus', 'split', 'digest'],
    // The imp needed one more file than allow: listed (merman#54: a parser test that had to touch the parser).
    scope: ['widen-allow', 'rebrief-focus', 'rebrief-agent', 'split', 'digest'],
    // Imps have no web access (WebFetch/WebSearch denied): source research only burns runs (kryptos#383/#384: 0 of 12).
    research: ['route-verify'],
    lockfile: ['lockfile-lane', 'kit-proposal'],
    'pr-ci': ['rerun-ci', 'unblock-fix', 'kit-proposal'],
    'pr-conflict': ['update-branch', 'unblock-fix'],
    'pr-review': ['unblock-fix', 'kit-proposal'],
    visual: ['route-visual'],
    verify: ['route-verify'],
    kit: ['kit-link', 'rebrief-focus', 'rebrief-agent', 'kit-proposal'],
    unknown: ['rebrief-focus', 'rebrief-agent', 'split', 'kit-proposal', 'digest'],
    human: ['digest'],
    session: ['route-session'],
    'not-imp': [],
};

// Only these reach Austin. Each has a pattern over the item's text and a one-line ask.
const HUMAN = [
    ['machine', /\b(?:on|from|to)\s+(?:YOKAI|GHASTLY)\b|\b(?:YOKAI|GHASTLY)[- ]side\b|only Austin can do on/i, 'hands on the machine', 'run the steps in the issue on that machine, then close it'],
    ['billing', /\b(?:billing|invoice|paid (?:plan|tier)|upgrade (?:the )?plan|credit card|purchase|subscription)\b/i, 'a paid or billing action', 'make the paid or billing call the issue lists, or say no'],
    ['destructive', /\b(?:cancel|delete|retire|decommission|tear down)\s+(?:the\s+)?(?:\w+\s+)?(?:site|account|repo(?:sitory)?|database|project|domain)\b/i, 'a destructive account action', 'do or confirm the account action yourself'],
    ['credential', /\b(?:set|add|rotate|create|provide|mint|grant)\s+(?:an?\s+|the\s+)?(?:[\w-]+\s+){0,2}(?:secret|token|api[- ]?key|credential|password|workflow scope)\b|\b(?:Cloudflare|Netlify|Vercel|Stripe|eBay|Google|GitHub)\s+dashboard\b|dashboard\s*→|\bsign(?:ed)? in\b/i, 'a credential, account login or workflow-scope token', 'do the login or token step (or grant the scope), then remove imp:needs-human'],
    ['outreach', /\b(?:FOIA|outreach|email (?:to|the)|contact (?:the|a) )/i, 'a message sent in your name', 'send it yourself or say no'],
];

const SESSION_ONLY = /imp gate rejects every diff under `?\.github\/?`?/i;

/** The newest `<!-- imp-run {...} -->` record in a list of comment bodies, or null. */
export function lastImpRun(bodies = []) {
    for (let i = bodies.length - 1; i >= 0; i--) {
        const m = String(bodies[i]).match(/<!-- imp-run (\{.*?\}) -->/);
        if (m) { try { return JSON.parse(m[1]); } catch { /* keep looking */ } }
    }
    return null;
}

/**
 * Classify one stuck item. ev = { kind: 'issue'|'pr', repo, title, body, labels[], comments[] (bodies, oldest first),
 * kitRepo, checks: { failed, pending }, mergeState }. Returns { cls, why, ask? }.
 */
export function classify(ev = {}) {
    const labels = new Set(ev.labels || []);
    const comments = ev.comments || [];
    const recent = comments.slice(-3).join('\n');
    const text = `${ev.title || ''}\n${ev.body || ''}\n${recent}`;
    const isKit = ev.repo === ev.kitRepo && /^imps?\b/i.test(ev.title || '');
    // Kit marks count only when they are newer than the latest run record: an old router-switch park must not
    // explain a later, different failure.
    let lastRun = -1;
    comments.forEach((c, i) => { if (/<!-- imp-run \{/.test(String(c))) lastRun = i; });
    const has = (re) => comments.some((c, i) => i > lastRun && re.test(String(c)));
    const hasAny = (re) => comments.some((c) => re.test(String(c)));
    if (ev.kind === 'pr') {
        if (ev.mergeState === 'DIRTY') return { cls: 'pr-conflict', why: 'merge conflicts' };
        if (ev.checks?.failed) return { cls: 'pr-ci', why: `${ev.checks.failed} failing check(s)` };
        return { cls: 'pr-review', why: 'review or bugbot handoff left open' };
    }
    if (SESSION_ONLY.test(text) && labels.has('imp:needs-human')) {
        return { cls: 'session', why: 'only a change under .github/ remains: the imp gate refuses it, but a session with the workflow-scope token can open the PR' };
    }
    if (labels.has('imp:needs-human') || !labels.has('imp:failed')) {
        for (const [k, re, ask, exact] of HUMAN) if (re.test(text)) return { cls: 'human', why: k, ask, exact };
    }
    if (hasAny(/<!-- imp-visual -->/) || labels.has('ux-review')) return { cls: 'visual', why: 'visual work (screenshots/promo) an agent session with a browser can do' };
    if (/live acceptance|verify (?:it )?live|no repo-side implementation remains/i.test(recent)) return { cls: 'verify', why: 'only live verification remains' };
    if (/^\s*research\b|\bprimary sources?\b/i.test(ev.title || '')) return { cls: 'research', why: 'source research needs web access, which imps do not have' };
    const lastIdx = (re) => comments.reduce((n, c, i) => (re.test(String(c)) ? i : n), -1);
    const outOfTime = lastIdx(/^\s*<!-- imp-timeout-rebrief -->/);
    if (outOfTime >= 0 && outOfTime >= lastRun && outOfTime > lastIdx(/^\s*<!-- imp-brief -->/)) return { cls: 'timeout', why: 'the brief hit the run limit twice' };
    // The runner had no clone of the target repo (imp.mjs 'missing checkout'); the dispatcher clones it now (#826), so requeue.
    // Only when it is the newest failure note: a later run record or brief note supersedes it.
    const missing = lastIdx(/\bmissing checkout\b/i);
    if (missing >= comments.length - 3 && missing > lastIdx(/<!-- imp-(?:run \{|invalid-brief|brief-broken|script-failed|rate-limit)|imp-router-switch/)) {
        return { cls: 'infra', why: 'the target repo was not cloned on the runner' };
    }
    // Judge only what people wrote: the kit's notes say "lockfiles" when they refuse a path, and every pnpm brief runs
    // `--frozen-lockfile`. Both parked feature work here, and the lane's PR then closed motor-pool#403 unfixed (2026-12-26).
    const written = [ev.title, ev.body, ...comments.slice(-3).filter((c) => !/^\s*<!-- (?:imp-|felguard)/.test(String(c)))].join('\n').replace(/--(?:no-)?frozen-lockfile/g, '');
    if (/\block ?file|dependabot|npm audit|maintainer-only|\bbump\b.*\bto\b \d/i.test(written)) return { cls: 'lockfile', why: 'dependency/lockfile change: deterministic lane' };
    if (has(/<!-- imp-invalid-brief -->/)) return { cls: 'brief-invalid', why: "the brief's front matter failed brieflint, so no run started" };
    if (has(/<!-- imp-brief-broken -->|<!-- imp-script-failed -->/)) return { cls: 'brief-broken', why: "the brief's test command fails on the unchanged base" };
    if (has(/<!-- imp-rate-limit -->|imp-router-switch/)) return { cls: 'infra', why: 'router rate limit or model switch' };
    const r = lastImpRun(comments);
    if (!r) {
        if (isKit) return { cls: 'kit', why: 'a kit change' };
        // The dispatcher's own notes say why a run can end with no record.
        if (hasAny(/gate always denies/i)) return { cls: 'session', why: 'the imp gate denies every file the brief allows, so a session has to open the PR' };
        const claim = String(comments.filter((c) => String(c).includes('<!-- imp-claim -->')).at(-1) || '');
        if (/"outcome":"(?:infra-fail|run-error)"/.test(claim) || /ended on a router failure|cut short by the router/.test(recent)) {
            return { cls: 'infra', why: 'the run ended on a runner or router failure before it left a record' };
        }
        const hasImpMarker = comments.some((c) => /<!-- imp-(?:brief|claim|run \{)/.test(String(c)));
        if (!hasImpMarker) return { cls: 'not-imp', why: 'no imp brief, claim or run record: not imp work' };
        return { cls: 'unknown', why: 'no run record' };
    }
    // A mid-run model switch is the router's doing, whatever turn it hit (kryptos#383 was re-briefed for it).
    if (r.phase === 'router') return { cls: 'infra', why: `the router switched models mid-run (${r.end || 'aborted'})` };
    // The failure note that carries the selected run record, not an older failure's.
    const runBody = String(comments[lastRun] || '');
    // diagnostics.mjs files an over-budget diff under 'scope' too; with no path outside allow: it is a size failure.
    if (r.phase === 'scope' && !/outside scope |denied path /.test(runBody) && /\bdiff \d+ lines > \d+/.test(runBody)) return { cls: 'too-big', why: 'diff over maxLines' };
    if (r.phase === 'scope') {
        const paths = (recent.match(/outside scope ([^\n]+)/)?.[1] || '').split(/,\s*/).map((p) => p.trim().replace(/[`.;]+$/, '')).filter(Boolean);
        return { cls: 'scope', why: `edited outside allow: ${paths.join(', ') || '(path not recorded)'}`, paths };
    }
    // A run whose edits code applied (apply-lane.mjs) has no turns: "no edit" rules do not fit it.
    const scripted = r.end === 'script';
    const noEdit = !scripted && r.firstEditTurn == null;
    const killed = ['killed-timeout', 'no-result', 'router-stall'].includes(r.end) || /^exit-/.test(r.end || '');
    if (noEdit && killed && (r.toolTurns ?? 0) <= 1) return { cls: 'infra', why: `${r.end} at turn ${r.toolTurns ?? 0}: the router never answered` };
    if (r.phase === 'commit' && r.testExit === 0 && (r.lintExit === 0 || r.lintExit == null)) return { cls: 'gate-artifact', why: 'committed and green but the tree was dirty (test artifacts, fixed in #504)' };
    if (r.phase === 'guard') return { cls: 'guard', why: `the gate's v2 guard stopped it (${String((recent.match(/guard: ([^\n]+)/) || [])[1] || 'see the run comment').slice(0, 160)}): re-brief to add the change without that` };
    if (r.phase === 'size') {
        // The gate's size ratchet (size-ratchet.mjs): the file itself is too big, so the split is of the file, not the brief.
        // Read the path from the comment that carries the selected run record, not an older failure's.
        const last = (t) => [...String(t).matchAll(/split first: (\S+)/g)].at(-1)?.[1];
        const file = last(runBody) || last(recent);
        return file ? { cls: 'too-big', why: `${file} is over the size limit: split that file by responsibility first (pure moves + re-exports), then re-run this brief`, paths: [file] } : { cls: 'too-big', why: 'diff over maxLines' };
    }
    if (noEdit && r.errorKinds?.['missing-path']) return { cls: 'missing-path', why: 'the brief points at a path that does not exist' };
    if (noEdit) return { cls: 'slow-explore', why: `${r.toolTurns ?? 0} tool turns without an edit (${r.end})` };
    if (r.phase === 'test' || r.phase === 'lint') return { cls: 'test-fail', why: `${r.phase} failed after edits` };
    if (scripted) return { cls: 'gate-artifact', why: "code applied the brief's edits (no model ran) and the gate gave no passing verdict" };
    if (r.phase === 'commit') return { cls: 'no-commit', why: 'edited but never committed' };
    return isKit ? { cls: 'kit', why: 'a kit change' } : { cls: 'unknown', why: `phase ${r.phase || '?'}` };
}

/** Success stats per "cls:remedy" from felguard log rows ({ event: 'outcome', cls, remedy, result: 'win'|'loss' }). */
export function remedyStats(log = []) {
    const s = {};
    for (const e of log) {
        if (e.event !== 'outcome' || !e.cls || !e.remedy) continue;
        const k = `${e.cls}:${e.remedy}`;
        const v = (s[k] ||= { tries: 0, wins: 0, losses: 0, rate: null });
        v.tries++;
        if (e.result === 'win') v.wins++;
        if (e.result === 'loss') v.losses++;
        v.rate = v.wins / v.tries;
    }
    return s;
}

/** A remedy proven useless: >= minTries outcomes and a win rate under minRate. */
export const isPoor = (st, minTries = 5, minRate = 0.2) => Boolean(st && st.tries >= minTries && st.rate < minRate);

/** Pick the next remedy for an item: skip rungs already tried on it and rungs that keep failing (unless it's the last). */
export function chooseRemedy(cls, triedOnItem = [], stats = {}) {
    const ladder = LADDERS[cls] || LADDERS.unknown;
    const open = ladder.filter((r) => (r === 'rebrief-agent' ? triedOnItem.filter((t) => t === r).length < REBRIEF_MAX : !triedOnItem.includes(r)));
    const good = open.filter((r) => !isPoor(stats[`${cls}:${r}`]));
    return good[0] || open.at(-1) || ladder.at(-1);
}

/** Stable signature of an item's current state (felguard's own labels and comments ignored): unchanged → no re-triage. */
export function signature(ev = {}) {
    const last = (ev.comments || []).filter((c) => !String(c).startsWith(FELGUARD_MARK)).slice(-1)[0] || '';
    return createHash('sha1').update([ev.repo, ev.number, [...(ev.labels || [])].filter((l) => !String(l).startsWith('felguard:')).sort().join(','), String(last).slice(0, 2000)].join('\n')).digest('hex').slice(0, 12);
}

/** Classes that recur across distinct items in the window: candidates for a kit improvement (RSI). */
export function recurring(log = [], now = Date.now(), { days = 3, min = 3 } = {}) {
    const since = now - days * 86400_000;
    const by = {};
    for (const e of log) {
        if (e.event !== 'triage' || Date.parse(e.at) < since || e.cls === 'human') continue;
        (by[e.cls] ||= new Set()).add(e.ref);
    }
    return Object.entries(by).filter(([, refs]) => refs.size >= min).map(([cls, refs]) => ({ cls, count: refs.size, samples: [...refs].slice(0, 5) })).sort((a, b) => b.count - a.count);
}

/** Did a remedy work? 'win' (closed, merged, PR opened), 'loss' (failed again since), 'stale' (3 days, no verdict), or null. */
export function judgeOutcome({ at, now = Date.now(), state = 'OPEN', labels = [], failedSince = false } = {}) {
    if (state !== 'OPEN' || labels.includes('imp:pr')) return 'win';
    if (failedSince) return 'loss';
    if (now - Date.parse(at) > 3 * 86400_000) return 'stale';
    return null;
}

/** A sharper brief: same front matter, a "Start here" section first. Deterministic, so it needs no model. */
export function focusBrief(brief = '', { cls, why = '' } = {}) {
    const m = String(brief).match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)([\s\S]*)$/);
    if (!m) return null;
    const allow = (m[1].match(/^allow:\s*(.*)$/m)?.[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const first = allow[0] ? `\`${allow[0]}\`` : 'the file named below';
    const body = m[2].replace(/(^|\n)## Start here \(felguard\)[\s\S]*?(?=\n## |$)/, '');
    const steps = [
        '## Start here (felguard)',
        `Previous attempt: ${why || cls}.`,
        `1. Open ${first} first. Don't search the repo; everything you need is in this brief and the files in \`allow:\`.`,
        '2. Make the edit within your first 3 tool calls, then run the test once and commit.',
        cls === 'missing-path' ? '3. If a path named below doesn\'t exist, use the closest existing file under `allow:` and say so in the commit message.' : '3. Commit as soon as the test passes; a finished, committed change beats a perfect one.',
        '',
    ].join('\n');
    return `${m[1]}${steps}${body.replace(/^\n+/, '\n')}`;
}

/**
 * The brief with `paths` added to `allow:` (scope failures), or null when that is not safe to do blindly: no path,
 * more than two, a gate-denied path (.github/, .env*, lockfiles, ...), or one already allowed.
 */
export function widenAllow(brief = '', paths = []) {
    const m = String(brief).match(/^(---\r?\n[\s\S]*?)^allow:[ \t]*(.*)$([\s\S]*?\r?\n---\r?\n?)([\s\S]*)$/m);
    if (!m || !paths.length || paths.length > 2 || paths.some((p) => isDeniedPath(p) || !/^[\w@.-]+(?:\/[\w@.-]+)*$/.test(p))) return null;
    const allow = m[2].split(',').map((x) => x.trim()).filter(Boolean);
    const add = paths.filter((p) => !allow.some((a) => p === a || (a.endsWith('/') && p.startsWith(a))));
    if (!add.length) return null;
    const note = `## Scope (felguard)\nThe last run needed ${add.map((p) => `\`${p}\``).join(' and ')}, so ${add.length > 1 ? 'they are' : 'it is'} now in \`allow:\`. Keep that change minimal.\n\n`;
    return `${m[1]}allow: ${[...allow, ...add].join(',')}${m[3]}${note}${m[4].replace(/^## Scope \(felguard\)[\s\S]*?(?=\n## |$)\n*/, '')}`;
}

/** The one consolidated "needs Austin" digest: each item with its exact ask. */
export function digestBody(items = [], { at = new Date().toISOString(), resolved = 0, decided = [], paused = [] } = {}) {
    const lines = ['<!-- felguard-digest -->', `_Rebuilt by felguard each cycle (${at}). It resolved ${resolved} item(s) on its own this cycle; only what truly needs you is listed._`, ''];
    if (!items.length) lines.push('Nothing needs you right now.');
    for (const i of items) lines.push(`- [ ] **${i.ref}**: ${i.title ? `${i.title.slice(0, 90)}. ` : ''}Needs ${i.ask}. Ask: ${i.exact || 'do the step, then remove `imp:needs-human`'}.`);
    if (decided.length) {
        const flat = (s) => String(s || '').replace(/\s+/g, ' ').replace(/</g, '&lt;').replace(/>/g, '&gt;').trim();
        lines.push('', '## Decided for you (veto within 7 days)', 'To veto one: comment `veto`, reopen it, or remove its `felguard:decided` or `parked` label.');
        for (const d of decided) lines.push(`- **${d.ref}**: ${d.decision}. ${d.title ? `${flat(d.title).slice(0, 90)}. ` : ''}${d.why ? `Why: ${flat(d.why)}` : ''}`.trim());
    }
    if (paused.length) lines.push('', `Paused (vetoed twice in 14 days, so these go to you instead): ${paused.join(', ')}.`);
    return lines.join('\n');
}
