// AQE (Autonomous Quality Engineering): deterministic acceptance policy.
// This evaluates evidence supplied by an independent AQE worker. It does not run
// tests, call a model, approve GitHub reviews, or merge PRs.
const VALID_EVIDENCE = new Set(['test', 'check', 'static', 'manual']);
const VALID_VERDICTS = new Set(['approve', 'comment', 'request_changes']);
const nonblank = (v) => typeof v === 'string' && v.trim().length > 0;

/**
 * criteria: [{ id, description }]
 * evidence: [{ criterionId, type, status, artifact, summary }]
 * checks: [{ name, status, required? }]
 * review: { author, reviewer, verdict }
 *
 * Manual evidence is informative but cannot satisfy automated acceptance.
 */
export function evaluateAqe({
    criteria = [], evidence = [], checks = [], scopeViolations = [],
    review = {}, risk = 'unknown', ownerRiskAck = false, testRequired = true,
} = {}) {
    const blockers = [];
    const warnings = [];
    const criterionIds = new Set(criteria.map((c) => c?.id).filter(nonblank));

    if (!criteria.length) blockers.push('no acceptance criteria supplied');
    if (criterionIds.size !== criteria.length) blockers.push('acceptance criteria must have unique, non-empty ids');
    for (const violation of scopeViolations) blockers.push('scope violation: ' + String(violation));

    for (const c of criteria) {
        const matches = evidence.filter((e) => e?.criterionId === c?.id
            && VALID_EVIDENCE.has(e?.type) && e?.status === 'pass' && nonblank(e?.artifact));
        if (!matches.length) blockers.push('criterion ' + String(c?.id) + ' has no passing, inspectable evidence');
    }

    const automated = evidence.filter((e) => ['test', 'check', 'static'].includes(e?.type)
        && e?.status === 'pass' && nonblank(e?.artifact));
    if (testRequired && !automated.some((e) => e.type === 'test' || e.type === 'check')) {
        blockers.push('no passing test or CI evidence');
    }
    for (const check of checks.filter((c) => c && typeof c === 'object' && c.required !== false)) {
        if (check?.status !== 'success') blockers.push('required check ' + String(check?.name || '(unnamed)') + ' is not successful');
    }

    if (!nonblank(review.author) || !nonblank(review.reviewer)
        || review.author.toLowerCase() === review.reviewer.toLowerCase()) {
        blockers.push('independent reviewer identity is missing or matches the author');
    }
    if (!VALID_VERDICTS.has(review.verdict)) blockers.push('independent review verdict is missing or invalid');
    else if (review.verdict === 'request_changes') blockers.push('independent reviewer requested changes');
    else if (review.verdict === 'comment') warnings.push('independent reviewer left non-blocking comments');

    if (!['low', 'medium'].includes(risk) && ownerRiskAck !== true) {
        blockers.push('high, unknown, or unrecognized risk requires explicit owner acknowledgement');
    }
    if (evidence.some((e) => e?.type === 'manual' && e?.status === 'pass')) {
        warnings.push('manual evidence is recorded but does not replace automated evidence');
    }

    return {
        verdict: blockers.length ? 'blocked' : warnings.length ? 'ready_with_warnings' : 'ready',
        blockers: [...new Set(blockers)],
        warnings: [...new Set(warnings)],
        evidenceCount: evidence.filter((e) => VALID_EVIDENCE.has(e?.type)
            && e?.status === 'pass' && nonblank(e?.artifact)).length,
        criteriaCount: criteria.length,
        mergeAuthority: false,
    };
}
