// bugbot: answering replies on its own review threads, with the head-file context the judge needs.
// Moved out of bugbot.mjs unchanged.

import {
    THREAD_MARK, ACCEPTED_MARK, acceptedButOpen, threadsAwaitingBugbot, parseThreadJudgement,
    excerptLines, citedLocations, diffPaths, decodeContents, outsideFindings, outsideWaiting, outsideMark,
} from './bugbot-lib.mjs';
import { chat } from './runner.mjs';
import { o, log, gh } from './bugbot-ctx.mjs';
import { ghOnHead, trustedAuthors } from './bugbot-head.mjs';

const JUDGE = `You are bugbot. Earlier you raised the review finding below on a pull request. Someone has since replied: a fix ("Fixed in <sha>"), a pushback with evidence, or a "not in this PR". Decide whether the thread can be resolved.

- **accept**: the reply shows the finding was wrong, or the current diff (below) shows it is fixed, or it is reasonably out of scope and the reply says where it will be handled.
- **keep**: the reply does not answer the finding, the claimed fix is not in the current diff, or the evidence does not hold.

The excerpts of files at the PR head show the code as it is now, including lines outside the diff. Code that already existed before this PR counts as evidence: do not keep a thread only because a cited line is not in the diff.

A fix can land in a different file from the thread's (a new test, a helper, a config). Check the list of changed files and the excerpts of the files the reply names before saying a fix is missing or not in the PR.

Be fair: you were wrong sometimes, and a correct pushback should be accepted. Do not keep a thread just to be safe. Reply in one or two sentences.

Finish with exactly one fenced json block: {"decision":"accept|keep","reply":"..."}`;

/** A file's text at a commit, or null (missing, binary, too large or unreadable). Cached per run. */
const fileCache = new Map();
export function fileAt(slug, path, sha) {
    const key = `${slug}@${sha}:${path}`;
    if (fileCache.has(key)) return fileCache.get(key);
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    // JSON (base64) rather than raw: gh's captured stdout is trimmed, which would drop leading
    // blank lines and shift every line number in the excerpt.
    const res = gh(['api', `repos/${slug}/contents/${encoded}?ref=${sha}`]);
    const text = res.code ? null : decodeContents(res.out);
    fileCache.set(key, text);
    return text;
}

/**
 * Head-file context for the judge: the thread's own file around its line, plus up to three files the
 * replies name (`path:line` around that line; a bare path, or a `known` changed file, from the top).
 */
function headContext(pr, t, replies, known = []) {
    const fence = '```';
    const at = t.line ?? t.originalLine ?? null;
    const parts = [];
    const own = fileAt(pr.slug, t.path, pr.headSha);
    if (own !== null) parts.push(`### ${t.path} at the PR head (around line ${at ?? 1})\n\n${fence}\n${excerptLines(own, at, 60)}\n${fence}`);
    let cited = 0;
    // Ask for more than three: a backticked name may not be a file at the head.
    for (const loc of citedLocations(replies, 6, { known })) {
        if (cited >= 3) break;
        if (loc.path === t.path && (loc.line === null || (at && Math.abs(loc.line - at) <= 60))) continue;
        const text = fileAt(pr.slug, loc.path, pr.headSha);
        if (text === null) continue;
        cited++;
        const where = loc.line === null ? 'top of the file, no line cited' : `cited line ${loc.line}`;
        parts.push(`### ${loc.path} at the PR head (${where})\n\n${fence}\n${excerptLines(text, loc.line, loc.line === null ? 40 : 25)}\n${fence}`);
    }
    return parts.length ? parts.join('\n\n').slice(0, 40_000) : '(no head-file context available)';
}

/** A reasoning model can spend the budget before the block: one retry with more room and a terser ask. */
async function judge(ask) {
    let metrics;
    let j;
    for (const [maxTokens, extra] of [[3000, ''], [8000, '\n\n**Output only the json block, nothing before it.**']]) {
        metrics = await chat({ model: o.model, maxTokens, minutes: 6, stream: true, prompt: ask + extra });
        j = parseThreadJudgement(metrics.finalText);
        if (!j.error) break;
    }
    return { j, metrics };
}

