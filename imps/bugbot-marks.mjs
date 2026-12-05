// bugbot: the markers and the two small helpers that bugbot-lib.mjs and its sibling modules share.
// Moved out of bugbot-lib.mjs unchanged; bugbot-lib.mjs re-exports the names it exported before. Pure, no I/O.

// On every inline comment and thread reply bugbot writes, so it can find its own threads and its own last word.
export const THREAD_MARK = '<!-- bugbot-thread -->';

// On a reply where bugbot accepted the answer, so a resolve that failed is retried without another judgement.
export const ACCEPTED_MARK = '<!-- bugbot-accepted -->';

// Findings that got no thread are listed in the summary under one of these headings.
export const OUTSIDE_HEADING = '**Findings outside the diff lines:**';
export const REFUSED_ANCHORS_HEADING = '**Inline findings (GitHub refused the line anchors):**';
// On the one forced re-review a head may get, so a second is refused from the PR itself, on any machine.
export const REROLL_MARK = (sha) => `<!-- bugbot-reroll sha=${sha} -->`;

export const ts = (s) => {
    const t = Date.parse(s || '');
    return Number.isFinite(t) ? t : 0;
};

/** A bugbot result the gate may count as a pass: not request_changes, and the whole diff was reviewed. */
export const bugbotPassed = (b) => Boolean(b) && b.verdict !== 'request_changes' && b.scope !== 'partial';
