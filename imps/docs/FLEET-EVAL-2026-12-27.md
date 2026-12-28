# Fleet evaluation, 2026-12-27

What the imps did well and badly, measured from `runs.jsonl`, the run transcripts and the loop logs of the first machine.
Model: `MAX`, served by `nemotron-3-nano-omni-30b` in every metered run. The transcripts stay on that machine
(`handoff.ps1` does not copy `runs/`), so these numbers are the baseline to measure against.

## Runs (first model run per dispatch; fix rounds excluded)

| Since 12-24 | |
|---|---|
| Runs | 145 |
| Passed the gate | 49 (34%) |
| Stopped by the 15-minute limit | 75 (52%) |
| Of those, last test run red / never ran tests / last green | 66 / 6 / 3 |
| Time waiting on the model / running tests / other tools | 81% / 18% / 1% |

- Passing runs are short: median 245 s and 12 turns. Failing ones: 900 s and 18 turns, 42 s a turn against 26.
- Since 12-20, 2213 model minutes were spent and 321 of them were in runs that passed.
- Gate failures since 12-20: tests red 112, no commit 26, tests not run 26, lint 13, out of scope 8, diff size 6.
- Since 12-20, 28 issues ran once, 30 twice and 38 three times or more.

## Where the time and turns go

| Cause | Measure |
|---|---|
| Think cap | 787 of 3577 requests capped (22%) since 12-25. A capped reply costs about 43 s, any other about 9 s (least squares over 126 runs), so capped replies are roughly half of model time |
| Think cap and passing | runs with at most 2 caps passed 23 of 34; with 7 or more, 9 of 53. Harder work thinks more, so this is not proof of cause |
| Failed Edits | 37 of 78 in the 12 runs from 12-27 17:00 (23 text not found, 10 no change) |
| Tests run again with nothing changed | 26 calls in those 12 runs |
| Whole-file Write that would drop code | refused 63 times in 18 runs since 12-20 |
| Test command spelled another way, refused | 18 runs since 12-24 (fixed with this report) |

## The rest of the loop (since 12-20)

| Part | Finding |
|---|---|
| Review bot | 52 replies with no readable verdict; 37 of them were cut off at the length limit, mostly on 12-26 |
| Review auto-fix | 41 of 45 attempts failed, most as `empty patch`; only 200 characters of the reply are kept, so the reason cannot be read back |
| Dispatcher | 316 cycles skipped because the last one was still running; `bugbot.mjs` (142) and `fix.mjs` (124) are the slow steps |
| Feeder | 14 tasks filed against 987 skips; 34 model calls ended in a timeout, an error or no text |
| Self-improvement (`rsi.mjs`) | files issues by gate reason ("tests exit N"), which is a symptom; they sit at `imp:needs-brief` |
| Measurement | tokens are recorded as 0; `fleet.mjs` lives in `~/.imps/bin`, outside the kit |

## What works

- Small, exact briefs. A brief that carries the code needs no model at all.
- The guards: whole-file rewrites and denied commands are stopped, not landed.
- The merge sweep: 147 merges, and it held PRs with red checks or open threads.

## Order of work

1. Shorten the time lost to capped replies (measure a lower cap against the current 1500).
2. Stop re-running a brief that has timed out twice; re-brief it.
3. Keep the whole rejected auto-fix reply, then fix what it shows.
4. Move the dispatcher's slow steps out of the dispatch cycle.
5. Put the measurements in the kit so every machine reports the same numbers.
