# imps/ layout plan (phase 2)

Status: plan only. Phase 1 (this change) moved the reference and history docs into `imps/docs/` and wrote this file. Nothing here moves code yet.

## Why

`imps/` is one flat directory: about 126 modules, 123 test files, the prompt files, the contract docs and the install scripts. Finding the code for one area means reading a 280-entry listing, and an imp that has to name `allow:` paths cannot tell which neighbours belong together. The goal is one folder per area, tests next to their modules, and no change to anything that runs today.

## Phase 1 result (done)

| Location | Files |
| --- | --- |
| `imps/` (read at runtime, stay put) | `STANDARD.md` (read by `check-defaults.mjs`, named by `preflight.mjs`), `PREAMBLE.md` (runner, `preflight.mjs`), `FIX.md` (`fix.mjs`), `REVIEW.md` (`review.mjs`), `BUGBOT.md`, `BUGBOT-FIX.md`, `BUGBOT-FIX-DIFF.md` (`bugbot.mjs`), `README.md` (`check-defaults.mjs`, `watch.test.mjs`) |
| `imps/` (nothing loads them, kept for now) | `WARLOCK.md`, `RISK-GUARD.md`: open briefs list them in `allow:` (#675 and #676 for `WARLOCK.md`, #618 for `RISK-GUARD.md`). Move both into `docs/` once those briefs merge or are closed. |
| `imps/docs/` | `AQE.md`, `MCP-FS.md`, `NO-CI-VALIDATION.md`, `TOKEN-ECONOMIZER.md`, `LAYOUT.md` |
| `imps/docs/archive/` | `FAILURE-STUDY-2026-12-01.md`, `OWNED-REPO-AUDIT-2026-11-03.md`, `PIPELINE-REVIEW-2026-11-29.md`, `FRICTION.md` (a log, and its own header says nothing reads it) |

## Target layout

Folders follow the prefixes that already exist. A module moves with its `*.test.mjs`.

| Folder | Modules (current names) |
| --- | --- |
| `bugbot/` | `bugbot`, `bugbot-autofix`, `bugbot-ctx`, `bugbot-diff`, `bugbot-findings`, `bugbot-lib`, `bugbot-marks`, `bugbot-pr`, `bugbot-threads`, `bugbot-unjam`, plus what #735, #736 and #737 add (`risk-scan`, `bugbot-risk`); candidates to confirm in that PR: `coderabbit`, `edit-blocks` |
| `dispatch/` | `dispatch`, `dispatch-claims`, `dispatch-ctx`, `dispatch-github`, `dispatch-proc`, `dispatch-router`, `dispatch-sweeps`, `dispatch-work`; candidates: `queue`, `queue-discovery`, `claims`, `heartbeat`, `rate-gate`, `sweep` |
| `feed/` | `feed`, `feed-epic`, `feed-lib`, `feed-slice`, `feed-tasks`, `feed-trigger` |
| `groom/` | `groom`, `groom-det`, `groom-lib`, `groom-normalize`, `groom-profile`, `groom-promote`, `groom-select` |
| `felguard/` | `felguard`, `felguard-lib`, `felguard-rsi` |
| `guards/` | `ci-guard`, `ci-guard-check`, `bash-guard`, `write-guard`, `syntax-guard`, `import-check`, `rewrite-note`, `pr-guard`, `size-ratchet` (and `size-guard.test`, `size-baseline.json`), `guard-pins`, `demonguard` |
| `runner/` | `runner`, `imp-support`, `imp-worktree`, `runtest-log`, `runtest-memo`, `run-summary`, `stall`, `circuit`, `checkout`, `precheck`, `router-config`, `router-switch-park`, `switch-recover`, `served-model`, `model-pin`, `attempts`, `review-attempts`, `review-parse`, `fix-salvage`, `fix-symbols` (final list settled in that PR) |
| `rsi/` | `rsi`, `rsi-lib` (and `tune`, `telemetry` if they only serve RSI) |
| `trial/` | `model-trial`, `model-trial-grade`, `model-trial-tasks` |
| `prompts/` | the runtime-loaded `.md` files: `PREAMBLE.md`, `FIX.md`, `REVIEW.md`, `BUGBOT.md`, `BUGBOT-FIX.md`, `BUGBOT-FIX-DIFF.md`, and `BUGBOT-RISK.md` once #736 lands |
| `install/` | `setup.ps1`, `setup.sh`, `update.ps1`, `update.sh`, `uninstall.ps1`, `uninstall.sh`, `doctor.ps1`, `router-env.ps1` |
| `docs/` | reference notes (phase 1) |

Stays at the `imps/` root for good: `lib.mjs` (the re-export hub), `defaults.mjs`, `locks.mjs`, `gh-cache.mjs`, `git-paths.mjs` and the other small shared helpers, `STANDARD.md`, `README.md`, `memory/`, `fixtures/`. `defaults.mjs` has to stay put because `gate.mjs` names `imps/defaults.mjs` by exact path in its path-deny list; if it ever moves, the rule and its test move in the same PR.

## Rule: stable entry points stay at the root as shims

Things outside the module graph call these files by path, and none of those callers can be updated in lock step with a merge:

| Entry point | Called by |
| --- | --- |
| `dispatch.mjs` | the `imps-dispatch` hourly task (`hourly.cmd` or `hourly.sh`, written by `setup.ps1` / `setup.sh`: `node imps\dispatch.mjs`), the `imps-label-watch` wrapper, user commands and `--dry-run` runs |
| `preflight.mjs` | the same wrappers, which run it before `dispatch.mjs` |
| `groom.mjs` | the `imps-groom` task wrapper |
| `statusline.mjs` | the Claude status line command (`claude/settings.base.json`: `node "{{KIT}}/imps/statusline.mjs"`, also in each machine's `settings.json`) |
| `imp.mjs`, `gate.mjs`, `review.mjs`, `fix.mjs`, `bugbot.mjs`, `runtest.mjs` | the `imp` skill, `dispatch-proc.mjs`, `fix.mjs` and `imp.mjs` (spawned by sibling path) |
| `pmo.mjs` | the `pmo-loop` skill |
| `ci-guard.mjs`, `ci-guard-check.mjs` | `.github/workflows/risk-guard.yml` and `risk-guard-app.yml` (`node .risk-guard-kit/imps/...`), which consumer repos pin by SHA |
| `warlock.mjs`, `check-defaults.mjs`, `size-ratchet.mjs`, `stats.mjs`, `rsi.mjs`, `watch.mjs`, `throughput.mjs`, `felguard.mjs`, `feed.mjs`, `demonguard.mjs`, `groom-det.mjs`, `lockfile-lane.mjs`, `heartbeat.mjs` | user commands in `README.md` and `STANDARD.md`, CI (`check-defaults.mjs`), and `dispatch.mjs`, which spawns them by name |
| `model-trial.mjs` | user command in `README.md` (a new machine) |
| `setup.ps1`, `setup.sh`, `update.ps1`, `update.sh`, `uninstall.ps1`, `uninstall.sh`, `doctor.ps1` | install commands people already typed and documented (`pwsh -File imps/setup.ps1`) |

Shim shape, one line each:

- Library modules others import: `export * from './bugbot/bugbot-lib.mjs';`
- Scripts that do their work at import time (`dispatch.mjs`, `imp.mjs`, `fix.mjs`, `bugbot.mjs`, `groom.mjs`, `preflight.mjs`): `import './dispatch/dispatch.mjs';`
- Scripts guarded by `process.argv[1] === fileURLToPath(import.meta.url)` (for example `statusline.mjs`, `pmo.mjs`, `size-ratchet.mjs`, `ci-guard.mjs`, `felguard.mjs`): a plain re-export would silently do nothing, because the target sees the shim as `argv[1]`. Export a `main()` from the target and make the shim `import { main } from './x/y.mjs'; main();`, or change the guard to accept either path. Decide per file in the move PR.
- PowerShell and shell scripts: `& (Join-Path $PSScriptRoot 'install/setup.ps1') @args` followed by `exit $LASTEXITCODE` (a backslash is not a path separator for `pwsh` on Linux or macOS, and without the exit line a failing target still makes `pwsh -File shim.ps1` exit 0) and `exec "$(dirname "$0")/install/setup.sh" "$@"`. `setup.ps1` dot-sources `router-env.ps1` through `$PSScriptRoot`, so that file moves with it.
- The wrapper bodies that `setup.ps1` and `setup.sh` write must not change: `warlock.mjs` flags a wrapper that drifts from the generated text, and a machine only picks up a new body when someone reruns setup.

A new `entrypoints.test.mjs` pins this: for every shim in the table it asserts the file is at most three lines, its target exists, and it passes the syntax check for its language (`node --check` for `.mjs`, `bash -n` for `.sh`, PowerShell's parser via `[System.Management.Automation.Language.Parser]::ParseFile` for `.ps1`; `node --check` rejects the last two). It runs one cheap invocation per `.mjs` entry point (`--help` or `--dry-run`) to prove the shim still executes the target. The install scripts are only syntax-checked, never run: `uninstall.sh` ignores `--dry-run` and would remove the cron entries and wrappers on the machine running the test. Any test that executes them must use a throwaway `HOME` and a stubbed `crontab`/`schtasks` on `PATH`.

Modules that find a sibling by `join(HERE, 'x.mjs')` (`dispatch-proc.mjs`, `fix.mjs`, `imp.mjs`, `bugbot.mjs` reading its prompts) keep working through the shims, but prompt loading should switch to a small `kit-paths.mjs` at the root (`KIT_DIR`, `PROMPTS_DIR`) so a moved module never counts `..` segments.

## Move order

One area per PR, smallest blast radius first. Every PR is a pure move: `git mv`, import path rewrites, shims, and the list updates below. No behaviour change, no refactor.

| # | PR | Why here |
| --- | --- | --- |
| 0 | CI globs and shared test helpers (done) | Prerequisite, see "Alongside every move". Edits `.github/workflows/imps-ci.yml`, which the gate denies to imps, so an owner PR. Done in this PR: `imps-ci.yml` finds tests and modules with `find imps` (skipping `node_modules`, `fixtures`, `memory`); `kit-files.mjs` (`kitFiles()`, `KIT_DIR`) is the shared walk, used by `kit.test.mjs`, `checks.test.mjs`, `undef-check.mjs` and its test, `ps1-encoding.test.mjs` and `runtest-path.test.mjs`, each asserting its root-level set is still scanned; `isKitTest` matches `imps/<sub>/x.test.mjs`. `size-ratchet.mjs` scans git-tracked paths, not the directory, so it needed no change. The `kit.test.mjs` import regex (item 3) now follows `../x.mjs` and `./sub/x.mjs`; done in #747. |
| 1 | `feed/` | Leaf area. Only `dispatch.mjs` spawns `feed.mjs`. |
| 2 | `groom/` | Leaf apart from the `imps-groom` task, covered by the `groom.mjs` shim. Done in #747: `groom.mjs` is an import shim, `groom-det.mjs` a `main()` shim, and `entrypoints.test.mjs` is created here. |
| 3 | `felguard/` | Three modules. `felguard-rsi.mjs` names kit paths in generated briefs, so its tables are updated in the same PR. |
| 4 | `rsi/` | Small, but `rsi-lib.mjs` also names kit paths in generated briefs (none of them named rsi files). Done in #749 (stacked on #747): `rsi.mjs` is an import shim; `telemetry` and `tune` stay at the root, since `imp.mjs` and `imp-support.mjs` import `telemetry`. |
| 5 | `guards/` | `ci-guard*.mjs` stay reachable at the root for the pinned workflows. `guard-pins.mjs` reads workflow files, not these paths; `dispatch.mjs` imports `guardPinsDue` from it and spawns it weekly with `--apply`. Done in #750 (stacked on #749): shims for `ci-guard`, `ci-guard-check`, `size-ratchet` and `demonguard` (each exports `main()`); `size-baseline.json` moved with `size-ratchet`, which now defaults its root to `../..` and reads `imps/guards/size-baseline.json`; `bash-guard` reaches `runtest.mjs` one level up. No shim for `bash-guard`, `write-guard`, `pr-guard` or `guard-pins`. |
| 6 | `install/` | No module imports, but every shim must work from a cold `pwsh` and `sh`. Check `ps1-encoding.test.mjs` still scans the moved files. Done in #752 (stacked on #750): all eight scripts and `setup.test.mjs` moved; seven shims; `doctor.ps1` and `setup.sh` reach the root modules one level up. The `.ps1` shim shape changed, see below. `install/uninstall.ps1` does not parse on main (`"$RunnerPath:"` needs `${RunnerPath}:`); the shim test lists it as a known parse error. |
| 7 | `dispatch/` | The largest import surface, but a single owner; do it when no `dispatch*.mjs` briefs are open. |
| 8 | `runner/` | Same, plus `HERE`-relative prompt reads in `runner.mjs`. |
| 9 | `prompts/` (`PREAMBLE`, `FIX`, `REVIEW`) | Updates `runner.mjs`, `fix.mjs`, `review.mjs`, `preflight.mjs` (required-file list), `runtest-path.test.mjs`, `gate.test.mjs` and the kit paths named in `felguard-rsi.mjs` / `rsi-lib.mjs`. Wait until no open brief names these files in `allow:`. |
| 10 | `bugbot/` plus the `BUGBOT*.md` prompts | Gated, see below. |
| 11 | `WARLOCK.md`, `RISK-GUARD.md` into `docs/` | After #675, #676 and #618 are merged or closed. |

### The `bugbot/` gate

These open imp briefs add or edit files in this area, with `allow:` lists naming the current flat paths:

| Brief | `allow:` |
| --- | --- |
| #724 | `imps/bugbot-findings.mjs`, `imps/bugbot-lib.test.mjs` |
| #725 | `imps/bugbot-autofix.mjs`, `imps/bugbot.mjs`, `imps/bugbot-lib.test.mjs` |
| #735 | `imps/risk-scan.mjs`, `imps/risk-scan.test.mjs` |
| #736 | `imps/BUGBOT-RISK.md`, `imps/bugbot-risk.mjs`, `imps/bugbot-risk.test.mjs` |
| #737 | `imps/bugbot-unjam.mjs`, `imps/bugbot.mjs`, `imps/bugbot-pr.mjs`, `imps/unjam.test.mjs` |

The `bugbot/` PR does not start until all five are merged or closed. After a move, `allow:` paths that name the old location fail the gate, and `brieflint` reports them as missing paths. The same check applies to every earlier PR.

Before opening any move PR, list the open briefs that name the area:

```sh
gh issue list -R nitsuah/.github --state open --limit 200 --json number,labels,body,comments \
  --jq '.[] | select(([.body]+[.comments[].body])|join("\n")|test("imps/(bugbot|feed|groom)")) | "\(.number) \([.labels[].name]|join(","))"'
```

(swap the alternation for the area being moved). Any open brief that matches either merges first or is rewritten to the new paths in the same sitting.

## Alongside every move

These are the places a flat layout is assumed. Each one has to change in the PR that breaks it, or it fails quietly because a moved file just drops out of a scan.

1. **Test discovery in CI.** `.github/workflows/imps-ci.yml` runs `node --test imps/*.test.mjs` and `for f in imps/*.mjs`. Neither reaches subfolders. Change to `node --test "imps/**/*.test.mjs"` (Node 22 expands the quoted glob) and `find imps -name '*.mjs' -print0 | xargs -0 -n1 node --check`. Do this once, in PR 0. The `paths:` filters are already `imps/**`.
2. **Tests that scan the directory with `readdirSync(HERE)`.** `kit.test.mjs` (import/export resolution), `checks.test.mjs` (the scan for forbidden merge calls), `undef-check.test.mjs` (`scanDir` and `node --check`), `ps1-encoding.test.mjs` (every `.ps1`) and `runtest-path.test.mjs` (the prompt and `memory/` files). Add one shared `kitFiles()` helper that walks subfolders and have each test use it, with an assertion that the scanned count did not drop. Without it a moved module is no longer checked and the suite stays green.
3. **`kit.test.mjs` import resolution.** Its `exported()` helper matches only `from './name.mjs'`. Extend the regex and the resolver to `../x/name.mjs` and `./sub/name.mjs`, including `export * from` chains.
4. **`size-baseline.json` and `size-ratchet.mjs`.** Baseline keys are repo-root paths (`imps/foo.mjs`). The file is empty today (`"files": {}`), so no keys need renaming; if an entry exists when a move happens, rename the key in the same PR or `staleBaseline` reports it and the guard fails the new path. The gate's ratchet reads each changed path at base and head (`git show base:path`), so a moved file looks new (`before` is null). A moved file over 800 lines would be flagged "split first"; none is over 800 today (largest: `runner.mjs`, 753), but re-check at move time, and teach `changedSizes` to follow renames (`git diff -M`) if any file is close.
5. **Path patterns in code.** `groom-profile.mjs` `isKitTest` is `^imps/[\w.-]+\.test\.mjs$` and only matches root-level tests; widen it to allow subfolders in the first PR that moves a test, with a test case. `gate.mjs` keeps `^imps\/defaults\.mjs$` (see above). Re-run `grep -rn "imps/" imps/*.mjs` for hard-coded paths at the start of each PR.
6. **Generated briefs and prompts that name kit files.** `felguard-rsi.mjs` and `rsi-lib.mjs` hold `allow:` strings such as `imps/PREAMBLE.md, imps/FIX.md, imps/fix.mjs`, and `rsi-lib.test.mjs`, `felguard-rsi.test.mjs`, `gate.test.mjs` and `edit-blocks.test.mjs` name or read these files. Update the strings and tests for the files being moved. Prompt files that mention paths (`PREAMBLE.md`, `memory/README.md`) are updated in the same PR.
7. **Required-file lists.** `preflight.mjs` `REQUIRED` names files that must exist in a runner checkout; list the real target of a moved file (and keep the shim name only if it is an entry point), or a stub checkout would pass. `warlock.mjs` checks that `imps/dispatch.mjs` exists, which the root shim satisfies; grep it and `doctor.ps1` for other file names each time.
8. **Docs.** `README.md` and `STANDARD.md` use `imps/<file>` paths in commands and links; update with the move. `skills/imp/SKILL.md` and the other skills name the root entry points only, which is why those stay.
9. **Runner checkouts.** Runners reset to `origin/main` every cycle, so the first cycle after a merge runs the new layout. That is why the shims, not a coordinated rollout, carry compatibility: a machine on the old `hourly.cmd` must keep working with no setup rerun.
10. **Verification for each PR.** The same commands CI runs (`node --test`, `node imps/check-defaults.mjs`, the syntax loop), plus `node imps/warlock.mjs` and a `--dry-run` of `dispatch.mjs` against a scratch `IMPS_HOME`, plus the new `entrypoints.test.mjs`.

## Not in scope

Splitting large modules, renaming exports, changing `lib.mjs` re-exports, or removing any entry point. Those are separate changes. The only code edits in these PRs are import specifiers, shims, path strings and the helper changes listed above.