/**
 * Judge trusted replies that quote the title of a finding in `review`'s "outside the diff" list, answering each with a PR
 * comment whose mark records the decision (canClearVerdict reads the accepted ones).
 */
export async function answerOutside(pr, review, budget) {
    const waiting = outsideWaiting(outsideFindings(review?.body), {
        sha: pr.headSha, since: review?.submittedAt, trusted: trustedAuthors(),
        comments: [...pr.comments, ...pr.reviews.map((r) => ({ ...r, createdAt: r.submittedAt }))],
    });
    let answered = 0;
    for (const { finding, replies } of waiting) {
        if (budget.left <= 0) break;
        budget.left--;
        const said = replies.map((c) => `**${c.author}:** ${stripComments(c.body)}`).join('\n\n');
        const context = headContext(pr, { path: finding.file, line: finding.line }, said);
        const { j, metrics } = await judge(`${JUDGE}\n\n## The finding (${finding.file}:${finding.line ?? '?'}, listed outside the diff)\n\n**bugbot:** ${finding.severity}: ${finding.title}\n\n${finding.detail}\n\n${said}\n\n## Files at the PR head (the code as it is now)\n\n${context}`);
        if (j.error) {
            log({ event: 'bugbot-error', pr: pr.url, error: `outside judgement: ${j.error}`, end: metrics.end });
            continue;
        }
        if (!o['dry-run']) {
            const body = `${outsideMark(pr.headSha, finding.title, j.decision)}\n${j.decision === 'accept' ? '**Resolved:**' : '**Still open:**'} _${finding.title}_\n\n${j.reply}\n\n<sub>bugbot</sub>`;
            const post = ghOnHead(pr, pr.headSha, ['api', `repos/${pr.slug}/issues/${pr.number}/comments`, '-X', 'POST', '--input', '-'], { input: JSON.stringify({ body }) });
            if (post.code) {
                log({ event: 'bugbot-error', pr: pr.url, error: `reply failed: ${String(post.err).slice(0, 200)}` });
                continue;
            }
        }
        log({ event: 'bugbot-outside', pr: pr.url, path: finding.file, title: finding.title, decision: j.decision, dryRun: o['dry-run'] || undefined });
        answered++;
    }
    return answered;
}

/** Answer replies on bugbot's own threads: resolve the ones whose reply holds, keep the rest open. */
export const resolveThread = (id) => !gh(['api', 'graphql', '-f', 'query=mutation($t:ID!){resolveReviewThread(input:{threadId:$t}){thread{isResolved}}}', '-f', `t=${id}`]).code;

