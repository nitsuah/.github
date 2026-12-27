// bugbot: the 9router review of one head, and carrying a verdict over a base merge. Moved out of bugbot.mjs unchanged.

import { REVIEW_ATTEMPTS } from './review-attempts.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseReview } from './lib.mjs';
import { chat } from './runner.mjs';
import { buildBugbotReview, THREAD_MARK, settledFindings, withoutSettled, requireEvidence, latestPassedVerdict, ownChanges, sameOwnChanges, diffPaths, REFUSED_ANCHORS_HEADING, splitDiff, mergeReviews, withoutDisproven } from './bugbot-lib.mjs';
import { fileAt } from './bugbot-threads.mjs';
import { o, log, gh } from './bugbot-ctx.mjs';
import { reviewModelFor } from './job-model.mjs';
import { ghOnHead, trustedAuthors, statusDescription, writeStatus } from './bugbot-head.mjs';

export const HERE = dirname(fileURLToPath(import.meta.url));

export const MAX_DIFF = 60_000; // one prompt's worth of diff

export const MAX_PARTS = 8; // a diff beyond MAX_PARTS prompts is reviewed in part and never passes

export async function runReview(pr, reason, { reroll = false } = {}) {
    const d = gh(['pr', 'diff', String(pr.number), '-R', pr.slug]);
    if (d.code || !d.out.trim()) {
        // No diff, no verdict: an empty prompt would "approve" code nobody read.
        log({ event: 'bugbot-error', pr: pr.url, sha: pr.headSha, error: `diff unavailable: ${(d.err || 'empty diff').slice(0, 200)}` });
        return null;
    }
    const fullDiff = d.out;
    const { parts, truncated: partial } = splitDiff(fullDiff, MAX_DIFF, MAX_PARTS);
    const settled = settledFindings(pr.threads);
    const issues = pr.issues.map((i) => `### Issue #${i.number}: ${i.title}\n\n${(i.body || '').slice(0, 4000)}`).join('\n\n') || '(no linked issue)';
    const promptFor = (diff, index) => [
        readFileSync(join(HERE, 'BUGBOT.md'), 'utf8'),
        `---\n\n## PR ${pr.slug}#${pr.number}: ${pr.title}\n\n${pr.body.slice(0, 6000)}`,
        `## Linked issues (background)\n\n${issues}`,
        parts.length > 1 ? `## Part ${index + 1} of ${parts.length}\n\nThe diff is split; the other parts are reviewed separately. Do not report something as missing because it may be in another part. Files changed in the whole PR:\n\n${[...diffPaths(fullDiff)].map((f) => `- \`${f}\``).join('\n')}` : '',
        `## The diff (head ${pr.headSha})\n\n\`\`\`diff\n${diff}\n\`\`\``,
        settled.length ? `## Already settled on this PR\n\nYou raised these on an earlier head and accepted the pushback. Do not raise them again.\n\n${settled.map((x) => `- \`${x.path}\`: ${x.title}. Answer: ${x.reply.replace(/\s+/g, ' ')}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n');
    const model = o.model || reviewModelFor(pr.slug);
    let metrics;
    let rv;
    const reviews = [];
    const served = new Set();
    const tokens = {};
    for (const [index, diff] of parts.entries()) {
        const prompt = promptFor(diff, index);
        for (const { maxTokens, extra, effort } of REVIEW_ATTEMPTS) {
            metrics = await chat({ model, maxTokens, effort, minutes: 12, stream: true, prompt: prompt + extra });
            rv = parseReview(metrics.finalText);
            if (!rv.error) break;
        }
        // One unread part means unread code: no verdict at all, and the next sweep tries again.
        if (rv.error) break;
        reviews.push(rv);
        for (const m of [metrics.served].flat().filter(Boolean)) served.add(m);
        for (const [k, v] of Object.entries(metrics.tokens || {})) if (typeof v === 'number') tokens[k] = (tokens[k] || 0) + v;
    }
    if (rv.error) {
        log({ event: 'bugbot-error', pr: pr.url, sha: pr.headSha, error: rv.error, end: metrics.end, served: metrics.served, tokens: metrics.tokens, detail: metrics.error ? String(metrics.error).slice(0, 200) : undefined });
        return null;
    }
    if (reviews.length > 1) rv = mergeReviews(reviews);
    // Deterministic backstop: the model may raise a settled finding anyway.
    const kept = withoutSettled(rv, settled);
    if (kept.dropped.length) log({ event: 'bugbot-settled-dropped', pr: pr.url, sha: pr.headSha, dropped: kept.dropped.map((f) => `${f.file}: ${f.title}`) });
    rv = kept.rv;
    const proven = requireEvidence(rv, fullDiff);
    if (proven.downgraded.length) log({ event: 'bugbot-downgraded', pr: pr.url, sha: pr.headSha, downgraded: proven.downgraded.map((f) => `${f.file}: ${f.title} (${f.why})`) });
    rv = proven.rv;
    // A finding outside the diff gets no thread to refute it on, so the file at the head is checked first.
    const real = withoutDisproven(rv, { diff: fullDiff, read: (path) => fileAt(pr.slug, path, pr.headSha) });
    if (real.dropped.length) log({ event: 'bugbot-disproven', pr: pr.url, sha: pr.headSha, dropped: real.dropped.map((f) => `${f.file}: ${f.title} (${f.why})`) });
    rv = real.rv;
    const payload = buildBugbotReview(rv, { diff: fullDiff, headSha: pr.headSha, reason, model, served: [...served], partial, reroll, parts: parts.length });
    let url = null;
    if (!o['dry-run']) {
        const post = (comments) => ghOnHead(pr, pr.headSha, ['api', `repos/${pr.slug}/pulls/${pr.number}/reviews`, '-X', 'POST', '--input', '-', '--jq', '.html_url'], {
            input: JSON.stringify({ commit_id: pr.headSha, event: 'COMMENT', body: payload.body, comments }),
        });
        let res = post(payload.comments);
        if (String(res.err || '').startsWith('stale:')) return null; // logged as bugbot-skip-stale; nothing to retry on a gone head
        if (res.code && payload.comments.length) {
            // GitHub refuses the whole review if one line is off the diff; fall back to a summary-only review.
            // Keep each finding whole (evidence and fix), minus the thread marker.
            const listed = payload.comments.map((c) => `#### \`${c.path}:${c.line}\`\n\n${c.body.split(THREAD_MARK).join('').trim()}`).join('\n\n');
            payload.body += `\n\n${REFUSED_ANCHORS_HEADING}\n\n${listed}`;
            res = post([]);
        }
        if (res.code) {
            log({ event: 'bugbot-error', pr: pr.url, sha: pr.headSha, error: `post failed: ${res.err.slice(0, 200)}` });
            return null;
        }
        url = res.out;
        // A failed write is retried by the next sweep from the posted review (handle → restore status).
        writeStatus(pr, payload.statusState, statusDescription(rv.verdict, partial), url);
    } else {
        console.log(payload.body);
        for (const c of payload.comments) console.log(`  inline ${c.path}:${c.line} ${c.body.split('\n')[0]}`);
    }
    log({ event: 'bugbot-review', pr: pr.url, sha: pr.headSha, reason, verdict: rv.verdict, partial: partial || undefined, counts: rv.counts, inline: payload.comments.length, reroll: reroll || undefined, url, parts: parts.length > 1 ? parts.length : undefined, served: [...served], tokens, dryRun: o['dry-run'] || undefined });
    return { verdict: rv.verdict, url, findings: rv.findings || [] };
}

