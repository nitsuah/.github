// felguard `dead-imp-pr` remedy (.github#898): an imp PR whose fix rounds failed holds its repo's one imp slot for hours.
// Deterministic, no model: close it, carry its findings into the issue's brief as "Known pitfalls", and queue the issue
// again. After two re-briefs the issue goes to `imp:needs-human` instead. Kill switch IMPS_DEAD_PR_REBRIEF=0.
import { BRIEF_MARK, briefFromComments } from './lib.mjs';
import { lintBrief } from './brieflint.mjs';

export const DEAD_PR_MAX_REBRIEFS = 2;
export const DEAD_PR_QUIET_MS = 2 * 3600_000;
export const TRIAGE_MARK = '<!-- imp-triage -->';
const REBRIEF_RE = /<!-- dead-pr-rebrief (\{[^}]*\}) -->/g;
const cut = (s, n = 600) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 3)}...` : t; };

export const deadPrEnabled = (env = process.env) => env.IMPS_DEAD_PR_REBRIEF !== '0';

/** A comment a person wrote: not a bot login, no kit marker, not an imp's own report. */
export function isHumanComment(c = {}) {
    const login = String(c.author?.login || '');
    const body = String(c.body || '').trimStart();
    return !/\[bot\]$/i.test(login) && !body.startsWith('<!--') && !/imp (?:reviewer )?through 9router|Addressed by \[Claude Code\]/.test(body);
}
/** A commit a person made: not an imp trailer and not a bot author. */
export const isHumanCommit = (c = {}) => !/9router imp/i.test(`${c.messageBody || ''}`) && !(c.authors || []).some((a) => /\[bot\]$/i.test(a.login || ''));

/** Highest `Fix round N` an imp recorded on the PR (0 when none). */
export function fixRoundsRecorded(comments = []) {
    let n = 0;
    for (const c of comments) if (String(c.body || '').includes('<!-- imp-fix -->')) for (const m of String(c.body).matchAll(/Fix round (\d+)/g)) n = Math.max(n, Number(m[1]));
    return n;
}

/** A first failed round with a second still to come (fix.mjs allows two): the PR is not dead until that one ran or `quietMs` passed. */
const secondRoundDue = (comments = [], recent) => fixRoundsRecorded(comments) === 1
    && comments.some((c) => String(c.body || '').includes('<!-- imp-fix -->') && /Fix round 1\b/.test(c.body) && recent(c.createdAt));

/**
 * Is this PR a dead imp PR? pr = { labels[], headRefName, comments[{author,createdAt,body}], commits[{committedDate,messageBody,authors}] }.
 * Returns { dead, why }. Leased repos are excluded by the caller's scan; `leased` is a second check.
 */
export function deadPrTrigger(pr = {}, { now = Date.now(), leased = false, quietMs = DEAD_PR_QUIET_MS } = {}) {
    const labels = new Set(pr.labels || []);
    if (!labels.has('imp')) return { dead: false, why: 'not an imp PR' };
    if (leased) return { dead: false, why: 'repo is leased' };
    if (/^swarm\//.test(pr.headRefName || '')) return { dead: false, why: 'swarm branch' };
    const rounds = fixRoundsRecorded(pr.comments);
    const failed = labels.has('imp:failed') || (labels.has('imp:needs-human') && rounds >= 2);
    if (!failed) return { dead: false, why: labels.has('imp:needs-human') ? `only ${rounds} fix round(s) recorded` : 'not failed' };
    const recent = (t) => { const ms = Date.parse(t); return !Number.isFinite(ms) || now - ms < quietMs; }; // an unreadable date counts as recent: never close on a guess
    if (labels.has('imp:failed') && secondRoundDue(pr.comments, recent)) return { dead: false, why: 'second fix round still due' };
    if ((pr.comments || []).some((c) => isHumanComment(c) && recent(c.createdAt))) return { dead: false, why: 'recent human comment' };
    if ((pr.commits || []).some((c) => isHumanCommit(c) && recent(c.committedDate))) return { dead: false, why: 'recent human commit' };
    return { dead: true, why: labels.has('imp:failed') ? 'imp:failed' : `imp:needs-human after ${rounds} fix rounds` };
}

/** The PR number an imp PR's body closes (`Fixes #N`), or null. */
export const linkedIssue = (body = '') => Number((String(body).match(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/i) || [])[1]) || null;

