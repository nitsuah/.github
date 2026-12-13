# Imp failure study, 2026-12-01

> Where Imp runs break, from GitHub alone, and what to change. Data: every issue in `user:nitsuah` and `org:Nitsuah-Labs` updated 2026-11-17 → 12-01 with an Imp claim, brief or outcome comment (620 issues, 517 outcome comments). The 457 runs that reached a model are the denominator below. Austin's local ledger (`~/.imps/runs.jsonl`) has more (see PIPELINE-REVIEW-2026-11-29.md in this folder); this study uses only what GitHub shows, which is the point of finding 4.

## What the data says

| | Runs | Opened a PR |
| --- | --- | --- |
| All model runs | 457 | 181 (40%) |
| Paid nemotron-ultra served the whole run | 282 | 50% |
| `:free` route | 54 | 20% |
| Model changed part-way through | 69 | 14% |
| `<synthetic>` (no model answered) | 9 | 0% |

**Failure points** (276 failed runs):

1. **Testing, 46%.** The imp edited and committed, then the brief's test failed: `tests exit 1/2` (103), plus **`exit 217` (24)**, which is npm `ENOTEMPTY` on the shared `imp-nm-<repo>` volume, not the code. The 217 runs averaged 45 turns and 10 tool errors: the imp spent its budget trying to fix a race it could not see.
2. **Exploring, 41%.** No Edit/Write before the run stopped: 86 stopped at exactly 21 turns on the no-edit watchdog, 28 more ended with no commit some other way. Passing runs make their first edit by turn 4 (p50) and 9 (p90) (PIPELINE-REVIEW), so a run still reading at turn 10 is almost always lost.
3. **Router, 6–20%.** Mid-run model switch, `:free` fallback or `<synthetic>`: 15 gate failures name a served-model mismatch, and switched runs pass 14% of the time. #460 and #485 already retry these as infra.

**What predicts failure** (paid-ultra single-model runs only, so the model is held constant):

| Brief feature | PR rate with | without |
| --- | --- | --- |
| `allow:` names a directory | 14% | 54% |
| `test:` runs a whole suite, build or Playwright | 26% | 57% |
| `maxLines` > 150 (vs ≤ 80) | 28% | 74% |
| "The fix" names a file in backticks | 63% | 36% |
| "The fix" has a `~~~` code snippet | 79% | 44% |
| Visual / showcase work | 30% | 54% |

Counting the four that `brieflint` can check (exact files, focused test, `maxLines` ≤ 150, a named file or snippet), the PR rate is **14% / 30% / 54% / 77%** with 1 / 2 / 3 / 4 of them (29 / 79 / 72 / 98 runs). This is in-sample, and the features overlap (big fire briefs tend to have all four problems), so treat it as a strong correlation, not a causal effect. Still, the same model goes from roughly 1 PR in 7 to 3 in 4 on brief shape alone, which supports Austin's read: **the model is not the main limit; how the work is framed and how failure is handled is.** Tool-error count does not predict failure (0 errors: 37%, 5+: 38%).

**What the logs can't show.** The GitHub comment for a failed run was `N turns, M tool errors, served X` plus gate reasons. **0 of 105 no-commit failures and 0 of 24 exit-217 failures had any diagnostic**, and 57 of 127 test failures did. Nothing on GitHub says which file the imp was reading when it stalled, whether it ever opened the brief's file, or whether it ran the test. #486 fixes this: every failure comment now names the phase and carries an `<!-- imp-run {...} -->` record.

## What others do (2025–2026)

