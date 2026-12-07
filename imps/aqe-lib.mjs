// AQE (Autonomous Quality Engineering): deterministic acceptance policy.
// This evaluates evidence supplied by an independent AQE worker. It does not run
// tests, call a model, approve GitHub reviews, or merge PRs.
const VALID_EVIDENCE = new Set(['test', 'check', 'static', 'manual']);
const VALID_VERDICTS = new Set(['approve', 'comment', 'request_changes']);
const nonblank = (v) => typeof v === 'string' && v.trim().length > 0;\nconst isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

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
    if (!Array.isArray(criteria)) { blockers.push('criteria must be an array'); criteria = []; }
    if (!Array.isArray(evidence)) { blockers.push('evidence must be an array'); evidence = []; }
    if (!Array.isArray(checks)) { blockers.push('checks must be an array'); checks = []; }
    if (!Array.isArray(scopeViolations)) { blockers.push('scopeViolations must be an array'); scopeViolations = []; }
    if (!isRecord(review)) { blockers.push('review must be an object'); review = {}; }
    if (checks.some((c) => !isRecord(c))) blockers.push('checks contain malformed entries; each check must be an object');
    if (criteria.some((c) => !isRecord(c))) blockers.push('criteria contain malformed entries; each criterion must be an object');
    if (evidence.some((e) => !isRecord(e))) blockers.push('evidence contains malformed entries; each evidence item must be an object');
    const validCriteria = criteria.filter(isRecord);\n    const validEvidence = evidence.filter(isRecord);\n    const validChecks = checks.filter(isRecord);\n    const criterionIds = new Set(validCriteria.map((c) => c.id).filter(nonblank));

    if (!criteria.length) blockers.push('no acceptance criteria supplied');
    if (criterionIds.size !== criteria.length) blockers.push('acceptance criteria must have unique, non-empty ids');
    for (const violation of scopeViolations) blockers.push('scope violation: ' + String(violation));

    for (const c of validCriteria) {
        const matches = validEvidence.filter((e) => e?.criterionId === c?.id
            && VALID_EVIDENCE.has(e?.type) && e?.status === 'pass' && nonblank(e?.artifact));
        if (!matches.length) blockers.push('criterion ' + String(c?.id) + ' has no passing, inspectable evidence');
    }

    const automated = validEvidence.filter((e) => ['test', 'check', 'static'].includes(e?.type)
        && e?.status === 'pass' && nonblank(e?.artifact));
    if (testRequired && !automated.some((e) => e.type === 'test' || e.type === 'check')) {
        blockers.push('no passing test or CI evidence');
    }
    for (const check of validChecks.filter((c) => c.required !== false)) {\n        if (!nonblank(check.name)) { blockers.push('required check has a missing or invalid name'); continue; }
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
    if (validEvidence.some((e) => e.type === 'manual' && e.status === 'pass')) {
        warnings.push('manual evidence is recorded but does not replace automated evidence');
    }

    return {
        verdict: blockers.length ? 'blocked' : warnings.length ? 'ready_with_warnings' : 'ready',
        blockers: [...new Set(blockers)],
        warnings: [...new Set(warnings)],
        evidenceCount: validEvidence.filter((e) => VALID_EVIDENCE.has(e?.type)
            && e?.status === 'pass' && nonblank(e?.artifact)).length,
        criteriaCount: criteria.length,
        mergeAuthority: false,
    };
}