/** Findings to carry into the brief: review blockers, open threads, gate-fail reasons, last human comments. Returns { lines[], gateCap }. */
export function collectFindings({ prComments = [], issueComments = [], threads = [] } = {}) {
    const lines = [];
    const review = [...prComments].reverse().find((c) => String(c.body || '').includes('<!-- imp-review -->'));
    for (const m of String(review?.body || '').matchAll(/^\|\s*\*\*(blocker|major)\*\*\s*\|(.*)\|\s*$/gm)) {
        const [title, where] = m[2].split(/(?<!\\)\|/).map((x) => x.trim().replace(/^`|`$/g, ''));
        lines.push(`Review (${m[1]}): ${cut(title, 300)}${where ? ` (${where})` : ''}`);
    }
    for (const t of threads.filter((x) => !x.isResolved).slice(0, 8)) lines.push(`Open thread${t.path ? ` on ${t.path}` : ''}: ${cut(t.body, 300)}`);
    const gate = [...prComments, ...issueComments].reverse().find((c) => /didn't pass the gate|Fix round \d+ failed/.test(String(c.body || '')));
    let gateCap = null;
    if (gate) {
        const body = String(gate.body);
        const bullets = [...body.matchAll(/^- (.+)$/gm)].map((m) => m[1]);
        const reasons = bullets.length ? bullets : [(body.match(/\):\s*([^\n]+)/) || body.match(/failed:\s*([^\n]+)/) || [])[1] || cut(body, 300)];
        for (const r of reasons.slice(0, 6)) lines.push(`Gate: ${cut(r, 300)}`);
        for (const m of body.matchAll(/diff (\d+) lines > (\d+)/g)) gateCap = Number(m[2]);
    }
    for (const c of prComments.filter(isHumanComment).slice(-3)) lines.push(`Comment: ${cut(c.body)}`);
    return { lines, gateCap };
}

/** The raised cap: 25% over the larger of the brief's own maxLines and the gate's cap (the gate floors small caps), or null with no gate cap. */
export const bumpedMaxLines = (brief = '', gateCap = null) => (gateCap ? Math.ceil(Math.max(Number(String(brief).match(/^maxLines:\s*(\d+)/m)?.[1]) || 0, gateCap) * 1.25) : null);

/** The brief with maxLines raised 25% (inserted from `gateCap` when the front matter has none) and a pitfalls section appended. */
export function rewriteBrief(brief = '', { pr, findings = [], gateCap = null } = {}) {
    const m = String(brief).match(/^(---\r?\n)([\s\S]*?)(\r?\n---\r?\n?)([\s\S]*)$/);
    if (!m) return null;
    let meta = m[2];
    const have = Number(meta.match(/^maxLines:\s*(\d+)/m)?.[1]) || 0;
    if (gateCap) { const next = bumpedMaxLines(brief, gateCap); meta = have ? meta.replace(/^maxLines:.*$/m, `maxLines: ${next}`) : `${meta}\nmaxLines: ${next}`; }
    // Inner code fences in a brief are ~~~, never three backticks, so findings cannot close the brief's own fence.
    const safe = findings.map((f) => `- ${f.replace(/```/g, '~~~')}`);
    const section = `### Known pitfalls (from PR #${pr})\nThe last attempt did not land. Avoid what stopped it:\n${safe.join('\n') || '- (no details recorded)'}\n`;
    return `${m[1]}${meta}${m[3].replace(/\r?\n?$/, '\n')}${m[4].replace(/\s+$/, '')}\n\n${section}`;
}

/** How many dead-PR re-briefs an issue already has, and whether one already names this PR. */
export function rebriefCount(issueComments = [], pr) {
    const seen = new Set();
    for (const c of issueComments) for (const m of String(c.body || '').matchAll(REBRIEF_RE)) { try { seen.add(JSON.parse(m[1]).pr); } catch { /* ignore */ } }
    return { n: seen.size, has: seen.has(pr) };
}

const parse = (s, d) => { try { return JSON.parse(s || ''); } catch { return d; } };
const THREADS_QUERY = 'query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:50){nodes{isResolved comments(first:1){nodes{body path}}}}}}}';