- **Bound exploration and say how much budget is left.** Most successes land within about 25 rounds, and failures have a long tail of "extended but futile exploration" ([Empirical Study on Failures in Automated Issue Solving, 2025](https://arxiv.org/abs/2509.13941)). Telling the agent "you have X turns left" after each tool result raised solve rates and cut cost ([More with Less: turn-control strategies, 2025](https://arxiv.org/pdf/2510.16786)), and a budget tracker improved accuracy across tool budgets ([Budget-Aware Tool Use, 2025](https://arxiv.org/abs/2511.17006)). → a mid-run "make the edit now" nudge at half the no-edit budget (#488).
- **Localize, then repair, then validate, with the human or pipeline doing localization.** Agentless's fixed pipeline fails mostly in localization; agentic tools fail mostly in iteration and validation ([same study](https://arxiv.org/abs/2509.13941); [Agentless](https://arxiv.org/abs/2407.01489)). Our briefs already localize. The data says to finish the job: exact files, the function, a snippet, and one focused test.
- **Edit guardrails and concise feedback.** SWE-agent's linter-on-edit and short, informative observations were worth +3 and +6–8 points ([SWE-agent ACI](https://arxiv.org/abs/2405.15793)). For us that means the test feedback should name the failure (exit-code hints, the ENOTEMPTY retry), not dump logs.
- **Trajectory anti-patterns are detectable.** Repeated identical reads or searches, edits with no test, and backtracking mark failed runs ([Thought-Action-Result trajectories, 2025](https://arxiv.org/abs/2506.18824); [Graphectory, 2025](https://arxiv.org/html/2512.02393v1)). The repeat-failure guard covers tool errors. The next step is repeated `Read` of the same path.
- **Distilled experience beats raw history.** Reusing *abstracted* lessons from past successful and failed repairs helps; raw trajectories help much less, and irrelevant retrieval can hurt ([SWE-Exp, 2025](https://arxiv.org/html/2507.23361v2); [hierarchical trajectory abstraction, 2026](https://arxiv.org/html/2607.29658)). That argues for per-repo `imps/memory` lessons and a "passing brief for this repo" example, not pasting old transcripts.
- **AGENTS.md doesn't reliably raise success** (no significant gain, +20% cost) but can cut runtime ([ETH, 2026](https://arxiv.org/abs/2602.11988); [efficiency study, 2026](https://arxiv.org/html/2601.20404)). Keep repo memory short and specific.
- **Context condensation** holds accuracy while halving per-turn cost on long runs ([OpenHands condenser, 2025](https://www.openhands.dev/blog/openhands-context-condensensation-for-more-efficient-ai-agents)). This matters little at our 20–60 turns. The CLI trim already removes most of the overhead.
- **Nemotron specifically is harness-sensitive.** Nemotron 3.5 Super scores 71% on SWE-bench Verified under OpenHands but 54% under Claude Code before mid-training (58% after), and NVIDIA says to report the harness with every agentic result ([Nemotron 3.5 report, 2026](https://arxiv.org/html/2610.38095); [NVIDIA eval notes](https://docs.nvidia.com/nemotron/latest/nemotron/super35/evaluate.html); [Nemotron with agentic tools](https://docs.nvidia.com/nemotron/latest/usage-cookbook/Nemotron-3-Super/OpenScaffoldingResources/README.html)). We run it through Claude Code, its weakest harness. A bash-only loop like [mini-swe-agent](https://www.swebench.com/post-250820-mini-roulette.html) is a cheap A/B on the same briefs. That is a YOKAI experiment, not a kit change.

## Changes, ranked

1. **Capture the failure point** on every failed run: phase, last tools, first-edit turn, runtest calls, diff size. → #486.
2. **Remove the exit-217 race:** wait until no container holds the `imp-nm-*` volume before each test/lint step, retry a remaining 217 once, and name it in the diagnostic. → #486.
3. **Score briefs at lint time** on the four measured features. This is advice, never a problem. → #487 (`brieflint` `~` lines, `briefScore`).
4. **Mid-run edit nudge plus a turn-budget reminder** at half the no-edit budget. → #488 (needs `IMPS_REPEAT_FAILURE_GUARD=1` on YOKAI, #489).
5. **Check the explore finding against YOKAI's transcripts:** did stalled runs ever open the brief's file? → #489.
6. **A/B a bash-only harness** (mini-swe-agent or OpenHands) on 20 replayed briefs. → #489, YOKAI only.
