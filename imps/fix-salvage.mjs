// A fix round used to count only when the model committed and ended with a complete list of decisions. Of 100 rounds since
// Nov 25, 47 hit the turn cap with nothing committed, some with every test passing (gcp#127, bb-mcp#226), and the work was
// dropped. Now the runner commits what is in scope and the gate decides. Kill switch: IMPS_FIX_SALVAGE=0.
export const salvageOn = (metrics = {}, env = process.env) => env.IMPS_FIX_SALVAGE !== '0' && metrics.end !== 'spawn-failed';

/**
 * Decisions after the gate passed on a round that left some items unanswered. A CI item is answered by the passing gate.
 * Review threads and comments are judgement calls the model did not make, so they stay open for the next round.
 */
export function salvageDecisions(decisions = []) {
    return decisions.map((d) => (d.answered || d.kind !== 'ci' ? d
        : { ...d, action: 'fix', answered: true, reply: 'The runner committed the round\'s changes and the gate passes on them.' }));
}

/** Only answered items get a reply: ours would otherwise be the last word on a thread nobody has looked at. */
export const answeredOnly = (decisions = []) => decisions.filter((d) => d.answered);

/** True when a review or comment item still has no decision, so the next round must see it again. */
export const feedbackLeft = (decisions = []) => decisions.some((d) => !d.answered && d.kind !== 'ci');