/** The PR's own changes at a commit (base...sha, so measured from the merge base), or null. */
export function ownChangesAt(pr, sha) {
    if (!pr.baseRef) return null;
    const cmp = gh(['api', `repos/${pr.slug}/compare/${encodeURIComponent(pr.baseRef)}...${sha}`]);
    if (cmp.code) return null;
    try {
        return ownChanges(JSON.parse(cmp.out).files || []);
    } catch {
        return null;
    }
}

/**
 * A head that only merged the base branch in (the PR's own changes identical to a
 * commit bugbot already passed) inherits that verdict instead of a full re-review.
 * Posts a trusted marker review on the head, so the usual gate reads it.
 * @returns {object|null} the carried verdict, or null when it cannot be carried.
 */
export function carryOverVerdict(pr) {
    const prior = latestPassedVerdict(pr.reviews, { trustedAuthors: trustedAuthors() });
    if (!prior || prior.sha === pr.headSha) return null;
    const before = ownChangesAt(pr, prior.sha);
    const now = ownChangesAt(pr, pr.headSha);
    if (!sameOwnChanges(before, now)) return null;
    const body = `<!-- bugbot sha=${pr.headSha} verdict=${prior.verdict} scope=full -->\n### Bugbot review: carried over\n\nThe PR's own changes at this commit are identical to ${prior.sha.slice(0, 7)}, which bugbot already reviewed ([verdict](${prior.url})); the new commits only bring in \`${pr.baseRef}\`. The verdict carries over.\n\n<sub>bugbot</sub>`;
    if (o['dry-run']) return { ...prior, carriedFrom: prior.sha, sha: pr.headSha };
    const post = ghOnHead(pr, pr.headSha, ['api', `repos/${pr.slug}/pulls/${pr.number}/reviews`, '-X', 'POST', '--input', '-', '--jq', '.html_url'], {
        input: JSON.stringify({ commit_id: pr.headSha, event: 'COMMENT', body }),
    });
    if (post.code) {
        log({ event: 'bugbot-error', pr: pr.url, sha: pr.headSha, error: `carry-over post failed: ${post.err.slice(0, 200)}` });
        return null;
    }
    writeStatus(pr, 'success', statusDescription(prior.verdict, false), post.out);
    log({ event: 'bugbot-carried', pr: pr.url, sha: pr.headSha, from: prior.sha, verdict: prior.verdict, url: post.out });
    return { ...prior, carriedFrom: prior.sha, sha: pr.headSha, url: post.out };
}
