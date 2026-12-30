// bugbot: what it reads about one pull request: the snapshot, when its head was first seen, and its risk facts.
// Moved out of bugbot.mjs unchanged.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { STATUS_CONTEXT, headArrival, isCodeRabbit, bugbotVerdictFor, checksBesidesRiskGuard, UNJAM_HOLD_REASONS } from './bugbot-lib.mjs';
import { trustedAuthors } from './bugbot-head.mjs';
import { evaluateChecks, prRisk, fetchPrPaths, fetchAckEvents, ownerAcknowledged, rollupCheck, dropSupersededRuns } from './checks.mjs';
import { maxRisk, highRiskReason } from './lib.mjs';
import { HOME, rows } from './runner.mjs';
import { gh, ghJson, owner } from './bugbot-ctx.mjs';

const PR_QUERY = `query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$n){
  url number title body state isDraft reviewDecision baseRefName baseRepository{defaultBranchRef{name}} headRefName isCrossRepository mergeable author{login} labels(first:20){nodes{name}}
  closingIssuesReferences(first:3){nodes{number title body}}
  commits(last:1){nodes{commit{oid committedDate statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{
    __typename ... on CheckRun{name status conclusion databaseId checkSuite{workflowRun{databaseId event workflow{id}}}}
    ... on StatusContext{context state}}}}}}}
  reviews(last:100){pageInfo{hasPreviousPage} nodes{databaseId author{login} state submittedAt body url commit{oid}}}
  comments(last:100){pageInfo{hasPreviousPage} nodes{author{login} authorAssociation createdAt body}}
  reviewThreads(first:100){pageInfo{hasNextPage} nodes{id isResolved isOutdated path line originalLine
    first: comments(first:1){nodes{id author{login} body createdAt originalCommit{oid} pullRequestReview{databaseId}}}
    latest: comments(last:30){nodes{id author{login} authorAssociation body createdAt originalCommit{oid}}}}}
}}}`;

/** When bugbot first saw each PR head (GitHub has no push time). Kept in ~/.imps/bugbot-heads.json. */
const HEADS = join(HOME, 'bugbot-heads.json');
function firstSeen(prUrl, sha) {
    let seen = {};
    try {
        seen = JSON.parse(readFileSync(HEADS, 'utf8'));
    } catch { /* first run */ }
    const key = `${prUrl}@${sha}`;
    if (!seen[key]) {
        seen[key] = new Date().toISOString();
        // Keep the file small: drop sightings older than two weeks.
        const cutoff = Date.now() - 14 * 24 * 3600_000;
        for (const [k, v] of Object.entries(seen)) if (Date.parse(v) < cutoff) delete seen[k];
        try {
            writeFileSync(HEADS, JSON.stringify(seen));
        } catch { /* best effort; the commit date is the fallback */ }
    }
    return seen[key];
}