export async function answerThreads(pr, budget) {
    let answered = 0;
    // Accepted earlier but the resolve failed: just resolve again, no new judgement.
    if (!o['dry-run']) {
        for (const t of acceptedButOpen(pr.threads)) {
            if (resolveThread(t.id)) {
                log({ event: 'bugbot-thread-resolved', pr: pr.url, thread: t.id, retry: true });
                answered++;
            }
        }
    }
    const waiting = threadsAwaitingBugbot(pr.threads);
    if (!waiting.length) return answered;
    const fullDiff = gh(['pr', 'diff', String(pr.number), '-R', pr.slug]).out;
    for (const t of waiting) {
        if (budget.left <= 0) break;
        budget.left--;
        // Only the current diff of the thread's file: the judge checks "Fixed in …" against the code as it is now.
        const fileDiff = (fullDiff.split(/^(?=diff --git )/m).find((part) => part.includes(` b/${t.path}\n`)) || '(this file is no longer in the diff)').slice(0, 20_000);
        // What changed in this file since the finding was posted: where a claimed fix has to be.
        const since = t.comments[0]?.originalCommit;
        let delta = '(could not compute the change since the finding)';
        // A fix can land in another file: list every file changed since the finding (else the PR's files).
        let changed = null;
        if (since && since !== pr.headSha) {
            // Filter in JS: a path with quotes or backslashes must never become part of a jq program.
            const cmp = gh(['api', `repos/${pr.slug}/compare/${since}...${pr.headSha}`]);
            if (!cmp.code) {
                let patch = '';
                try {
                    const files = JSON.parse(cmp.out).files || [];
                    changed = files.map((f) => f.filename);
                    patch = files.find((f) => f.filename === t.path)?.patch || '';
                } catch { /* unreadable compare: keep the fallback text */ }
                delta = patch.trim() ? patch.slice(0, 30_000) : '(no change to this file since the finding)';
            }
        } else if (since === pr.headSha) delta = '(no new commit since the finding)';
        const changedList = (changed ?? diffPaths(fullDiff)).slice(0, 150);
        const changedText = `## ${changed ? 'Files changed since the finding was posted' : 'Files in the PR'} (a fix may be in any of them)\n\n${changedList.map((f) => `- ${f}`).join('\n') || '(none)'}`;
        const conversation = t.comments.map((c) => `**${c.author}:** ${stripComments(c.body)}`).join('\n\n');
        const ask = `${JUDGE}\n\n## The thread (${t.path}:${t.line ?? '?'})\n\n${conversation}\n\n## Changes to ${t.path} since the finding was posted\n\n\`\`\`diff\n${delta}\n\`\`\`\n\n## The PR's current diff of ${t.path} (context, may be cut)\n\n\`\`\`diff\n${fileDiff}\n\`\`\`\n\n${changedText}\n\n## Files at the PR head (the code as it is now, including lines outside the diff)\n\n${headContext(pr, t, t.comments.slice(1).map((c) => c.body || '').join('\n'), changedList)}`;
        const { j, metrics } = await judge(ask);
        if (j.error) {
            log({ event: 'bugbot-error', pr: pr.url, thread: t.id, error: `judgement: ${j.error}`, end: metrics.end, detail: metrics.error ? String(metrics.error).slice(0, 200) : String(metrics.finalText || '').slice(0, 200) });
            continue;
        }
        let resolved = false;
        if (!o['dry-run']) {
            const mark = j.decision === 'accept' ? `${THREAD_MARK}${ACCEPTED_MARK}` : THREAD_MARK;
            const body = `${mark}\n${j.decision === 'accept' ? '**Resolved:**' : '**Still open:**'} ${j.reply}\n\n<sub>bugbot</sub>`;
            const reply = gh(['api', 'graphql', '-f', 'query=mutation($t:ID!,$b:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$t,body:$b}){comment{id}}}', '-f', `t=${t.id}`, '-f', `b=${body}`]);
            if (reply.code) {
                // Nothing written: the thread is still waiting and the next sweep judges it again.
                log({ event: 'bugbot-error', pr: pr.url, thread: t.id, error: `reply failed: ${reply.err.slice(0, 200)}` });
                continue;
            }
            // A failed resolve is retried next sweep (acceptedButOpen), without another judgement.
            if (j.decision === 'accept') resolved = resolveThread(t.id);
        }
        log({ event: 'bugbot-thread', pr: pr.url, thread: t.id, path: t.path, decision: j.decision, resolved: j.decision === 'accept' ? resolved : undefined, served: metrics.served, tokens: metrics.tokens, dryRun: o['dry-run'] || undefined });
        answered++;
    }
    return answered;
}

/** HTML comments out (repeated until stable, then any stray opener or closer), for prompt text. */
/**
 * Thread text for the judge prompt. It only goes to the model, never to HTML, so instead of parsing HTML
 * comments (CodeQL flags every regex attempt as incomplete) it drops the markers bugbot and the imps add
 * and then every remaining angle bracket.
 */
function stripComments(text = '') {
    return String(text)
        .split(THREAD_MARK).join('')
        .replace(/[<>]/g, '')
        .trim();
}
