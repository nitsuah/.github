// Cycle time and throughput numbers. Pure; tested in throughput-lib.test.mjs. The collector is throughput.mjs.
const HOUR = 3600_000;
const DAY = 24 * HOUR;
export const BINS = [
    ['0-30m', 0], ['30-60m', 0.5], ['1-2h', 1], ['2-4h', 2], ['4-8h', 4], ['8-24h', 8], ['1-3d', 24], ['3-7d', 72], ['7d+', 168],
].map(([label, h]) => ({ label, from: h * HOUR }));

const ms = (t) => (t ? Date.parse(t) : NaN);

/**
 * One merged imp PR with the times that bound each stage. `queued` is the issue's first `imp:ready` label before the PR opened,
 * so a rebrief or a retry counts as part of the wait, not as a fresh start. `started` is the first imp run after that, from this
 * machine's ledger (a minute of clock difference with GitHub is allowed): null for work another machine did. A time that is not known stays null and is left out of that stage.
 */
export function prRow(pr, ledger = []) {
    const opened = pr.createdAt;
    const issues = (pr.closingIssuesReferences?.nodes || []).filter(Boolean);
    const labelled = issues.flatMap((i) => (i.timelineItems?.nodes || []).filter((e) => e.label?.name === 'imp:ready' && ms(e.createdAt) <= ms(opened)).map((e) => e.createdAt)).sort();
    const queued = labelled[0] || null;
    const repo = pr.repository.name;
    const runs = ledger.filter((r) => r.repo === repo && issues.some((i) => i.number === Number(r.issue)) && ms(r.startedAt) <= ms(opened) && (!queued || ms(r.startedAt) >= ms(queued) - 60_000));
    return { repo, pr: pr.number, queued, started: runs.map((r) => r.startedAt).sort()[0] || null, opened, merged: pr.mergedAt };
}

const quantile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);

/** { n, median, p90, bins } of the known, non-negative durations between two fields of the rows. */
export function histogram(rows, from, to) {
    const d = rows.map((r) => ms(r[to]) - ms(r[from])).filter((x) => x >= 0).sort((a, b) => a - b);
    const bins = BINS.map((b, i) => ({ label: b.label, count: d.filter((x) => x >= b.from && x < (BINS[i + 1]?.from ?? Infinity)).length }));
    return { n: d.length, median: quantile(d, 0.5), p90: quantile(d, 0.9), bins };
}

export const STAGES = {
    cycle: ['queued', 'merged'], // the whole way
    wait: ['queued', 'started'], // ready, no imp on it yet
    build: ['started', 'opened'], // first imp run to a PR, failed runs included
    review: ['opened', 'merged'], // review, fix rounds, CI
};
export const stageHistograms = (rows) => Object.fromEntries(Object.entries(STAGES).map(([k, [a, b]]) => [k, histogram(rows, a, b)]));

/** Local calendar day, so a merge at 11 pm counts for that evening. */
export const localDay = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** Milliseconds of [from, to) covered by at least one run. A run with no end was cut off, so it is not counted. */
export function busyMs(runs, from, to) {
    const iv = runs.map((r) => [Math.max(ms(r.startedAt), from), Math.min(ms(r.endedAt), to)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    let total = 0;
    let end = from;
    for (const [a, b] of iv) {
        total += Math.max(0, b - Math.max(a, end));
        end = Math.max(end, b);
    }
    return total;
}

/** One entry per local day from the first merge to `now`, empty days included: merges, runs, and hours with an imp working. */
export function daily(rows, ledger, now = Date.now()) {
    if (!rows.length) return [];
    // A run with no end is still going if it began within the hour (the longest run is well under that); older ones were cut off.
    const runs = ledger.map((r) => (r.endedAt || now - ms(r.startedAt) > HOUR ? r : { ...r, endedAt: new Date(now).toISOString() }));
    const out = [];
    const d = new Date(Math.min(...rows.map((r) => ms(r.merged))));
    d.setHours(0, 0, 0, 0);
    while (d.getTime() <= now) {
        const from = d.getTime();
        d.setDate(d.getDate() + 1); // not +24 h: a day is 23 or 25 h when the clocks change
        const to = d.getTime();
        const inDay = (t) => ms(t) >= from && ms(t) < to;
        out.push({
            day: localDay(from), merged: rows.filter((r) => inDay(r.merged)).length, runs: ledger.filter((r) => inDay(r.startedAt)).length,
            busyHours: Math.round((busyMs(runs, from, Math.min(to, now)) / HOUR) * 10) / 10, partial: to > now,
        });
    }
    return out;
}

/** Weeks counted back from `now`, oldest first, so the newest one is always a full 7 days. */
export function weekly(rows, now = Date.now()) {
    if (!rows.length) return [];
    const first = Math.min(...rows.map((r) => ms(r.merged)));
    const out = [];
    for (let to = now; to > first; to -= 7 * DAY) {
        const inWeek = rows.filter((r) => ms(r.merged) > to - 7 * DAY && ms(r.merged) <= to);
        const c = histogram(inWeek, ...STAGES.cycle);
        out.unshift({ from: localDay(to - 7 * DAY), to: localDay(to), merged: inWeek.length, timed: c.n, median: c.median, p90: c.p90, partial: to - 7 * DAY < first });
    }
    return out;
}

export function summarize(rows, ledger, now = Date.now()) {
    const since = (days) => stageHistograms(rows.filter((r) => ms(r.merged) > now - days * DAY));
    return { generatedAt: new Date(now).toISOString(), merged: rows.length, ranges: { all: stageHistograms(rows), '30d': since(30), '7d': since(7) }, daily: daily(rows, ledger, now), weekly: weekly(rows, now) };
}

/** The chart page with the numbers in it. `<` is escaped so no text in the data can end the script block. */
export function pageWith(template, summary) {
    const parts = template.split('/*DATA*/null');
    if (parts.length !== 2) throw new Error('throughput.html needs exactly one /*DATA*/null');
    return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">\n${parts.join(JSON.stringify(summary).replaceAll('<', '\\u003c'))}`;
}

export const fmt = (x) => (x === null ? '-' : x < HOUR ? `${Math.round(x / 60_000)}m` : x < 2 * DAY ? `${(x / HOUR).toFixed(1)}h` : `${(x / DAY).toFixed(1)}d`);

export function textHistogram(title, h, width = 40) {
    const top = Math.max(1, ...h.bins.map((b) => b.count));
    return [`${title}: ${h.n} PRs, median ${fmt(h.median)}, 90% within ${fmt(h.p90)}`,
        ...h.bins.map((b) => `  ${b.label.padStart(9)} ${'#'.repeat(Math.round((b.count / top) * width)).padEnd(width)} ${b.count}`)].join('\n');
}
