#!/usr/bin/env node
// Does this checkout look like a real imps kit?
//   node imps/preflight.mjs        # exit 1 and say what is missing
//
// Separate from the rest because it must not import anything: the point is to
// run before a runtime that a truncated or stubbed checkout cannot support.
// A stub `dispatch.mjs` used to satisfy the hourly wrapper's existence check
// and produce exit-0 no-ops forever (#62).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

// Files a checkout must have before any run is meaningful.
const REQUIRED = ['dispatch.mjs', 'imp.mjs', 'runner.mjs', 'runner-ledger.mjs', 'runner-claude.mjs', 'lib.mjs', 'defaults.mjs', 'precheck.mjs', 'runtest.mjs', 'fix.mjs', 'fleet-stop.mjs', 'roles.mjs', 'PREAMBLE.md', 'STANDARD.md',
    // The modules lib.mjs re-exports: a checkout missing one of them is as unusable as one missing lib.mjs.
    'attempts.mjs', 'brief-comments.mjs', 'brief-cover.mjs', 'brief.mjs', 'checkout.mjs', 'diagnostics.mjs', 'feedback.mjs', 'gate.mjs', 'git-paths.mjs',
    'infra.mjs', 'guards/pr-guard.mjs', 'queue.mjs', 'report.mjs', 'review-parse.mjs', 'router-config.mjs', 'run-summary.mjs', 'sweep.mjs',
    // The modules dispatch.mjs is split into.
    'dispatch-ctx.mjs', 'dispatch-router.mjs', 'dispatch-github.mjs', 'dispatch-proc.mjs', 'dispatch-claims.mjs', 'dispatch-sweeps.mjs', 'dispatch-work.mjs', 'dispatch-lock.mjs', 'dispatch-pick.mjs',
    // The modules imp.mjs is split into.
    'imp-support.mjs', 'imp-worktree.mjs', 'imp-gate.mjs', 'imp-args.mjs'];

const missing = REQUIRED.filter((f) => !existsSync(join(HERE, f)));

// A stub is small; a real dispatch.mjs is thousands of bytes. Catches the exact
// file that fooled the wrapper, and any future placeholder of the same shape.
const thin = REQUIRED.map((f) => join(HERE, f))
    .filter((p) => existsSync(p) && p.endsWith('.mjs') && readFileSync(p, 'utf8').trim().length < 200);

if (missing.length || thin.length) {
    for (const f of missing) console.error(`!! missing ${join(HERE, f)}`);
    for (const f of thin) console.error(`!! ${f} is too small to be the real kit (stub or truncated)`);
    console.error('!! this checkout is not a usable imps kit — re-run setup.ps1/setup.sh with a fresh -RunnerPath');
    process.exit(1);
}

// A byte-order mark (Windows PowerShell 5.1, some editors) makes JSON.parse throw, and every reader then ignores the
// whole config: a worker without its `roles` runs every role. Every wrapper runs this first, so take the mark off here.
const config = join(process.env.IMPS_HOME || join(homedir(), '.imps'), 'config.json');
if (existsSync(config)) {
    const text = readFileSync(config, 'utf8');
    if (text.startsWith('\uFEFF')) writeFileSync(config, text.slice(1));
}
