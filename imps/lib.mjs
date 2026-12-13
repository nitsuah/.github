// The imps kit's shared helpers: brief parsing, run metrics, the pre-push gate and
// the RSI report. This file is only the public surface: each group lives in a sibling
// module and is re-exported here, so `import … from './lib.mjs'` keeps working.
// Add new code to the module it belongs to, not here. Tests are split the same way (node --test).
// A module with an explicit list also exports helpers its siblings share; those stay out of this surface.
export * from './claims.mjs';
export { formatMergedByAgentTrailer, mergedByAgentCommitBody } from './merge-attribution.mjs';
export * from './checkout.mjs';
export * from './router-config.mjs';
export * from './brief.mjs';
export * from './brief-comments.mjs';
export * from './run-summary.mjs';
export * from './gate.mjs';
export { inScopeChanged, outOfScopeTracked, checkRewrites, strayUntracked, dirtyBreakdown } from './git-paths.mjs';
export * from './guards/pr-guard.mjs';
export * from './attempts.mjs';
export * from './queue.mjs';
export * from './infra.mjs';
export * from './review-parse.mjs';
export * from './feedback.mjs';
export * from './report.mjs';
export * from './diagnostics.mjs';
export * from './sweep.mjs';
