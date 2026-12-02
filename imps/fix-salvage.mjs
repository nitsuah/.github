// A fix round used to count only when the model committed and ended with a complete list of decisions. Of 100 rounds since
// Nov 25, 47 hit the turn cap with nothing committed, some with every test passing (gcp#127, bb-mcp#226), and the work was
// dropped. Now the runner commits what is in scope and the gate decides. Kill switch: IMPS_FIX_SALVAGE=0.
import { auditServed } from './served-model.mjs';

/** A round can be salvaged only if it ran, and only on approved models: the gate audits the original run's models, not this round's. */
export const salvageOn = (metrics = {}, expected = [], env = process.env) => env.IMPS_FIX_SALVAGE !== '0'
    && !['spawn-failed', 'model-switched'].includes(metrics.end) && auditServed({ served: metrics.served, expected }).ok;

/** The stored gate, if this gate run wrote it for the current commit. A gate that died leaves an older verdict behind. */
export function freshGate(gate, { head, startedAt }) {
    if (gate?.head && gate.head === head && Date.parse(gate.at) >= startedAt) return gate;
    return { pass: false, reasons: ['the gate did not finish'] };
}

/**
 * Decisions after the gate passed on a round that left some items unanswered. A CI item is answered by the passing gate.
 * Review threads and comments are judgement calls the model did not make, so they stay open for the next round.
 */
export function salvageDecisions(decisions = []) {
    return decisions.map((d) => (d.answered || d.kind !== 'ci' ? d
        : { ...d, action: 'fix', answered: true, reply: 'The runner committed the round\'s changes and the gate passes on them.' }));
}

/** A `fix` with nothing committed is not a fix (ats-fill#334 claimed four and the round counted as done): the item stays open. */
export const withoutEmptyFixes = (decisions, committed) => (committed ? decisions
    : decisions.map((d) => (d.action === 'fix' ? { ...d, action: null, answered: false, reply: 'Claimed a fix, but the round committed nothing.' } : d)));

/** Only answered items get a reply: ours would otherwise be the last word on a thread nobody has looked at. */
export const answeredOnly = (decisions = []) => decisions.filter((d) => d.answered);

/** True when a review or comment item still has no decision, so the next round must see it again. */
export const feedbackLeft = (decisions = []) => decisions.some((d) => !d.answered && d.kind !== 'ci');
