// Slice state machine: from a parent issue's comments and its last child's state, decide whether to file the next slice, wait, finish or stop.
// The state is `<!-- imp-split-plan {...} -->` marks on the parent itself, so a lost state file cannot file slice 1 twice. Pure; tested in
// split-state.test.mjs. The gh calls are splitter.mjs.
export const planMark = (obj) => `<!-- imp-split-plan ${JSON.stringify(obj)} -->`;

/** Every parseable mark in the comments, in order; bad JSON is skipped. */
export function planMarks(comments = []) {
    const out = [];
    for (const c of comments) {
        for (const m of String(c?.body || '').matchAll(/<!-- imp-split-plan (\{.*?\}) -->/g)) {
            try { out.push(JSON.parse(m[1])); } catch { /* skipped */ }
        }
    }
    return out;
}

/** `child` is null or `{ state, stateReason }` of the newest filed mark's issue (null when it could not be read). First match wins. */
export function nextStep({ total, comments, child }) {
    const marks = planMarks(comments);
    if (marks.some((m) => m.stopped === true || m.done === true)) return { action: 'halted' };
    const filed = marks.filter((m) => typeof m.n === 'number');
    if (!filed.length) return { action: 'file', n: 1 };
    const last = filed.reduce((a, b) => (b.n > a.n ? b : a));
    if (!child || child.state === 'OPEN') return { action: 'wait', n: last.n };
    if (child.stateReason === 'NOT_PLANNED') return { action: 'stop', why: `part ${last.n} was closed without being built` };
    return last.n >= total ? { action: 'finish' } : { action: 'file', n: last.n + 1 };
}

/** True when `lastAt` is missing, unparseable, or at least `everyMin` minutes before `now`. */
export function splitDue(lastAt, now = Date.now(), everyMin = 15) {
    const t = Date.parse(lastAt);
    return Number.isNaN(t) || now - t >= everyMin * 60000;
}
