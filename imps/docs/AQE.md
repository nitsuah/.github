# AQE — Autonomous Quality Engineering

AQE is an independent quality-evidence stage between implementation and merge eligibility. It is not another name for the implementer, reviewer, or GitHub merge gate.

## Why it exists

A syntactically valid PR and green CI can still miss the issue's acceptance criteria, add weak tests, or leave review findings unresolved. AQE makes proof of correctness explicit and independently inspectable.

## Contract

An AQE packet contains:
- The brief's acceptance criteria, each with a stable ID.
- A mapping from every criterion to passing evidence (focused test, CI check, static analysis, or documented manual verification). By default, a packet also needs at least one passing `test` or `check` evidence item with an inspectable artifact; set `testRequired: false` only when the change genuinely has no meaningful test or CI check.
- Required CI/check results and inspectable run/artifact references.
- Scope violations, if any.
- An independent reviewer identity and verdict.
- Risk classification and owner acknowledgement for high/unknown risk.

aqe-lib.mjs is the deterministic policy evaluator. It returns blocked, ready_with_warnings, or ready. It never merges, grants a GitHub approval, or overrides branch protection. mergeAuthority: false is an invariant.

## Pipeline placement

1. Brief lint: verify exact paths, bounded diff, focused test command, dependencies and acceptance criteria before dispatch.
2. Implementation: one imp, one issue, one worktree, one bounded PR.
3. Execution gate: run declared tests/lint in the isolated container; capture actual command, exit status and artifact references.
4. AQE: independently map every acceptance criterion to evidence; challenge test quality with negative, boundary, regression and failure-path cases; detect weakened assertions and untested behavior.
5. Reviewer(s): CodeRabbit, Bugbot and human review remain separate. AQE cannot approve its own packet.
6. Risk and merge gate: existing Risk Guard, trust policy, unresolved-thread checks and human approval remain authoritative.
7. Outcome learning: record AQE blockers and whether each finding was accepted, fixed, or rejected; feed recurring classes into briefs and harness tests.

## Autonomy boundaries

- AQE may create a bounded remediation brief or comment with evidence gaps.
- AQE may not change its own evidence, dismiss a fresh blocking review, widen allow scope, change risk labels, bypass a required check, or merge.
- High/unknown risk stays human-controlled.
- Infrastructure failures (router/model switch, Docker, shared-volume contention, GitHub API errors) are not code-quality failures and must not consume implementation retry budgets.
- A passing AQE result is necessary evidence, never sufficient merge authority.

## Initial rollout

Phase 1 is advisory: generate packets and run evaluateAqe against fixtures; do not block existing PRs. Compare AQE findings against accepted human review findings for at least 30 PRs. Measure precision, missed blockers, false positives, time-to-resolution and added latency.

Phase 2 may make the deterministic evidence contract required for low-risk imp PRs only after fixture coverage and calibration. Keep high/unknown risk on the existing owner path.

Phase 3 adds mutation testing and targeted property/fuzz tests where the repository supports them. Do not run expensive mutation suites indiscriminately on every small PR; select by risk and changed behavior.

## Tests

Run the policy tests with:

    node --test imps/aqe-lib.test.mjs

The evaluator also has a stdin JSON CLI. Exit 0 means either `ready` or `ready_with_warnings`; inspect the JSON `verdict` and `warnings` fields to distinguish them. Exit 2 means blocked, and 64 means malformed input:

    node imps/aqe.mjs < packet.json

The CLI is local and deterministic; it performs no network calls or writes.

AQE is not wired into dispatch or demonguard in this scaffold. That is intentional: first land and calibrate the evidence contract, then integrate one stage at a time behind a kill switch.