/** Everything bugbot decides on, for one PR. */
export function loadPr(slug, number) {
    const [own, repo] = slug.split('/');
    const d = ghJson(['api', 'graphql', '-f', `query=${PR_QUERY}`, '-F', `owner=${own}`, '-F', `repo=${repo}`, '-F', `n=${number}`]).data.repository.pullRequest;
    const head = d.commits.nodes[0]?.commit || {};
    const checks = dropSupersededRuns((head.statusCheckRollup?.contexts?.nodes || []).map(rollupCheck));
    const reviews = d.reviews.nodes.map((r) => ({ id: r.databaseId, author: r.author?.login || '', state: r.state, submittedAt: r.submittedAt, body: r.body, url: r.url, commit: r.commit?.oid }));
    // Fail closed: a response without pageInfo cannot prove the history is complete.
    const commentsComplete = d.comments.pageInfo ? !d.comments.pageInfo.hasPreviousPage : false;
    // On a public repo anyone can comment. A stranger's reply must not answer a finding, and nobody else's kit marker counts.
    const kit = trustedAuthors().map((a) => a.toLowerCase());
    const trusted = (c) => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.authorAssociation) || isCodeRabbit(c.author?.login) || kit.includes(String(c.author?.login || '').toLowerCase());
    const comments = d.comments.nodes.filter((c) => trusted(c) || !String(c.body).includes('<!-- bugbot')).map((c) => ({ author: c.author?.login || '', createdAt: c.createdAt, body: c.body }));
    // The original finding plus the latest replies (a long thread's newest word is what bugbot must read).
    const toComment = (c) => ({ id: c.id, author: c.author?.login || '', body: c.body, createdAt: c.createdAt, originalCommit: c.originalCommit?.oid, reviewId: c.pullRequestReview?.databaseId });
    const threads = d.reviewThreads.nodes.map(({ first, latest, ...t }) => {
        const head0 = first.nodes[0];
        const rest = latest.nodes.filter((c) => (!head0 || c.id !== head0.id) && trusted(c));
        return { ...t, comments: [...(head0 ? [head0] : []), ...rest].map(toComment) };
    });
    // Fail closed past one page: an unseen check could be red and an unseen thread could be open.
    const moreThreads = Boolean(d.reviewThreads.pageInfo?.hasNextPage);
    const moreChecks = Boolean(head.statusCheckRollup?.contexts?.pageInfo?.hasNextPage);
    // Outdated is not resolved: a thread on changed lines still needs an answer.
    const openThreads = threads.filter((t) => !t.isResolved).length + (moreThreads ? 1 : 0);
    // Our own status and CodeRabbit's check do not decide "green": a stalled CodeRabbit must not hold the gate.
    const gateChecks = checks.filter((c) => c.name !== STATUS_CONTEXT && !/coderabbit/i.test(c.name || ''));
    let crLatestState = null;
    for (const r of [...reviews].sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt)))
        if (isCodeRabbit(r.author) && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) crLatestState = r.state;
    return {
        slug, number, url: d.url, title: d.title, body: d.body || '', state: d.state, baseRef: d.baseRefName, defaultBranch: d.baseRepository?.defaultBranchRef?.name || '', headRef: d.headRefName, isDraft: d.isDraft, labels: d.labels.nodes,
        issues: d.closingIssuesReferences.nodes, headSha: head.oid, headAt: headArrival({ committedAt: head.committedDate, firstSeenAt: firstSeen(d.url, head.oid) }), checks, reviews, comments, threads, openThreads,
        commentsComplete,
        author: d.author?.login || '', crossRepository: d.isCrossRepository !== false, conflicting: d.mergeable === 'CONFLICTING',
        otherChecksGreen: !moreChecks && evaluateChecks(checksBesidesRiskGuard(gateChecks)).green,
        // A person's latest decisive review that still requests changes.
        humanBlocks: [...new Map(reviews.filter((r) => !isCodeRabbit(r.author) && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state))
            .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt)).map((r) => [r.author, r.state])).values()].includes('CHANGES_REQUESTED'),
        // Same rule for reviews and threads: needed before a head may be reviewed a second time.
        reviewHistoryComplete: !moreThreads && Boolean(d.reviews.pageInfo) && !d.reviews.pageInfo.hasPreviousPage,
        checksGreen: !moreChecks && evaluateChecks(gateChecks).green, crLatestState, hasBugbotStatus: checks.some((c) => c.name === STATUS_CONTEXT),
        crApprovedHead: crLatestState === 'APPROVED' && reviews.some((r) => isCodeRabbit(r.author) && r.state === 'APPROVED' && r.commit === head.oid),
        crBlocksHead: reviews.some((r) => isCodeRabbit(r.author) && r.state === 'CHANGES_REQUESTED' && r.commit === head.oid),
        bugbotApprovedHead: bugbotVerdictFor(reviews.filter((r) => r.state === 'APPROVED'), head.oid, { trustedAuthors: kit })?.verdict === 'approve',
    };
}

/** The risk class of the assessed head, any reason the kit must not acknowledge it, and the owner ack. */
export function riskFacts(pr) {
    const files = fetchPrPaths(pr.slug, pr.number, { run: gh, base: pr.baseRef, head: pr.headSha });
    const recorded = maxRisk(...rows().filter((x) => x.pr === pr.url).map((x) => x.risk));
    const risk = prRisk({ ...files, recorded, labels: pr.labels });
    const holdReason = files.error ? 'unreadable file list' : files.paths.map(highRiskReason).find((why) => UNJAM_HOLD_REASONS.includes(why)) || null;
    const ownerAcked = ownerAcknowledged({ labels: pr.labels, events: fetchAckEvents(pr.slug, pr.number, { run: gh }), owners: [owner] });
    return { risk, holdReason, ownerAcked };
}

/** Was `risk-ack` last added after this head arrived? False when the timeline can't be read. */
export function ackAddedAfter(pr) {
    const r = gh(['api', `repos/${pr.slug}/issues/${pr.number}/timeline`, '--paginate', '--jq',
        '.[] | select(.event == "labeled" and .label.name == "risk-ack") | .created_at']);
    const last = r.code ? null : r.out.split('\n').filter(Boolean).at(-1);
    return Boolean(last && Date.parse(last) > Date.parse(pr.headAt));
}
