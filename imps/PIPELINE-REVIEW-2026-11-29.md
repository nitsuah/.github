# Pipeline review, 2026-11-29

> Where the warlock, the imps, bugbot and the vuln train lose time. Numbers are from the whole ledger on one machine: `dispatch.jsonl`, 6,016 events from 2026-10-22 to 2026-11-29, and `runs.jsonl`, 573 runs. The status line's `slow` row (`bottleneck.mjs`) watches the same signals live.

## What the numbers say

| Signal | All time | Notes |
| --- | --- | --- |
| Runs that opened a PR | 196 of 573 (34%) | 184 merged |
| Yield when the paid nemotron-ultra route served the whole run | 53% (154 runs) | the route to keep |
| Yield on the `:free` route | 19% (48 runs) | |
| Yield when the served model changed part-way through a run | 0 to 13% (about 60 runs) | the same family, so the served-model audit passes it |
| `<synthetic>` (no model answered) | 0% (12 runs) | |
| Top gate reasons | `no commits` + `tests not run` 103, provider 503 88, `tests exit 1` 46 | the first pair is the imp ending without touching the repo |
| fire | 195 runs, 41 PRs (21%) | most repos turn half or more of their runs into PRs |
| bugbot | 355 reviews, 46 errors | 33 of the errors are the reviewer or judge not returning a JSON block |
| Cycles with something to pick (last 24 h) | 41 of 174 | on 2026-11-29, 1 of 35 |

## Gaps, worst first

1. **A mid-run model switch is graded as the imp's failure.** `auditServed` compares model *families*, so paid nemotron-ultra falling back to `:free` (or to another model, or to `<synthetic>`) part-way through still reads `match`. The gate then fails, the issue goes to `imp:failed`, and the brief looks bad when the provider was the problem. **Fix:** a run whose `servedCheck.models` has more than one distinct model, or any `<synthetic>`, ends as infra (retry, no `imp:failed`), like an `infra-fail`. Deterministic; about 60 runs would have been retried instead of failed. **In #460.**
2. **The queue starves while work exists.** The groomer only drafts briefs for issues labelled `imp:needs-brief` (5 open) or `imp:failed` (4). Issues with no `imp:*` label never enter the pipeline, so the warlock idles. **Fix:** have the groomer's selector also take unlabelled issues that match a narrow-work pattern (one file named, a failing test or exact error quoted, under the size cap), capped per repo, and label them `imp:needs-brief` itself.
3. **`no commits` + `tests not run` is the most common gate failure (113 runs).** 68 of them ended on the no-edit watchdog after about 21 turns spent reading without making an edit, 33 were mid-run model switches (gap 1), and 22 ran on the `:free` route. It is not the brief format: briefs with an exact path and symbol in "## The fix" passed 39% of the time, briefs with no such section 41%. **Fix:** give the imp a starting point it can act on in its first turns (the brief's first instruction opens the named file at the named function), and record which turn the first edit happened on, so the watchdog limit can be tuned from data instead of guessed.
   **Measured (2026-11-30):** the watchdog is not too tight. Over 525 transcripts, passing runs make their first edit by turn 4 (p50), 9 (p90) and 13 (p95), and only 1 of 213 after turn 20, so loosening it would recover almost nothing. Tightening it to 16 would lose 3.3% of passes to save about 540 turns on failing runs, which only pays while lanes are saturated, and they are supply-starved. `noEditTurns` stays at 20. Runs now record `metrics.firstEditTurn`, so the cutoff can be revisited from the ledger. The lever is the brief: directory-only briefs are rejected before a run (#480), and `ux-review` work is never picked (#476).
4. **fire yields 21%.** fire has the most `imp:failed` repeats and the longest briefs. **Fix:** cap fire briefs at one file, and send repeat failures to a Sonnet session after two failed runs (the PMO already does this by hand).
5. **bugbot logs "no json block" while holding a valid answer.** The judge already retries once asking for the block alone; the misses were answers with no fence whose reply quoted code with a brace (`{ok:true}`, `width={800}`), which the bare-object regex `[^{}]*` could not match. **Fix (in #462):** a string-aware brace-balanced extractor for the judge and the reviewer.
6. **Leftover temp files in `~/.imps`.** `runs.jsonl.<pid>.tmp` (1.1 MB, from 2026-11-27) and `model_quota.json.<pid>.tmp` are atomic-write leftovers from killed processes. Nothing reads them, but they mask a crash. **Fix (in #462):** `warlock.mjs` reports `<file>.<pid>.tmp` older than an hour.
7. **`label-cleanup-error` (14).** Label edits fail on issues that were transferred or closed. Harmless, but each one is noise in the event log. **Fix:** skip closed or moved issues before editing labels.

## The status line

The old status line packed every agent's counters and a run of ▪ marks into one row, so a busy day was hard to read. It now prints one row per agent in the same shape, a **you** row for everything that waits on the owner (from any agent), and a **slow** row naming the bottleneck. See README "Status line" and WARLOCK.md "Reading the status line".