/**
 * Run the remedy for one dead PR. gh(args) -> { code, out }. Returns { status: 'applied' | 'needs-human' | 'skipped' | 'error' | 'deferred' | 'dry' (with `would`), ... };
 * `skipped` means nothing was changed and the normal ladder may handle it; `deferred` (a failed read) leaves it for the next cycle. `dry` changes nothing.
 */
export function rebriefDeadPr({ gh, slug, pr, prData, dry = false } = {}) {
    const issue = linkedIssue(prData.body);
    if (!issue) return { status: 'skipped', why: 'no linked issue' };
    const iv = gh(['issue', 'view', String(issue), '-R', slug, '--json', 'state,labels,comments']);
    if (iv.code) return { status: 'deferred', why: 'issue unreadable' };
    const ij = parse(iv.out, {});
    if (ij.state && ij.state !== 'OPEN') return { status: 'skipped', why: 'issue is closed' };
    const issueComments = ij.comments || [];
    const brief = briefFromComments(issueComments);
    if (!brief) return { status: 'skipped', why: 'no brief on the issue' };
    const [owner, name] = slug.split('/');
    const tr = gh(['api', 'graphql', '-f', `query=${THREADS_QUERY}`, '-f', `o=${owner}`, '-f', `r=${name}`, '-F', `n=${pr}`]);
    if (tr.code) return { status: 'deferred', why: 'threads unreadable' }; // the PR is not closed on a partial brief
    const threads = parse(tr.out, {})?.data?.repository?.pullRequest?.reviewThreads?.nodes?.map((t) => ({ isResolved: t.isResolved, path: t.comments?.nodes?.[0]?.path, body: t.comments?.nodes?.[0]?.body })) || [];
    const { lines, gateCap } = collectFindings({ prComments: prData.comments, issueComments, threads });
    const { n, has } = rebriefCount(issueComments, pr);
    const capped = n >= DEAD_PR_MAX_REBRIEFS && !has;
    const next = capped ? null : rewriteBrief(brief, { pr, findings: lines, gateCap });
    if (!capped && !has && (!next || lintBrief(next).problems.length)) return { status: 'skipped', why: 'rewritten brief failed lint' };
    const out = { issue, rebriefs: has ? n : n + 1, findings: lines.length, maxLines: bumpedMaxLines(brief, gateCap) };
    if (dry) return { status: 'dry', would: capped ? 'needs-human' : 'applied', ...out };
    const edit = (add, remove) => gh(['issue', 'edit', String(issue), '-R', slug, ...add.flatMap((l) => ['--add-label', l]), ...remove.flatMap((l) => ['--remove-label', l])]).code === 0;
    const closeNote = capped
        ? `${TRIAGE_MARK}\nClosing this PR: it stalled after the fix rounds, and #${issue} already has ${n} re-briefs, so it is marked \`imp:needs-human\` for a person.`
        : `${TRIAGE_MARK}\nClosing this PR: it stalled after the fix rounds. #${issue} is back in the queue with a sharper brief that lists what stopped this attempt.`;
    // Brief first (a repeat finds its marker and does not post again), then the labels, then close the PR last: a failed close is
    // retried next cycle (the PR is still scanned), while a failed label edit after a close could not be.
    if (!capped && !has) {
        const body = `${BRIEF_MARK}\n\`\`\`markdown\n${next.trim()}\n\`\`\`\n<!-- dead-pr-rebrief ${JSON.stringify({ pr, n: n + 1 })} -->`;
        if (gh(['issue', 'comment', String(issue), '-R', slug, '--body', body]).code) return { status: 'error', why: 'brief comment failed', ...out };
    }
    const labelled = capped ? edit(['imp:needs-human'], ['imp:pr', 'imp:ready', 'imp:failed']) : edit(['imp:ready'], ['imp:pr', 'imp:failed', 'imp:needs-human']);
    if (!labelled) return { status: 'error', why: 'label failed', ...out };
    if (gh(['pr', 'close', String(pr), '-R', slug, '--comment', closeNote]).code) return { status: 'error', why: 'close failed', ...out };
    return { status: capped ? 'needs-human' : 'applied', ...out };
}
