// The "Run" part of an imp PR body: which run made the change, and what it cost.

/** Markdown lines. A run finished by code (move-lane.mjs, apply-lane.mjs) has no model, turns or tokens to report. */
export function runSection(r) {
    const m = r.metrics || {}, t = m.tokens, served = (m.served || []).join(', ');
    const minutes = ((m.durationMs || 0) / 60000).toFixed(1);
    if (!t) return ['### Run', `Applied by code from the brief, with no model: run \`${r.id}\`, ${minutes} minutes including its tests.`, ''];
    return ['### Run', '| run | model | served | turns | minutes | tool errors | tokens in / cache read / out |', '| --- | --- | --- | --- | --- | --- | --- |',
        `| \`${r.id}\` | ${r.model} | ${served} | ${m.turns} | ${minutes} | ${m.toolErrors} | ${t.input} / ${t.cacheRead} / ${t.output} |`, '',
        `Authored by model: \`${served || r.model}\` (requested \`${r.model}\`).`, ''];
}
