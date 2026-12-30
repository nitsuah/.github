# Imps

Imps are headless `claude -p` workers, run through 9router, that each take **one GitHub issue to one small PR**. Install and recover with [`setup.ps1`](./setup.ps1) (see [`README.md`](./README.md)). Every default that used to drift between docs and code lives in [`defaults.mjs`](./defaults.mjs) — run `node imps/check-defaults.mjs` to keep this file honest. The long-term home is `motor-pool/docs/IMPS-PLAN.md`.

## Flow

```
brief.md ──► imp.mjs run ──► worktree + claude -p (clean env, 9router) ──► local commits
                                                                              │
              imp.mjs gate ◄──────────────────────────────────────────────────┘
              (declared test/lint commands, diff size, scope, deny paths, trailer)
                  │ pass                       │ fail
                  ▼                            ▼
              imp.mjs pr  → PR labelled `imp`          ledger → rsi.mjs / next RSI pass
                  │
              review.mjs → (earned trust + every check green) → squash merge
                           else leave open for a human / fix.mjs
```

## A brief

Front matter, then the issue-specific body. `PREAMBLE.md` is prepended to every brief.

```markdown
---
repo: fire
issue: 166
test: docker run --rm -v {wt}://app -v imp-nm-fire://app/node_modules -w //app node:22 sh -c "npm ci --no-audit --no-fund && npx vitest run --config config/vitest.config.ts"
format: docker run --rm -v {wt}://app -v imp-nm-fire://app/node_modules -w //app node:22 npx eslint --config config/eslint.config.mjs --fix app/lib
lint: docker run --rm -v {wt}://app -v imp-nm-fire://app/node_modules -w //app node:22 npx eslint --config config/eslint.config.mjs app/lib
maxLines: 60
allow: app/lib/
---

`test:` and `lint:` must be `docker` commands; a test that points at a new file needs `--passWithNoTests` (vitest) or `--no-error-on-unmatched-pattern` (eslint), and only a NEW brief comment resets the attempt cap (edits do not).

## Issue nitsuah/fire#166
<the problem, where it is, what done looks like, and repo facts the imp would otherwise burn turns discovering>
```

**Changelog exclusion:** `CHANGELOG.md` and all release-note files are forbidden in every imp diff. Never include them in `allow:` or ask an imp to add release notes; the owner handles release notes after merge.

**Required front matter:** `repo` and `issue` **must** be present in the YAML front matter and must exactly match the target repository slug and issue number. The dispatcher validates this before any imp run starts; on mismatch it logs `invalid-brief`, relabels the issue `imp:failed`, and posts a correction comment. It does not create a ledger run/claim or increment the issue attempt count.

Front matter values are parsed from the brief. The effective gate cap is `max(brief.maxLines, DEFAULTS.maxLines)` (180) plus any explicit fix-round slack: a brief cap below 180 is floored to 180, a higher cap is honored, and a non-numeric cap fails closed. `maxLines` counts the imp-authored added+deleted lines (runner formatting excluded) outside test files. Test files (`tests/`, `tests_playwright/`, `e2e/`, `*.test.*`, `*.spec.*`) have their own cap, `maxTestLines`, which defaults to twice the effective `maxLines`; a brief that asks for several test scenarios no longer fails on size (vhs#169). A `maxTestLines` value below twice the effective code cap is ignored (the floor applies). `repo:` may be the bare repo name or a full `Owner/name` slug. A bare name matches the target repository's basename regardless of owner; when a full slug is supplied, its owner must match the target. For the default owner (`nitsuah`), both `fire` and `nitsuah/fire` are accepted. For a repo under another configured owner (`owners` in `~/.imps/config.json`), prefer the full `Owner/name` slug (e.g. `Nitsuah-Labs/nitsuah-io`); the queue, locks and ledger still use the full owner/name identity, and its checkout is `IMPS_CODE/Owner__name` (or `IMPS_CODE/name` when that clone's origin is the same slug). `allow` is the path prefixes the diff may touch. `{wt}` becomes the worktree path. The gate executes `test:` and `lint:` literally as shell commands in the worktree (`spawnSync` with `gateShell()`); it does **not** add a Docker wrapper. Prefer the repository's native focused command (for example, `npm test -- <focused-file>`) when the runner toolchain is available. Include `docker run` explicitly only when the brief requires a containerized toolchain; then use the canonical single-slash container paths: `-v {wt}:/app -v imp-nm-<repo>:/app/node_modules -w /app` (omit the named volume when no Node install is needed). This keeps Linux installs out of a Windows worktree; keep the container target and working directory exactly `/app`. A shell exit 127 is the command-not-found class: verify the exact executable and capture stderr rather than treating it as an assertion failure. The gate runs the declared test/lint commands itself; the imp's own "tests pass" claim is never trusted. Before choosing `npm ci` or `npm run` commands, verify that the target workdir contains `package.json` and that each named script exists; for Node-native repos without a manifest, use the documented `node` commands rather than generic npm scripts. Front-matter values are taken verbatim; inline `#` comments are unsupported.

## The queue and the hourly dispatcher

GitHub issues are the queue; labels are the state.

| Label | Set by | Meaning |
| --- | --- | --- |
| `imp:ready` | owner, or `groom.mjs` every 3 h when a draft passes `groom/groom-promote.mjs` (the daily Opus triage was retired 2026-10-30) | A valid current brief is present, declared dependencies are closed/merged, and no known issue-level gate blocks it; eligible for dispatcher selection (global caps may still defer) |
| `imp:working` | dispatcher | An imp is on it now |
| `imp:pr` | dispatcher | An imp PR is open (the issue comment links it) |
| `imp:failed` | dispatcher | Gate failed; reasons are commented. It needs a new brief or a human |
| `imp:needs-human` | fix.mjs | Open PR needs a human (max fix rounds, conflict, or gate fail on fix) |

Before applying `imp:ready`, verify the current default-branch code/tests, canonical brief metadata and executable commands, exact allowlist/diff cap, dependencies, active claims/open PRs, and known repo cooldown or human/visual/production gates. The dispatcher parses the raw front-matter `depends:` value with `parseDepends` (not a YAML parser): start each comma item with a reference such as `#318` or `vigil#12`; do not quote the value or put prose before the first reference (`depends: "fire#444"` will not parse). If a note is needed, append it after a semicolon (`depends: #444; must merge before dispatch`); the parser stops at the semicolon. Prose such as `part 2 of #439` is not a dependency. Leave blocked issues unlabelled so the queue count represents genuinely dispatchable work.

**The brief** is an issue comment whose first line is `<!-- imp-brief -->`, followed by the brief (front matter + body, optionally in a ```` ```markdown ```` fence). The newest such comment wins. Writing it on the issue keeps every brief reviewable, and the dispatcher needs no local state.

**`dispatch.mjs`** runs hourly with no LLM of its own:
1. It skips the cycle if the previous one is still running (`dispatch.lock` &lt; 3h), or if 9router doesn't answer a probe for `MAX` (or the machine's `model`, README "Add a worker machine"). **Overflow:** once the running cycle has held the lock for `overflowAfterMs` (4 min), a tick starts one pick-only cycle instead (`dispatch-overflow.lock`). If the last one found nothing to run under 9 minutes ago, the tick sweeps PRs instead. It skips steps 2 and 6 and all housekeeping, and never picks a repo the other cycle lists as `busy` in its lock, so same-repo imps still never overlap. A single slow run used to hold every tick for hours (2026-11-19: 2.5 h of skipped ticks). Kill switch: `IMPS_OVERFLOW=0`. A cycle that picks nothing still runs RSI and the heartbeat (it used to exit first, so an idle machine never beat).
2. It sweeps open `imp` PRs with `fix.mjs` first (skip `imp:needs-human`). The fix sweep and bugbot, and the tail sweep, run in a detached `dispatch.mjs --sweep full|tail` process that takes only the sweep lock (`dispatch-sweeper.mjs`, output in `~/.imps/sweep.log`), so a long review or fix round does not hold up picking; demonguard moves with them and runs after the fix sweep, so it never merges a PR a fix round is writing (the cycle and sweep ticks alike run it only while holding the sweep lock); no automatic merge (`mergePr`) or felguard dead-PR close happens in a repo a sweep's fix round holds (`fix-lock.mjs`); the lane count is read once per cycle, so a fix round that starts after it can put one job over the machine's limit; a sweep holding a repo counts as one lane. A fleet or local stop applies to it too. Kill switch: `IMPS_SWEEP_DETACHED=0` or `"sweepDetached": false` runs them inside the cycle, which is also the default under a systemd service (it would kill the child) unless `IMPS_SWEEP_DETACHED=1`.
3. It picks up to `--max 5` `imp:ready` issues: **at most `--per-repo 6` per repo (counting its open imp PRs)**, and never past `--wip 12` open imp PRs in total. Review + CI are the bottleneck, so the dispatcher stops when the pile is full.
4. It prefers **quiet repos** (no open human PRs, no commit in the last 6 h). Within a repo, `bot:review` issues (already diagnosed) go before bugs, then oldest first.
5. It runs `--concurrency 4` repos at once by default (fewer on a small or full machine), floating up to what the machine carries (`capacity.mjs`: one lane per 3 GB of memory and 2 threads, 2 to 14; `concurrency + concurrencyBurst` when config sets them) when more repos are queued and under 15% of the last hour's runs were infra failures (one extra lane at 15–30%, none above; `floatConcurrency`; config `concurrency`/`concurrencyBurst`, or `--concurrency N` to pin it) through `imp.mjs run → gate → pr` (same-repo imps stay sequential so `imp-nm-<repo>` volumes don't race), then relabels and comments the result on the issue. **Infra, not the issue's fault:** a run that ended on a router API error before doing anything, or a run that failed the gate after the router switched model part-way through (two distinct served models, or a `<synthetic>` error turn next to a real one; `modelSwitched`), goes back to `imp:ready` without counting as an attempt or toward a repo cooldown. After `INFRA_RETRY_CAP` such runs in 6 hours the issue goes to `imp:failed` with a note, unless the error is a rate limit (429): then it stays `imp:ready`, gets one note, and the dispatcher skips it (`infra-cooldown` event) while `infraCooling` is true. Switched runs passed the gate 0–13% of the time against 53% on a steady route (`docs/archive/PIPELINE-REVIEW-2026-11-29.md`, in #458).
6. Optional `--rsi` (or `IMPS_RSI=1`) runs `rsi.mjs` after the cycle.

Each cycle appends to `~/.imps/dispatch.jsonl`. `node imps/dispatch.mjs --dry-run` prints the picks and changes nothing.

## Install, update, recover

**Default locations** (no personal paths committed):

| What | Windows default | Unix default | Env override |
| --- | --- | --- | --- |
| Kit checkout (runner; code only) | `%LOCALAPPDATA%\imps-runner` | `~/.local/share/imps-runner` | `IMPS_RUNNER` / `IMPS_KIT_PATH` |
| Durable state | `%USERPROFILE%\.imps` | `~/.imps` | `IMPS_HOME` |
| Repo checkouts / worktrees | `%USERPROFILE%\code` | `~/code` | `IMPS_CODE` |
| Kit self-work clone | `%USERPROFILE%\code\.github` | `~/code/.github` | under `IMPS_CODE` / `defaults.kitFolder` |

```powershell
pwsh -File imps/setup.ps1                          # doctor + runner + CODE/.github + hourly + label-watch
pwsh -File imps/setup.ps1 -RunnerPath 'D:\imps-runner' -SkipLabelWatch
pwsh -File imps/update.ps1                         # git fetch/reset runner only
pwsh -File imps/uninstall.ps1                      # tasks gone; state kept
pwsh -File imps/doctor.ps1
```

`setup` is idempotent: re-running repairs the runner checkout, ensures `IMPS_CODE/.github` exists (fetch only — no hard reset on that clone), and re-registers tasks without clobbering locks, logs, stats, ledger, or `config.json`. Bash twins: `setup.sh` / `update.sh` / `uninstall.sh`.

**Scheduling (Windows).** Task `imps-dispatch` runs `~/.imps/hourly.cmd` hourly at :07 via `conhost.exe --headless`. The wrapper resets the **runner** checkout to `origin/main` so **only merged kit code runs unattended**, then `node imps/dispatch.mjs`. Logs: `~/.imps/hourly.log`. Task `imps-label-watch` is **on by default** (every 5 minutes, same entrypoint; the lock prevents overlap) — a cheap stand-in for a webhook on new `imp:ready` labels. Kill: `-SkipLabelWatch`, `IMPS_LABEL_WATCH=0`, or `config.json` → `"labelWatch": false`.

**Kit self-work loop.** `nitsuah/.github` is a first-class target under `IMPS_CODE/.github`. When an imp or RSI improves the kit (ledger failures, gate rejections, prompt weaknesses), it works in its **own separate git worktree** of that clone — never the detached `imps-runner` checkout and never the main `CODE/.github` working tree — then opens a normal PR under the same gate and auto-merge rules. After merge, `update.ps1` / the hourly reset pulls `main` into the runner so the next cycle runs the improved kit. Goal: each run makes the next one better.

**Triage stays with the hypervisor (and RSI).** Opus can still brief by hand; `rsi.mjs` may also file capped `imp:ready` issues from ledger/journey signals. The hourly loop never calls a paid model.

## Limits (so an unattended day stays boring)

Source of truth: `defaults.mjs`. `node imps/check-defaults.mjs` fails if this table drifts.

| Limit | Value | Where |
| --- | --- | --- |
| Turn cap per model run | imp 60 (0 disables; `maxTurns` in config), fix round the same, reviewer 25 (it is told to answer by ~18) | `runClaude({ maxTurns })` |
| Wall clock per run | imp 15 min (`defaults.runMinutes`), fix 20, review 12 | `--minutes` |
| Overflow cycle | after the main cycle has held the lock 4 min (`defaults.overflowAfterMs`), one pick-only cycle on repos it isn't touching. A repo is free again as soon as its own lane ends, and both cycles together run at most `concurrency` + `concurrencyBurst` imps (each always gets one lane). Locks are created exclusively and released only by their owner; each cycle publishes its busy repos (imps and fix rounds) and its unstarted picks, which count against the other cycle's daily cap. Run ids carry the repo (`imp_<time>_<issue>_<repo>`). Lock updates are atomic (temp file + rename); the protocol is `locks.mjs` | `config.json` `overflowAfterMs`, `IMPS_OVERFLOW=0` |
| Imps per cycle | at least 5, up to 6 per repo, lanes sized to the machine (same-repo imps run in sequence) | `dispatch.mjs --max/--per-repo/--concurrency` |
| Open imp PRs | 12 in total, 6 per repo, counting `imp:working` issues on any machine | `--wip`, `--per-repo`, `pickIssues` |
| Imp runs per 24 h / `--daily-cap` | 100 (`dailyCap` in `~/.imps/config.json` overrides); fleet-wide between machines with heartbeats on | `loopBudget`, `fleet-caps.mjs` |
| Repo cooldown | 24 h (`defaults.cooldownMs`; `cooldownMs` in `~/.imps/config.json` overrides, 0 turns it off) after two straight gate failures in a repo | `loopBudget` |
| Attempts per issue | 2 failed/killed runs without a PR (since the latest brief), then `imp:needs-human` + one comment | `defaults.maxIssueFailures`, `issueFailures` |
| No-edit fail-fast | 20 tool calls with no Edit/Write, run ends `no-edit-timeout` | `defaults.noEditTurns`, `config.json` `noEditTurns`, `IMPS_NO_EDIT_TURNS` |
| Fix rounds per PR | 2, then `imp:needs-human` | `fix.mjs --max-rounds` |
| Auto-merge earned trust | 3 clean merges/repo (`max(ledger, GitHub seed)`) | `defaults.autoMergeTrust`, `checks.mjs` |
| Label-watch poll | every 5 min (default on) | `defaults.labelWatchDefault`, `IMPS_LABEL_WATCH=0` |
| RSI issues per day | 3 | `defaults.rsiDailyIssueCap` |

Each cycle logs `runsLast24h` and `cooldown`. A cooldown means the briefs for that repo need a look before more model time goes there.

## Risk controls

Code decides these from the changed paths. No model's verdict lowers a class, and a failed lookup counts as high.

| Class | Paths (`riskClass` in `gate.mjs`) |
| --- | --- |
| `high` | auth, session, OAuth/OIDC, token, JWT, crypto, secret and CSP words in a source path; payments, billing, Plaid, Stripe; `next.config.*`, `middleware.*`, headers files; migrations, `*.sql`, `schema.prisma`; `.github/workflows/` and actions; Dockerfile and compose; wrangler, Netlify, Vercel and Cloudflare config, `_headers`, `_redirects`; `.env*`; `CODEOWNERS`; anything under `security/`; a lockfile change with no manifest change |
| `medium` | any other non-test source. Also Markdown that instructs an agent (`CLAUDE.md`, `AGENTS.md`, `SKILL.md`, `PREAMBLE.md`, `REVIEW.md`, `BUGBOT.md`, `FIX.md`), manifests, `requirements*.txt`, `.mdx`, `.svg` |
| `low` | only tests, docs, CHANGELOG and TASKS. The word and headers-file rules skip these; the path rules (workflows, `security/`, Dockerfile and the like) do not |

A brief's `risk:` front matter raises the class and never lowers it; an unknown value is `high`.

| Control | Rule | Enforced by |
| --- | --- | --- |
| Record | the class is stored as `risk` on the run row (a later gate never lowers it) and the PR is labelled `risk:<class>`; demonguard and fix rounds re-apply it | `imp.mjs gate` / `pr`, `fix.mjs`, `demonguard.mjs` |
| Named high paths | the gate fails a high-risk path unless `allow:` has that exact path, or a prefix that is itself sensitive (`src/auth/`, not `src/`). Commits only a human pushed are exempt, as for scope | `gate` |
| Auto-merge | only `risk:low`, on top of the review, green-check and earned-trust rules. A missing class fails closed | `mayAutoMerge`, `assessPr` |
| Merging `medium` | green CI, no open thread and a full-scope bugbot `approve` on the head commit. `comment` is not enough, including a verdict cleared by answering its threads: that PR needs a new commit and review, or a person. One exception to needing a new commit: a direct `comment` whose every finding was accepted as a pushback may be reviewed once more with `review --force` (§ Bugbot, forced re-review), and only an `approve` from that review satisfies this row | `bugbot.mjs merge-check` |
| Merging `high` | never automatic. Labelled `imp:needs-human` when it opens, and by demonguard while CodeRabbit and bugbot have not both approved the head. Only a person removes the label, since other failures set it too. Even with both approvals `merge-check` also needs `risk-ack`, last added by the owner | `imp.mjs pr`, `demonguard.mjs`, `merge-check` |
| Acknowledgement | a fix round removes `risk-ack` before it pushes, and pushes nothing if that fails | `fix.mjs` |
| CI: CHANGELOG | a PR that changes a non-docs file (tests included) without adding or modifying the current root `CHANGELOG.md` or `docs/CHANGELOG.md` fails, unless labelled `no-changelog`; other paths, renamed-away paths and deleted files do not qualify | dedicated App check `Nitsuah Risk Guard` via `risk-guard-app.yml` → `ci-guard.mjs` |
| CI: high risk | a PR that is `risk:high`, by label or by its paths, fails without an owner's `risk-ack` | dedicated App check `Nitsuah Risk Guard` via `risk-guard-app.yml` → `ci-guard.mjs` |

**Adopting the CI guard:** copy `repo-health/templates/risk-guard.yml` to the repo's `.github/workflows/` and pin it to a full `nitsuah/.github` commit SHA. The local caller uses `pull_request_target` for opened, synchronize, reopened, edited, labeled, and unlabeled events. It always runs the trusted Actions guard. The App-backed check is **opt-in**: setting repository variable `RISK_GUARD_APP_CLIENT_ID` enables the App job; that repository must also have secret `RISK_GUARD_APP_PRIVATE_KEY` and the App installed. Without the variable, the App job is skipped and the ordinary Actions guard still runs, so repositories without the App are not blocked by a missing check.

For opted-in repositories, require **Nitsuah Risk Guard** from the **Nitsuah Risk Guard GitHub App** in branch protection and remove the Actions check from the required list. The App workflow reads PR metadata with the read-only Actions token and creates/completes the App-backed check using an installation token scoped to the current repo and `checks: write`. The check is bound to the PR head SHA, so a same-named Actions job cannot satisfy it. The fallback Actions check remains spoofable; repositories that need the stronger security boundary must opt in and require the App identity. The App must be installed on the target owner account. The workflow only references the private-key secret; it never reads or modifies it. The authorized owner login is `nitsuah`, including for `Nitsuah-Labs` repositories. Setup, permissions, and migration are documented in [RISK-GUARD.md](./RISK-GUARD.md).

Label changes automatically rerun the caller, so an owner-added `risk-ack` and `no-changelog` label are re-evaluated without an empty commit. The shared reusable workflows check out only the pinned kit and never check out PR-head code. A configured Client ID without a working App installation/private key fails the App job closed.

**Bootstrap exception:** the first PR that introduces or migrates the caller cannot run that new base-branch caller until it is merged. Merge that adoption PR through the existing protections with ordinary owner review and the current owner-ack process; then verify the App-backed check on a new PR before removing the old Actions check from branch protection.
**No automatic path merges** a PR labelled `security-review`, `needs-human`, `imp:failed`, `hold` or `do-not-merge`, or one where anyone's latest review requests changes (`mergePr`). `mergePr` also never merges a fork PR, or one whose origin it cannot read: a person merges it. The merge sweep also leaves fork PRs and `risk:high` PRs without `risk-ack` to a person. A lookup that fails, or more threads than one page, waits; it is never read as clean. `merge-check` refuses the same labels and a person's change request.

**Every merge by a person or session runs `node imps/bugbot.mjs merge-check <owner/repo#n>` first.** The two automatic paths (`imp.mjs pr`, demonguard) merge only `risk:low` imp PRs, under their own rules above. It exits 0 only when the review gate (§ Bugbot) and the table above both pass. It prints the head SHA: merge in the same command, with `--match-head-commit <sha>`, and never with `--auto`. The head binding catches a new commit, not a label or review changed in the seconds between; only branch protection can close that gap. An `imp:needs-human` PR is skipped by the fix sweep and demonguard, so a high-risk one is finished by hand.

## Guardrails

- **No visual work.** The dispatcher never picks an issue labelled `ux-review` (promo spots, screenshots, layout judgement), whoever briefs it or re-adds `imp:ready`. It moves the issue to `imp:needs-human` with one `<!-- imp-visual -->` note. No test verifies that work, so those runs only ended at the no-edit watchdog.
- **Clean environment.** The imp gets PATH and the 9router URL and key, nothing else. No Claude session tokens, no GitHub token.
- **No push.** The worktree's push URL is `no_push`, set in that worktree's own config (`push-lock.mjs`), so the main checkout can still push. Only `imp.mjs pr` / `fix.mjs` push, and only after the gate passes.
- **Tool allowlist.** Read, Edit, Write, Glob, Grep, limited `git …`, and `node …/runtest.mjs` only. No raw `docker run` / host npm for the model (the **gate** runs the brief's Docker test/lint). No `gh` in the sandbox.
- **Formatting is the runner's job.** If the brief has `format:`, the gate runs it first and commits any change as a separate `style: … (imp runner)` commit. The model never spends turns on whitespace.
- **Gate.** Tests and `lint:` exit 0 (usually in Docker via the brief), at least one commit, every *imp* commit has the trailer, no uncommitted leftovers, the diff is within the effective cap (brief caps below the 180-line default are floored to 180; higher caps are honored; fix-round slack is explicit; malformed caps fail closed), every path the imp's own commits touched is under `allow` (a fix round does not count paths changed only by a human commit pushed to the PR branch, such as a CHANGELOG line added for merge; fire#527), and no `.github/`, `.env*`, secrets or lockfiles. A PR whose diff is over 100 lines and touches no test file is never auto-merged (`bigUntestedDiff`): the larger cap is paired with a stricter merge rule. Kit self-work still denies `.github/workflows/` and secrets inside the `.github` repo itself.
  The gate also rejects unresolved conflict markers (`<<<<<<< `, exactly seven `=` with optional trailing whitespace, and `>>>>>>> `) that appear in **added** diff lines; it emits one deterministic reason per affected path.
  It scans added hunk lines only (not file headers, context, or deletions) and normalizes `a/` / `b/` prefixes plus Git C-style quoted paths (named/octal escapes) to repo-relative paths, decoding the collected bytes as UTF-8 once.
  `+++` / `---` file headers are recognized only outside hunks; added header-like content inside a hunk remains content, and `\ No newline at end of file` does not end the active hunk. Marker-like text in removed/context lines or ordinary source strings is ignored.
- **Dependency/lockfile sync.** For any dependency PR or task that changes a manifest (`package.json`, `pyproject.toml`, etc.) or a lockfile, run the repository's declared package manager's clean/frozen install before tests (`npm ci`; `bun install --frozen-lockfile`; `pnpm install --frozen-lockfile`; `yarn install --immutable`). Keep matching manifests and lockfiles synchronized; a manifest-only bump is not ready, and no check run is not validation. The Imp gate denies common lockfiles by exact name (see `DENY` in `imps/gate.mjs`); do not bypass it or create an `imp:ready` brief that requires one. Route dependency updates to Dependabot/maintainer until a narrow lockfile exception is explicitly approved.
  - **Nothing to run is not two failures.** If the imp left edits uncommitted and made no commit, the gate reports one reason, `edits left uncommitted` — not `no commits` plus `tests not run`. One cause, one RSI issue.
  - **Runner commit first (#256).** When the worktree is dirty, the runner first stages the changed paths inside `allow:` that the gate does not deny and makes one `imp: work for #N (runner commit)` commit with the imp trailer, so a model that stops with edits in the tree (Nemotron) no longer ends as `commit-recovery-failed`. It counts only if the tree is clean afterwards; otherwise the model recovery below still runs. Recorded as `commitRecovery.method: runner`. Kill switch: `IMPS_RUNNER_COMMIT=0`.
  - **One-shot commit recovery.** If the worktree is dirty when the gate begins, the runner issues one bounded commit-only prompt (read/status/diff/add/commit/log; no Edit/Write, tests, or push). It may stage only allowlisted paths and must include the required trailer. The runner verifies a new non-empty HEAD commit and clean `git status --porcelain` before the normal formatter/test/lint/scope/deny/size/trailer gates run. Recovery is protected by an atomic per-run claim (10-minute stale lease); a concurrent gate exits as `commit-recovery-in-progress` without starting another prompt. If recovery fails, the ledger records `commit-recovery-failed`, the dispatcher retries `imp:working` removal up to three times and writes a failure marker that prevents stale-claim requeue until a newer claim exists, and the outcome is excluded from issue-attempt and repo-cooldown accounting. No concurrent prompt is issued; a stale claim may be reclaimed only after its lease expires.
  - **Guardrails are denied paths.** `imps/defaults.mjs`, any `imps-config.yml`/`.yaml`, any `CODEOWNERS` and everything under `.github/` (workflows included) are refused by the gate, so an imp cannot widen the limits it is judged by. A brief with no `allow:` cannot touch `imps/` at all; kit self-work briefs name the `imps/` files they may change in `allow:` (`defaults.mjs` stays denied regardless).
  - **A bug fix must change code.** The dispatcher tags briefs for `bug`-labelled issues with `kind: bug`; for those the gate fails a diff made only of docs, TASKS/CHANGELOG/README or images (`no code change …`).
  - **Parent/epic issues are tracking-only.** Mark parent bodies with `<!-- imp-epic -->`; dispatch the smallest actionable child instead. A child PR closes only its child issue with `Fixes #child`; if it references the parent, use `Refs #parent`. Never use `Fixes #parent` unless every child and the parent's end-to-end/manual acceptance is complete; keep the parent open until then. After every child PR merge, verify the child's Done when against current default-branch code and focused tests/E2E; if any criterion or review finding was deferred, reopen the child for tracking or create a focused residual child and update the parent checklist before counting it complete.
  - **One PR per issue.** `prGuard` (run before claiming and again before pushing) refuses a closed issue, an open `imp/<n>-*` PR, a merged `imp/<n>-*` PR, or a merged PR whose body has the kit's own `Fixes #n` line. The sweep closes any open imp PR whose issue a merged imp PR already fixed and records `outcome: closed-duplicate`.
- **Guardrail values are human-only.** The gate denies `imps/defaults.mjs` and any `imps-config.yml`, so an imp can never raise its own limits (stash#311).
  - **No merge without a bound head.** `mergeReady` requires the checks to be green *and* GitHub's `headRefOid` to equal the commit the runner pushed — a push between the poll and the merge leaves the PR open.
- **Review + merge.** Imp PRs open labelled `imp`, saying `Fixes #n`. `review.mjs` posts a read-only COMMENT and a recomputed verdict. Auto-merge runs only for `risk:low` (§ Risk controls), and only when (1) verdict is `approve`, (2) **every** check from `gh pr checks` is finished and green for two stable polls (required *and* optional — never `gh pr merge --auto`, which ignores non-required reds; see stash#305), (3) the repo has **earned trust**: `max(ledger clean merges, GitHub-seeded count of past merged imp PRs that passed checks and were not reverted)`. Seed query errors fail closed. Otherwise the PR stays open for `fix.mjs` / a human. Kill switch: `IMPS_AUTO_MERGE=0`.

- **Workflow approval is a human gate, not a check result.** If a check is `action_required` / waiting for approval and the run has **zero jobs**, do not classify it as pending, running, or green; do not repeatedly rerun it or merge. Record the exact PR head and run, then request maintainer approval/re-run. After approval, verify the resulting required checks complete successfully on that exact head. If approval is withheld, leave the PR open.

## What gets measured

`imp.mjs` writes one ledger row per run to `~/.imps/runs.jsonl`, and the full transcript to `~/.imps/runs/<id>.jsonl`.

| Field | Why it matters |
| --- | --- |
| `briefHash` | Ties every outcome to an exact prompt version (preamble + brief) |
| `model`, `metrics.served`, `metrics.modelSwitches` | What was asked for vs. what 9router served. A run served by a fallback model, or that switched model mid-run, isn't evidence about the prompt |
| `servedCheck` | Post-run audit of every served model against `expectedModelFamilies` (#256): `{ok, verdict, models, unexpected}`. The CLI's `<synthetic>` placeholder (its own `API Error` turns) is ignored, so a run with only that is `unknown-served` (#421). An out-of-list model fails the gate (`served model mismatch: …`) and prints the same line to stderr; with no expectation configured nothing is judged |
| `metrics.turns`, `durationMs`, `turnMs.{median,max}` | Effort and stalls |
| `metrics.tools`, `toolErrors`, `errorKinds`, `denials` | Where the imp fights its tools (edit-miss, denied, command-failed …) |
| `metrics.tokens.{input,cacheRead,cacheWrite,output}`, `costEstimateUsd` | Token cost. The USD figure is the CLI's list-price estimate, not what 9router actually charged |
| `metrics.end` | success / error_max_budget_usd / error_max_turns / killed-timeout |
| `gate.{pass,reasons,lines,files}` | The deterministic verdict |
| `pr`, `outcome`, `review` | Did it merge, and how much review churn did it take |
| `notes[]` | Human or Opus observations (`imp.mjs note`) |

## RSI

Two layers:

### Automated (`rsi.mjs`)

Bounded, gated self-improvement. Reads the ledger, `dispatch.jsonl`, and open `bot:journey` / `bot:review` issues; files at most `rsiDailyIssueCap` `imp:ready` issues per day (with briefs) against the kit or the product repo. Dedupes by title/key. Never proposes touching `.github/workflows/` or secrets. Journeys that are pure stale baselines are skipped (human/runner work).

```bash
node imps/rsi.mjs --dry-run
node imps/dispatch.mjs --rsi          # or IMPS_RSI=1 on the hourly tick
```

With `"rsi": true` in `~/.imps/config.json` the dispatcher also runs it once a UTC day at the end of a cycle (`rsiDue`). Before 2026-11-19 nothing read that setting, so RSI never ran on the hourly loop.

Sources, in order: recurring gate-failure signatures, **one issue per cause** (`rsi/cause.mjs`, from the run's transcript: a `run-signature.mjs` name, the repeated tool error, refused command or failed Edit, else the gate's failing line; runs with no cause, or one seen under `rsiMinRecurrence` times, share the reason's issue), with two example run ids, and their failing lines only with `IMPS_COMMENT_OUTPUT=1` for a public repo; **repos where imps keep failing** (at least 4 recent runs and under 35% merged, from `memory.mjs strugglingRepos`), whose brief asks for `imps/memory/<repo>.md`; fix rounds escalating to needs-human; journey/review findings.

**Kill switch:** `IMPS_RSI=0` or `~/.imps/config.json` → `{"rsi": false}`.

### Guard pins (#650)

`guards/guard-pins.mjs` lists consumer repos whose `risk-guard*.yml` pin trails kit main by more than 20 commits. The `guard-pins` workflow runs it weekly (report only, to the job summary; it uses `IMPS_GITHUB_TOKEN` if set, else `github.token`, and skips repos it cannot read). Bump PRs (`--apply`) come from the dispatcher on the runner: once per 7 days at the end of a cycle, using that machine's `gh` login (stamp `~/.imps/guard-pins.stamp`, `guard-pins` event in `dispatch.jsonl`). **Kill switch:** `IMPS_GUARD_PINS=0` or `~/.imps/config.json` → `{"guardPins": false}`.

### Manual (hypervisor)

After every few runs, and weekly once imps are routine:

1. `node imps/imp.mjs report` / `node imps/stats.mjs` print the tables.
2. Each recurring failure becomes **one line** under "Lessons from earlier runs" in `PREAMBLE.md`, or one gate rule in `gate.mjs`. Each lesson line cites the run ids it came from.
3. That change goes in its own PR (or an RSI-filed imp). Because the brief hash changes, the next runs show whether it helped.
4. Delete a lesson once ~10 runs pass without hitting that failure. The preamble stays short.

### Token review (hypervisor)

The paid-model daily pass is the one cost we control, so review it on the same cadence as the runs above (weekly, or after ~10 triage logs):

1. Read the `usage-start` / `usage-end` lines and the `tool calls ~n` totals in `stash/agent/logs/imps-triage.log`. Which sections spent the most?
2. For each, ask in order: can a **deterministic script** do it (like `precheck.mjs`, which skips the model on quiet days)? If not, can a **free 9router model** do it (summaries, label checks, dedupe by error signature, templated briefs)? Only judgment calls (a brief for a new kind of bug, a conflict, an oversight call) stay on the paid model.
3. Move one thing per review: write it as a kit script with a test, in its own PR, and delete that step from the triage prompt. Log the saving (calls or % of the 5-hour limit) next to the change.
4. Add the next candidate to the 'Known gaps' list below so it isn't forgotten. Current candidates: auto-bump `maxLines` on `diff N > M` gate failures, brief lint at post time, dedupe journey issues with the same error signature, replace the 5-min label-watch poll with a webhook on `imp:ready`.


Don't draw conclusions from runs served by a fallback model; note them and rerun on the intended model.

## Stash (and other thin wrappers)

Repos such as `nitsuah/stash` may call this kit through:

- `scripts/imp-run.ps1` → `node <kit>/imps/imp.mjs …`
- `scripts/imp-add-trailer.ps1`
- `.github/imps-config.yml` (`kit_path` left empty in git)
- `.github/imps-path.txt` (docs) / local `.imps/kit-path.txt`

**Contract this PR expects from stash (no wrapper CLI change if already portable):**

1. Resolve kit path as: `IMPS_KIT_PATH` → `<repo>/.imps/kit-path.txt` → config `kit_path`.
2. Point that path at the **detached runner** from `setup.ps1` (not a path inside the stash worktree).
3. Do not commit machine-specific paths. After setup, copy `~/.imps/kit-path.txt` into the repo's ignored `.imps/kit-path.txt` or set `IMPS_KIT_PATH` in the user environment / Task Scheduler.
4. Optional `vault_prompt` in `imps-config.yml` is exported by `imp-run.ps1` as `IMPS_VAULT_PROMPT`. The kit honors it via `resolveVaultPrompt()` (report / RSI footers / doctor) without injecting the playbook into worker prompts.
5. Diff caps come from each brief's `maxLines` / `defaults.mjs` — stash does not drive the kit gate with a repo-level `max_diff_lines` key.

## Review

After the dispatcher opens a PR, **`review.mjs`** runs one read-only pass through 9router in the imp's worktree and posts the result as a single GitHub **COMMENT** review. It never posts a GitHub APPROVE event and never merges by itself — `imp.mjs pr` owns the merge decision.

- **Inputs:** the brief (first, labelled as the scope), the issue (as background), and the diff (capped at 60 KB; the reviewer can Read the rest). Where the issue body and the brief disagree, the brief wins: issue bodies often hold an older brief, and vhs#192 was blocked for following its corrected one (2026-11-19).
- **Order (cheapest first):** one tool-less completion (`--mode chat`, the default). If it has no JSON block, one more completion with 16k output tokens and an "only the block" ask. Only then one read-only agent session (25 turns). If that also ends without the block, its notes go to one tool-less completion that only writes the verdict. The second 25-turn agent session is gone: on vhs#181 both sessions explored the same files and ran out of turns (2026-11-19).
- **Tools:** Read, Grep, Glob, plus the read-only git commands Claude Code allows by default. Edit and Write are denied, and so are PowerShell, web access and subagents (`runner.mjs` ALWAYS_DENY). Running tests or builds is denied.
- **Prompt:** `REVIEW.md`, maintained by RSI like `PREAMBLE.md`. It has required steps (read around each hunk, Grep every changed identifier, check TASKS.md) and severities, and it ends in a JSON block.
- **Verdict:** recomputed by the runner from the findings (`parseReview`): any blocker or major means `request_changes`, anything above nit means `comment`, otherwise `approve`. A model that says "approve" next to a blocker can't wave a PR through.
- **Ledger:** `review` on the run row holds the verdict, the model's own verdict, counts by severity, the findings, turns, minutes, tokens, served models and the posted URL. `imp.mjs report` shows it as `approve (0B/0M/0m)`.

Run it by hand with `node imps/review.mjs <run-id> [--dry-run]`.

**What it's for, and what it isn't** (first evals, 2026-10-22):

| PR | Result |
| --- | --- |
| fire#230, first prompt | 40 turns, 10 denied command attempts; one valid minor finding (TASKS.md not ticked; that was the brief's `allow:` scope) |
| fire#230, after the "you can't run commands" line | 5 turns, 0.8 min, 0 errors; approve, and it missed that TASKS.md finding. That's why the required steps were added |
| vigil#320 replayed at the imp's commit | **missed the `tsc` error CI caught**, and approved |

So the reviewer judges *meaning*: does it fix the issue, does it break callers, is the test real. Anything a tool can check (types, lint, tests, baselines) belongs in the gate. Measure the reviewer over time by comparing its findings with what CI, CodeRabbit and you later find on the same PRs.

## Fix rounds

**`fix.mjs <run-id> [--dry-run]`** answers review feedback and red CI on an imp's open PR with a 9router imp, so routine comments don't need the paid hypervisor.

1. **Collect, with no model:** unresolved review threads, new human comments, the imp reviewer's blocker/major findings, and failing checks (with a log excerpt).
2. **Filter the noise** (`feedbackItems`, tested): bot summaries, "review skipped" and rate-limit notices, deploy previews and Netlify's deploy checks, confirmations, and anything carrying an `<!-- imp-` marker (our own replies) never become items. **No items means no model runs.**
3. **Clear a stale CodeRabbit block:** if CodeRabbit's old `CHANGES_REQUESTED` is the only blocker, CI is green and every thread is resolved, post `@coderabbitai approve` once (`shouldAskCodeRabbitApprove`).
4. **Otherwise the imp decides each item** using `FIX.md`: **fix** (small and in scope), **pushback** (wrong, with evidence), or **skip** (right but out of scope; make it its own issue). It works in the PR's own worktree, fast-forwarded to the PR branch first. Then the gate runs again with `--slack 30` extra lines. Only the imp's own commits need the imp trailer, so a fix pushed by a human or the hypervisor doesn't fail it.
5. **Gate passes:** push to the PR branch, reply on every thread (`<!-- imp-fix -->`), and resolve the fixed and skipped threads. Pushback threads stay open for the reviewer to answer (bugbot answers its own; see § Bugbot). **Gate fails:** reset the worktree, label `imp:needs-human`, and comment the reasons.
6. **After 2 rounds, or on a merge conflict:** label `imp:needs-human` and do nothing else.

Every round is appended to the run's `fixes[]` in the ledger: items, decisions with replies, gate result, turns, tokens and served model. **That's the training data for 9router's comment judgment.** The hypervisor reads the decisions, overrides any it disagrees with (by replying on the thread), and turns recurring misjudgements into `FIX.md` lines, the same RSI loop as `PREAMBLE.md` and `REVIEW.md`.

First live round (vigil#320, 2026-10-22): one CodeRabbit finding (the priority regex matched `P20` as P2). The imp decided **fix**: a 2-line regex change, 7 turns, 1.4 min, one model. The gate passed, it pushed `a8659a1`, replied, and resolved the thread. The first attempt was voided by a runner bug (the trailer check on a hypervisor commit), fixed in the same PR.

**The hourly dispatcher sweeps open imp PRs before it picks new issues** (approved by the owner 2026-10-22). It runs `fix.mjs` on each open `imp` PR that isn't labelled `imp:needs-human`. Pushes go only to the imp's own PR branch; there are 2 rounds at most; a conflict or a failed gate means `imp:needs-human`. A clean PR costs only `gh` calls, and each result is logged as a `fix-sweep` event in `dispatch.jsonl`. The hypervisor still gets Auto-fix events, and can override a decision or run `fix.mjs` by hand.

## Brief checklist (from CI misses)

- **Removing or moving an element:** check whether CSS selects it by position (`:first-child`, `:nth-child`, `:last-child`) and which tests and journeys assert it; put those files in `allow:` and say how they change (fire#482: deleting the first banner block shifted every `nth-child` rule and hid Annual Income).
- **Imports:** name the imports the new code needs and confirm each package is already a dependency (motor-pool#150 imported `yaml`, which the repo cannot resolve).
- **Base test and lint:** the brief's `test:` must pass on the unchanged base except for the behaviour the issue changes, and its `lint:` must exit 0 on the unchanged base and cover only files in `allow:` (a lint failure in a file the imp may not touch cannot be fixed; motor-pool#168, motor-pool#150, darkmoon#497). A test or lint that already fails cannot gate the fix.
- **Final newline:** the runner now adds a missing final newline to every file the imp changed, in its formatter commit (`eol.mjs`), since repos with pre-commit's end-of-file-fixer failed CI on it (motor-pool#205, #213).
- **TypeScript repos:** include `tsc --noEmit` in the brief's `test:`. vitest doesn't type-check, so vigil#320 passed the gate and then failed CI's `test` and `docker-smoke`. Always write it in the brief. As a backstop, `loadBrief` adds it to `lint:`, or to `test:` if `lint:` can't take it (`repo-checks.mjs`). That only works when the repo has a root `tsconfig.json` and a `typescript` dependency, `allow:` can include `.ts` files, the command is a docker `sh -c "..."` that installs the repo's packages, and the brief is not `mode: script`. For the same command shape with a plain eslint `lint:`, the `format:` step also runs Prettier on the allowed files that a repo-wide `format:check` covers. Where the repo's `lint` script is `eslint .`, every allowed script file is linted, including the new test (fire#798 and #799 failed CI on theirs). A `ruff check` lint never edits (`--no-fix`) and covers only the named files in `allow:`; the `ruff check --fix` format step it gets touches only those. Checks that only one repo's CI runs (gcp's pylint, bb-mcp's doc coverage and complexity) are listed in `REPO_CI` and added too; add a row there when an imp PR fails CI on a check its gate never ran. Why: farm-3j#478, #479 and #480 all failed CI on one or both. Kill switch: `IMPS_REPO_CHECKS=0`.
- **Node/Docker diagnostics:** keep `npm ci` stdout/stderr visible in test commands; redirecting both streams to `/dev/null` can hide install failures that surface only as a later `test exit 1/2`. For focused Vitest runs, use `--reporter=verbose` and capture the first failing test name, assertion, and output; do not report only an exit code. Evidence: Fire #321/#326 and Vigil #368 (2026-10-31).
- **UI changes in a repo with journeys:** a visual change moves the screenshot baselines (vhs#87: the phone shelf shifted ~45 px, a 15% diff). Refresh them with a `mode: script` brief (see "Brief preflight and script briefs") whose test runs `--update-snapshots=changed` in the caller's Playwright image and then a no-update soak. Write the `=`: a bare `--update-snapshots <spec>` makes Playwright read the spec path as the mode and reject it (vhs#178). Look at the old and new images before queueing, and list every regenerated PNG in `allow:` (Playwright stops a journey at its first failed screenshot, so later steps are often stale too).

- **Behaviour or data changes ripple into tests and journeys.** Before briefing, grep `tests/` and `tests/journeys/` for the text, ids, selectors and numbers the fix changes (fire#236 stopped the demo seed triggering "Equity Concentration Risk"; the insights journey kept asserting it and went red on main). Put those files in `allow:`, name them in "The fix" and raise `maxLines`. If a journey screenshot moves, say the baselines are regenerated by the runner or the caller, not the imp. Triage also checks the nightly journeys after a merge: a new red journey on a repo with a recent imp merge is the imp's cost to fix, so file or brief it the same day.
- **No nested code fences in a brief.** `briefFromComments` takes everything up to the first closing fence, so an inner ```` ```js ```` block silently truncates the brief (vhs#77: the imp saw half the instructions and spent 40 turns exploring). Write inner code blocks with `~~~` fences. A brief missing its closing fence is not parsed at all (vigil#315: "front matter needs repo and issue"). After posting, check with `briefFromComments` + `parseBrief`, or look at the dispatcher's first run for the brief length.
- **Write the code into the brief when the edit is mechanical.** Briefs that say "restore the old behaviour" and leave the imp to find the markup make it explore until the turn cap (vhs#77, 41 tool calls, no edit). Give the exact function body and the exact lines, say "do not explore", and split anything that needs a design choice (new markup, layout) into its own issue.
- **Use the exact step forms, then prove the brief.** Code applies a step written as "N. In `file`, find:" + ~~~ block + "and replace it with:" + ~~~ block, or "N. Create `file` with exactly this content:" + ~~~ block. When every step has that form and the test passes, no model runs (`apply-lane.mjs`: all 20 such runs up to 2026-12-27 passed the gate). Any other wording makes a model retype the code. `node imps/prove-brief.mjs <brief.md>` tries it on a scratch worktree first: queue `PROVEN`, never `BROKEN`.
- **Re-brief from the gate reasons.** When an issue goes `imp:failed` twice (vigil#276), read both gate reasons before writing the next brief. Tighten `allow:` and `maxLines`, quote the exact lines to change, and split the issue if it has two parts (vhs#77). Don't resend the same brief.
- **Don't brief what needs a decision you can make yourself.** Pick the obvious option from the issue and the code (the dashboard is the source of truth over the MCP) and write it into the brief. Only ask the owner for a call that is costly or hard to undo, and ask it as a multiple-choice question.

## Token savers and measuring them

`node imps/throughput.mjs` prints cycle-time histograms (queued, first run, PR open, merged) for every merged imp PR and saves them with daily and weekly numbers in `~/.imps/metrics/throughput.json`. The same run writes the charts to `~/.imps/metrics/throughput.html`. The dispatcher reruns it once a day (`IMPS_METRICS=0` stops that).

`node imps/stats.mjs` prints the two tables on demand: open issues / bugs / PRs / imp labels per repo, and per-run token use (`--repos`, `--tokens`, `--since 24h|7d|all`, `--json`). Runs killed before a usage report show an estimated input (`~`: tool calls x median input per turn).  First baseline (18 runs, 2026-10-22/23): 10.3M input, median 30k per turn, 36% of it in runs that never passed the gate, 0 cache reads, and reviews averaging 501k input each.

What the kit does about it:

- **Context trim.** Workers start with `--disable-slash-commands --no-session-persistence --tools <only what they use>`. A trivial prompt went from 14.5k to 7.7k input tokens (-47%) with the same answer. `IMPS_NO_TRIM=1` turns it off. Compare `metrics.init` (tool / slash-command / skill counts) in the ledger across versions.
- **Fail fast.** An imp that makes `noEditTurns` tool calls (default 20, configurable) with no Edit/Write is stopped as `no-edit-timeout` (vhs#77 burned 41 calls exploring twice; the limit is `defaults.noEditTurns`, overridable in `config.json` or `IMPS_NO_EDIT_TURNS`, and is recorded as `metrics.noEditTurns`). `metrics.firstEditTurn` records when the first edit landed.
- **One-shot reviews.** `review.mjs` defaults to `--mode chat`: one `/v1/chat/completions` call with the diff, brief and issue in the prompt (about 5k input) instead of a read-only agent session (about 500k). It falls back to the agent session if the answer is unusable. `review.mode` in the ledger tells them apart.
- **Honest metrics.** Killed runs now record `turns` from tool calls and `unmetered: true` instead of zeros.

What 9router offers that we are not using yet (from its source, v0.5.104):

- **RTK** (on by default) compresses `tool_result` text (`git diff`, `grep`, `ls`) in requests, 20-40% of input per its README; **Headroom** (external `/v1/compress`) and **Caveman** (terse replies, up to 65% fewer output tokens) are off. Header `X-9Router-Token-Saver: off` bypasses all of them for one request. Worth an A/B on a real batch of runs, because our per-turn input is mostly resent context, not tool output.
- **No cache accounting.** Responses carry only `prompt_tokens` / `completion_tokens` (no cached-token field for the current `MAX` model), so cache hits cannot be measured through 9router today. The dashboard's `/api/usage/*` routes (stats, request-details, history) need a dashboard login, not the API key.
- **`MAX` is a reasoning model** and may put its reasoning in `content`. Keep `max_tokens` generous for chat calls and parse for the `json` block rather than expecting only JSON.
- **Baseline cost per call**: a one-line prompt cost 2.8k prompt tokens on `/v1/chat/completions`, so some system text is injected upstream.
- Other endpoints (`/v1/messages/count_tokens`, `/v1/embeddings`, `/v1/search`, `/v1/web/fetch`, `/v1/models`) are available for cheap pre-checks, issue dedupe and the model probe.

## Brief preflight and script briefs

Half of 2026-11-19's failed runs could never have passed, whatever the model did. Three checks now run before any model time:

- **Structure, at dispatch** (`briefProblem`, also in `brieflint.mjs`): a brief needs a `test:` command (vhs#180 had none and ended "tests not run"). It must name something to change, either an `allow:` list or a file path in the body; reviews, audits and epics are not imp work (ats-fill#176). A brief that creates a source file must name it in `test:` or carry a test file in `allow:` (`brief-cover.mjs`, farm-3j#586; `IMPS_BRIEF_COVER=0` turns it off). And `mode:` must be `agent` or `script`. A failing brief is labelled `imp:failed` with the reason, and no run starts.
- **Base preflight, in `imp.mjs run`:** the brief's `test:` runs once on the unchanged base before the model starts. A command that cannot run at all ends the run as `brief-broken` within seconds, and the dispatcher labels the issue `imp:failed` with the reason (`brokenCommandSignature`: exit 125/126/127, an invalid or unknown option, a missing npm script, a failing docker build). An ordinary failing or missing test is expected on a bug's base and is only recorded (`baseTest` on the run row). Phrases count only at a line start in the first 20 lines of output, so a failing test that prints one is not misread. A red base is not the brief's fault when the test file the command names is one the brief will create (in `allow:`, absent at the base, written in full, from a subfolder or as a name filter), and a failing dependency install (`ERESOLVE`, an out-of-sync lockfile) ends `main-red`. A broken base run is not repeated: the same issue, commit, kit, `test:`, `expectRed` and `allow:` ends at once with the earlier result (`baseTest.heldFrom`; `IMPS_BASE_HOLD=0` turns it off), and felguard goes straight to the re-brief, which rewrites `npm ci` and a missing vitest `--config` by code. The issue comment carries only the category, the exit code and the names of failing test files (paths that exist in the repo or in `allow:`); the raw output stays in the local ledger (`baseTest.tail`, npm notices dropped), since it can echo arguments. The re-brief runs locally and reads it from there, and a re-brief that quotes a long line of it is refused. The run is capped at 20 min (`defaults.preflightMinutes`, which also caps a script run) and a timeout ends `brief-broken`. The worktree is reset afterwards. Kill switch: `IMPS_BASE_PREFLIGHT=0`.
- **Groom base check (`groom/groom-base.mjs`):** before either groomer labels a new brief `imp:ready`, its `test:` runs once on the default branch, capped at 3 min, one check at a time, only when a lane and 1.5 GB are free (the dispatcher counts a running check as a lane). A command that cannot pass is held as `imp:needs-brief` with the reason. The result, green or red, goes to `base-checks.jsonl`, and the preflight does not repeat it for the same commit, kit and command. No verdict (no lane, Docker down, timeout, no checkout) queues the brief and leaves it to the preflight. Kill switch: `IMPS_GROOM_BASE=0` or config `groomBaseCheck: false`.
- **`mode: script`:** for mechanical changes that a command makes (screenshot baselines, generated files), the runner runs the brief's `test:` and commits the changed files inside `allow:` itself. Everything outside `allow:` is restored or deleted. There is no model run and no quota, and the commit subject comes from `commit:` in the front matter. The gate then runs as usual: it re-runs the command, so the command must be reproducible, and output it leaves outside `allow:` is cleaned before the dirty check. The PR still gets a review, and auto-merge still needs earned trust. A script run that fails or commits nothing is labelled `imp:failed` with the runner's reason (exit code, timeout, "changed no allowed file", "git commit failed"), not the gate's bare "no commits"; raw output stays in the local ledger.

```markdown
---
repo: vhs
issue: 178
mode: script
test: docker build -f {wt}/config/Dockerfile.playwright -t vhs-journeys {wt} && docker run --rm -e CI=true -v {wt}/tests/journeys:/work/tests/journeys vhs-journeys npm run test:journeys -- --update-snapshots=changed tests/journeys/collection.spec.js && docker run --rm -e CI=true -v {wt}/tests/journeys:/work/tests/journeys vhs-journeys npm run test:journeys -- --retries 0 --repeat-each 3 tests/journeys/collection.spec.js
lint: echo "PNG-only change"
maxLines: 20
allow: tests/journeys/__screenshots__/collection.spec.js/
commit: test(journeys): refresh collection baselines
---
Refresh the collection baselines after #174's stats-chip row (old and new images compared on main).
```

## Per-repo memory

Every imp prompt gets a "What we know about this repo" section after the gate limits (`memory.mjs`, called from `runner.loadBrief`). Nothing in it needs a model:

1. **Ledger notes:** up to 8 lines computed from this machine's last 12 runs in the repo. Each names a count and the rule that avoids it: work left uncommitted, tests failing at the gate, lint failures, size-cap misses, files the runner had to revert, turn-cap or no-edit stalls, denied commands, missing paths, Edit misses, scratch files.
2. **Curated lessons:** `imps/memory/<repo>.md` in the kit, capped at 1,200 characters. Written by hand or by an RSI "imps keep failing in <repo>" issue. See `imps/memory/README.md`.
3. **Repo docs digest:** which of `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `CONTRIBUTING.md` the repo has, plus their rule-like bullets (conventions, tests, lint, never/always), capped at 1,000 characters.

The section is around 1.5 KB (about 400 tokens) and is resent every turn, so each source stays capped. A broken ledger line or unreadable doc drops the section instead of failing the run.

## Uptime watchdog

A machine that runs dispatch should set `"heartbeat": true` in `~/.imps/config.json`; `heartbeat.mjs` then rewrites the `imps heartbeat: <machine>` issue in this repo at the end of every cycle. The hourly `imps-watchdog` workflow labels a heartbeat older than 4 h `imps:down` and mentions the owner once, then clears the label when it is fresh again. Label `imps:retired` on a machine that no longer runs imps. Why: on 2026-10-28 the loop stopped (9router down, then the task left disabled) and nothing noticed for 21 days.

## Commit-recovery hygiene

Before commit recovery and before its verification, the runner deletes untracked files outside the brief's `allow:` (never tracked files, never anything when `allow:` is empty) and records them as `strayRemoved` on the run. vhs#169 finished its work but left a scratch file under a mangled Windows path, so recovery could not verify a clean tree. Tracked files with uncommitted edits outside `allow:` are restored to HEAD the same way (`outOfScopeReverted`): such an edit could only fail the gate, and fire#483 committed its fix, left a stray `config/eslint.config.mjs` edit, and failed recovery with "no new commit". `run` records the `allow:` list it accepted on the ledger row (`scope`: contract version, brief-file hash, paths with forward slashes), and the gate, the fix round and these cleanups use only that record. When it is missing (a run that started on an older kit), from another contract version, or differs from what this kit reads from the brief file, the gate fails with `scope not verified` and leaves the worktree as it is; the fix round labels the PR `imp:needs-human` without running. A run stopped only because it has no record costs no attempt and goes back to `imp:ready`. At the deploy of the record only, run `node imps/scope.mjs --backfill --dry-run`, then without `--dry-run`, on each machine just before and after the kit updates: it records live rows from the brief each run used and lists the ones it cannot.

## Known gaps (next)

- **Baseline tests.** The gate fails on any failing test. It should also run the test command on `baseSha` and only count failures that are new. fire's server fail-fast tests time out locally while main's CI is green.
- **Model probe.** Runs 1–2 went through a 9router build that sent `MAX` to OpenRouter's free auto-router: 10–11 models and 43–65 switches per run. Rebuilt on v0.5.104, `MAX` serves one model (run 3: 0 switches, gate pass). Add a pre-run probe that holds the run if the served model changes mid-run (IMPS-PLAN D9).
- **Prompt caching.** Run 3 sent 1.57M input tokens with 0 cache reads for a 40-line fix. Find a 9router route for `MAX` that caches, or trim the context each turn resends.

## demonguard (lingering PRs)

`imp.mjs pr` decides about auto-merge once, when it opens a PR. A PR that was not ready then (CI still running, trust not yet earned, the reviewer never answered) used to sit open until the open-PR cap stalled dispatch. `demonguard.mjs` runs on every dispatch tick and gives each open imp PR exactly one action, chosen by the pure `assessPr()`:

| Action | When | What it does |
| --- | --- | --- |
| `merge` | `risk:low`, imp review `approve` of the current head, every check green, repo trust earned, no open bot threads | squash-merge with `--match-head-commit`; the same rules as `imp.mjs pr`, applied later |
| `rereview` | no imp review recorded | reruns `review.mjs` (9router) |
| `dismiss-stale-review` | a bot's latest review is CHANGES_REQUESTED, it is of an older commit and no thread is open | dismisses it |
| `owner` | all good but trust is not earned, or the PR is not `risk:low` | logged in the `demonguard` event's `owner` list; never merged |
| `needs-human` | red checks, conflicts or a non-approve review for over 24 h; at once for `risk:high` without both a CodeRabbit and a bugbot approval of the head | labels the PR `imp:needs-human` |
| `wait` / `wait-fix` | too young (< 30 min), checks pending, or the fix-sweep is on it | nothing |

Each tick logs one `demonguard` event with the counts. It never uses `--admin`. Kill switch: `IMPS_DEMONGUARD=0`; manual: `node imps/demonguard.mjs --dry-run`.

## Bugbot (early backup when CodeRabbit stalls)

CodeRabbit is the primary reviewer on every PR, but its free tier runs out often (review quota, hourly chat limit), and a PR then waits with nothing reviewing its latest commit (2026-11-21: most of a day's swarm wait was this). `bugbot.mjs` is the **early backup**: it reviews a head only when CodeRabbit is stalling progress, not alongside a working CodeRabbit. Rate-limit text (`CR_STALL_TEXT`) stalls at once; a new head with no CodeRabbit activity stalls after 5 min; a pending CodeRabbit check stalls after 10 min; a `CHANGES_REQUESTED` on an older head that is not re-reviewed within grace also stalls. It runs on every dispatch tick, after demonguard, over every open PR in the owner's repos (imp, swarm and human; not drafts, not forks, not `security-program`/`9router`, not labelled `bugbot:skip`). Other bot-authored PRs are skipped; Dependabot PRs that touch only lockfiles are skipped when the file list is cheap to read. Each sweep prefers stalled heads, then imp PRs and green checks, then the oldest, at most 6 reviews. `bugbot.always=true` or `IMPS_BUGBOT_ALWAYS=1` is a non-default opt-in to review every head.

**It reviews, and unjams.** It never edits code or pushes. It merges only through **Unjam** below. Fixing stays with the PR's owner: on an imp PR the fix-sweep takes the threads one by one (fix, pushback or skip, `FIX.md`); on any other PR the hypervisor answers them the same way it answers CodeRabbit.

Per PR, each tick, decided by the pure functions in `bugbot-lib.mjs` and the modules it re-exports:

| CodeRabbit on the head commit (`codeRabbitStatus`) | Bugbot |
| --- | --- |
| `reviewed`: it reviewed this exact commit, says it already did, or its summary comment records a clean review of it with no review object (no actionable comments, `final_review_risk_coverage` naming the head as `reviewed`, and a successful CodeRabbit check) | nothing; CodeRabbit is working |
| `working`: its check is still pending (under 10 min) | nothing yet |
| `waiting`: the head is younger than the grace period (5 min) | nothing yet |
| `rate-limited`: the rate-limit block of any of its comments names the head (it edits its first comment in place, so the comment's age says nothing), or its latest note after the push is a rate-limit / review-limit / paused notice | reviews now (stalls at once, even with a pending check) |
| `silent`: no review of the head after the 5 min grace period, including a `CHANGES_REQUESTED` left on an older head | reviews |
| `absent`: CodeRabbit never touched the PR | reviews |

**Large diffs** (`splitDiff`, `mergeReviews`): a diff over 60 KB is reviewed in up to 8 parts, one completion each, whole files together where they fit, then split between hunks and between lines with correct hunk headers. Findings are merged and the verdict recomputed, so one blocking finding in any part blocks. The review says how many parts it used, since a problem visible only across two parts can be missed. If any part fails, no verdict is posted. The review is `scope=partial` only when a single line is over 120 KB or the diff needs more than 8 parts.

**A partial verdict CodeRabbit overtook** (`shouldSupersedePartial`): when CodeRabbit has since reviewed the same head, requests nothing and no thread is open, the failing `bugbot` status is rewritten to success (`bugbot-superseded`). Not for a partial `request_changes` with findings listed only in the summary.

**The review:** one streamed 9router completion per part (`chat({ stream: true })`: a non-streamed completion over 5 minutes dies on Node's 300 s headers timeout as `fetch failed`) with `BUGBOT.md` (adversarial: bugs, security, tests a wrong implementation would still pass, broken callers, leftovers), the PR description, its linked issues and the diff, answering in `REVIEW.md`'s JSON. The verdict is recomputed by `parseReview` (any blocker or major means `request_changes`). Findings above nit that point at a line in the diff are posted as **inline review threads**, like CodeRabbit's; the rest go in the summary. The summary carries `<!-- bugbot sha=<head> verdict=<v> -->`, and a **`bugbot` commit status** goes on the head: failure for `request_changes`, success otherwise. The threads carry no `<!-- imp-` marker, so the fix round picks them up as feedback. One review per head commit; a new push gets a new review if CodeRabbit is still stalled (or, in the non-default always mode, if this head has no bugbot verdict). **Guards (from CodeRabbit's review of #320):** a marker only counts on a review written by the bugbot account (the `gh` user, plus `bugbot.trustedAuthors`) and submitted on the head commit, so a pasted marker cannot pass the gate. A diff over 60 KB is reviewed but marked `scope=partial`, and its status stays failure, so a truncated review never counts as a pass. A failed `gh pr diff` posts nothing. Checks or threads beyond one page fail closed. A status write that failed is restored from the posted review on the next sweep. A running CodeRabbit check wins over any rate-limit notice. Every unresolved thread counts as open, outdated or not. The head's arrival time is the later of its commit date and when bugbot first saw the SHA (`~/.imps/bugbot-heads.json`), so an old commit pushed now still gets the full grace period. Threads are read as the original finding plus the latest 30 replies. Dismissal touches only the CodeRabbit reviews the assessment saw (older commits), each re-read first. `status` exits non-zero when bugbot is disabled. Limits: 6 reviews per sweep, 6 per PR per 24 h (`~/.imps/config.json` → `bugbot`: `always` (default false), `graceMinutes` (5), `pendingMaxMinutes` (10), `maxPerSweep`, `perPrPerDay`, `skipRepos`, `skipLabel`).

**Answering replies on its own threads** (`threadsAwaitingBugbot`): each sweep, before any new review, bugbot reads its unresolved threads where someone else had the last word (a fix round's "Fixed in …" or "Pushing back", or a human). One small 9router judgement per thread, given the file's change between the finding's original commit and the head (where any claimed fix must be) plus its current diff, plus **the file at the PR head** around the thread's line and up to three `path:line` locations the replies cite (`excerptLines`, `citedLocations`; code that predates the PR counts as evidence, so a reply pointing at unchanged lines is not kept open just because they are outside the diff), decides **accept** (reply and resolve: the fix is in, or the pushback holds) or **keep** (reply and leave it open). Its comments carry `<!-- bugbot-thread -->` so it knows its own last word; a pushback no longer waits for a human just because bugbot raised it. These judgements share the sweep's budget. An accepted reply carries `<!-- bugbot-accepted -->`, so a resolve that failed is retried on the next sweep without another judgement. When every finding of a `request_changes` head verdict has been answered and resolved (fixed or accepted pushback), including each blocker/major listed outside the diff, bugbot posts a cleared verdict (`comment`) for the same head and sets its status to success: an accepted pushback no longer needs a new commit to unblock the PR's review gate (a `risk:medium` merge still needs `approve`). A finding outside the diff has no thread. Before posting, code drops one the file at the head disproves (line past the end of a file the diff removes nothing from, quote neither in the file nor among its removed lines, a "missing import" of an imported name; `withoutDisproven`, `bugbot-disproven`). After posting, a trusted PR comment or review that quotes its title is judged like a thread reply (`answerOutside`), and the decision is recorded in a `<!-- bugbot-outside -->` comment.

**Forced re-review of a refuted `comment`** (`canRerollVerdict`): `risk:medium` needs `approve`, so a `comment` caused only by findings bugbot itself then accepted as wrong could otherwise be cleared only by a new commit. `review <pr> --force` reviews a head that already has a verdict when all of these hold:
- The head verdict is a full-scope `comment` from a direct review of that head. A cleared or carried-over verdict has no findings of its own and does not qualify.
- No bugbot thread is open.
- Every finding of that verdict is an inline thread of that review, resolved after bugbot accepted a pushback. A `Fixed in …`, `Not in this PR` or `Skipped` answer, a thread resolved by hand, or an accept written by an untrusted account does not qualify.
- No non-nit finding is listed only in the summary (outside the diff lines, or line anchors GitHub refused). Nits never cause a `comment`.
- The head has had no forced re-review. The new review carries `<!-- bugbot-reroll sha=<head> -->`, so the limit holds on every machine. A review that failed to post does not use it up.
- The review and thread history was read in full.

The new review is an ordinary one: the settled filter below drops the refuted finding, `perPrPerDay` applies, and its verdict replaces the old one, better or worse. `comment` still never passes a `risk:medium` PR; only an `approve` does. A refused `--force` on a head with a verdict logs `bugbot-force-refused` with the reason and returns `force-refused` (a sweep never forces). Limit: bugbot's accept does not record *why* it accepted, so a hand-written deferral without those prefixes counts as a pushback.

**Settled findings stay settled** (`settledFindings`, `withoutSettled`): a finding whose pushback bugbot accepted is settled for that PR. A new review of a later head lists them in the prompt as "do not raise again", and drops any finding on the same file whose title shares most of its words (Jaccard ≥ 0.5) before posting, logging `bugbot-settled-dropped`. Threads accepted as "Fixed in …" are not settled, so a regression of a real fix is still caught (vhs#208: the same false blocker came back on the next head).

**Blockers need evidence** (`requireEvidence`): a `blocker` or `major` must carry a `quote` that matches an added or context line of the diff, or it is posted as `minor`. A claim that a key, option, flag or API is invalid or does not exist is `minor` at most, since the reviewer model's knowledge may be stale. Both downgrades are noted on the finding and logged as `bugbot-downgraded`. The PMO tick also has Opus check every bugbot `request_changes` on an open PR before anyone acts on it.

**Carrying a verdict over a base-branch merge** (`latestPassedVerdict`, `ownChanges`, `sameOwnChanges`): a new head with no verdict, while CodeRabbit is stalled, first checks whether it only brought the base branch in. Bugbot takes its latest *passing*, full-scope, trusted verdict on an earlier commit and compares the PR's own changes (`compare/<base>...<sha>`: per file, only added and removed lines, so the same edits against a moved base match) at that commit and at the head. Identical: it posts a marker review on the head saying so, links the original verdict, and sets the status; the gate then reads it like any other. Anything else (a merge that changed the PR's lines, a new file, a patch GitHub omits, 300+ files, an unreadable compare) fails closed into a normal review. This keeps a CHANGELOG-only merge from main from costing a full re-review (five times on 2026-11-21/22).

**Lifting CodeRabbit's block** (`shouldDismissCodeRabbit`): CodeRabbit's last `CHANGES_REQUESTED` is dismissed through the API only when all of these hold. A working CodeRabbit is never overridden.
- CodeRabbit is stalled on the head (`rate-limited`, `silent` or `absent`).
- Bugbot reviewed that exact head and did not request changes.
- No review thread is open (bugbot's, CodeRabbit's or anyone's).
- Every check is green (bugbot's own status and CodeRabbit's check are left out; a failed Actions run is ignored once the same job of the same workflow and event passed in a later, separate run, `dropSupersededRuns`).

**Asking CodeRabbit to approve** (`shouldAskCodeRabbitApproval`): when CodeRabbit reviewed the head, its old `CHANGES_REQUESTED` is the only blocker, no thread is open and checks are green, bugbot comments `@coderabbitai approve` once per head (a hidden `<!-- bugbot-approve-ask sha=… -->` marks it, so there is no local state). Imp PRs are skipped: the fix round already asks for them.

**Unjam** (`planUnjam`): a stalled CodeRabbit must not leave a finished PR open. When CodeRabbit is stalled on the head, bugbot's full-scope verdict on it doesn't request changes (`comment` counts) and no thread is open, the sweep: (1) for `risk:high` without an ack, once every check besides the risk guard is green, posts a decision record and adds `risk-ack`; (2) once every check is green, dismisses CodeRabbit's stale `CHANGES_REQUESTED` and squash-merges with `--match-head-commit`. A new commit makes the next sweep remove the kit's `risk-ack`. It never acts on a fork or another author's PR, over a person's change request, on a PR labelled `hold`, `do-not-merge` or `bugbot:skip`, or with incomplete history or a conflict, and it leaves high risk from CI workflows or actions, CODEOWNERS or environment files to the owner. While CodeRabbit is stalled, `merge-check` accepts bugbot in place of both reviews (`riskMergeGate` `crStalled`). This overrides the `risk:high` "never automatic" rule above, on the owner's order of 2026-11-29. Kill switch: `IMPS_UNJAM=0` or `bugbot.unjam: false`. It never merges a stacked PR (base is not the default branch) into its parent branch (`stack.mjs`; kill switch `IMPS_UNJAM_STACK_GUARD=0`).

**The review gate for merging** (`reviewGate`, `node imps/bugbot.mjs status <owner/repo#n>` prints it and exits 0 only when it passes): checks green, no open thread, and either CodeRabbit approved the head, or CodeRabbit reviewed the head without requesting changes on it (repos with CodeRabbit approvals disabled only ever get `COMMENTED` reviews, and refuse `@coderabbitai approve`), or, while CodeRabbit is stalled, bugbot passed the head. When bugbot's verdict is `approve`, it also posts a GitHub `APPROVE` review (`shouldApproveInPlace`) so the required sign-off is met, and dismisses CodeRabbit's stale `CHANGES_REQUESTED`. If GitHub refuses a self-approval (bugbot posting as the PR author), the `bugbot` success status still stands and the gate still passes. A fresh CodeRabbit review is never dismissed. This is the "clean independent review" the hypervisor and swarm require before merging a non-imp PR; imp PRs keep demonguard's rules and gain bugbot's threads on top.

**Auto-fix and hand-back.** On blocker/major findings, bugbot may apply one `BUGBOT-FIX.md` patch (≤120 changed lines, or ≤40 when only minor findings drive it, and then the prompt lists those; files already in the PR, never a fork or the default branch), run sibling `*.test.mjs`/`*.test.js` when present, and push a normal commit (2 tries per head, 6 per PR per 24 h) for the next sweep to re-review. Otherwise it posts a `<!-- bugbot-handoff -->` JSON comment (`file`, `line`, `quote`, `fix`) that `feedbackItems` feeds the imp fix-sweep (the `imp` label); non-imp PRs keep the threads and get a `needs-human` note and label. A non-imp PR that reaches the review standoff's `route-fix` stage has no fix loop, so bugbot runs this same auto-fix on its open actionable threads. It never approves a PR authored by the token's own login (GitHub refuses it); it logs `bugbot-approve-skip-self` once per head and keeps the success status. Every step is logged to `bugbot.jsonl`.

**Follow-up to merged PRs** (`followup.mjs`, .github#872): at the end of a sweep, at most every 6 h, PRs merged in the last 3 days are checked for unresolved blocker or major threads (from bugbot’s own account or CodeRabbit) whose lines are still on the default branch. Blocker and major findings listed only in a review body count too (CodeRabbit’s outside-diff entries, bugbot’s summary lists), when no thread covers them. Each gets one run of the gated auto-fix on `bugbot/followup-<pr>` and one draft PR labelled `bugbot:followup`, at most 3 a day. A ledger row or any earlier follow-up PR means never again, except that a run the model or router never answered is tried once more after 6 h. Forks, Dependabot branches, archived repos, `skipRepos`, lockfiles and files under `.github/` are left out. By hand: `node imps/followup.mjs [owner/repo] --dry-run`. Kill switch: `IMPS_FOLLOWUP=0` or `bugbot.followup: false` (`followupPerDay`, `followupDays`, `followupEveryHours`).

**In the status line** (`statusline.mjs`, read-only from `bugbot.jsonl`): one dim `○ bugbot idle · 24h N reviews · N lifted · last … · swept …` line when quiet, or full rows while it is busy, blocks a PR or erred in the last hour: `● bugbot · 24h N reviews · N ⛔ · N ✓ · N partial · threads N✓ N✗ · N CodeRabbit blocks lifted`, then `✗ repo#n 2 blocking │ repo#n partial`. Each sweep logs a `bugbot-sweep` heartbeat and writes `~/.imps/bugbot-open.json` so the line only lists PRs still open.

Events go to `~/.imps/bugbot.jsonl` (`bugbot-review` with verdict, counts, inline count, served model and tokens; `bugbot-dismiss`; `bugbot-skip`; `bugbot-force-refused`; `bugbot-error`). Kill switch: `IMPS_BUGBOT=0`. Opt-in always mode: `IMPS_BUGBOT_ALWAYS=1`. Auto-fix replies are SEARCH/REPLACE edit blocks applied in code (`imps/edit-blocks.mjs`, each SEARCH must match once; `bugbot-autofix*` events carry `format`); a unified diff is still accepted and retried with `git apply --recount`. `IMPS_EDIT_BLOCKS=0` turns edit blocks off. A rejected reply is kept whole in `~/.imps/bugbot-rejected/` (newest 40, never posted; `bugbot-autofix-failed` carries its path as `reply`), and one that does not parse is asked for once more (`bugbot-autofix-retry`, `bugbot-reply.mjs`). **Tail sweep:** the main cycle runs bugbot again after its imps finish, under the same sweep lock, if the first sweep is at least 10 minutes old (`tailSweepDue`). The `bugbot-tail-sweep` and `bugbot-tail-skip` events go to dispatch.jsonl. Kill switch: `IMPS_BUGBOT_TAIL=0`. Each sweep handles PRs with replies waiting on bugbot threads first, because a judgement is cheap and can unblock a merge. Kill switch: `IMPS_BUGBOT_ANSWERED_FIRST=0`. Why: on Dec 2, .github#520 waited 55 minutes after its threads were answered, and #526 waited 37 minutes for a review, all on the one sweep per hour. By hand: `node imps/bugbot.mjs review <owner/repo#n> [--force] [--dry-run]` (`--force` reviews even when CodeRabbit is not stalled; on a head with a verdict, only as in the forced re-review rule above), `node imps/bugbot.mjs sweep --dry-run`. Opt-in always mode: `IMPS_BUGBOT_ALWAYS=1`.

## Two runs at the time limit: a new brief

A brief that hits the run limit (`killed-timeout`) twice does not run a third time (`timeouts.mjs`). The count comes from the `imp-run` records trusted brief authors' accounts posted on the issue, plus the local ledger, so it holds across machines. A brief is "the same" when only felguard's "Start here", a dead PR's pitfalls, `maxLines:` or spacing differ. The issue goes to `imp:failed` with a `<!-- imp-timeout-rebrief -->` note; felguard re-briefs it (`rebrief-agent`, `split`, `digest`), never a requeue. Write a smaller slice or the exact code. With `IMPS_COMMENT_OUTPUT=1` the note carries the last red test output (redacted, and none of it when anything there looks like a credential); by default that output stays in the runner's ledger, because the issue may be public. Kill switch: `IMPS_TIMEOUT_REBRIEF=0`. A run stopped by any limit also has its process tree, its worktree's containers and a leftover `index.lock` removed (`run-cleanup.mjs`).

## One retry with the failing output

A first gate failure used to end the attempt and wait for a human re-brief, even though the gate now records the exact test or lint output. When a run fails only on `tests exit N`, `lint exit N` and/or `edits left uncommitted` and that output was recorded, the dispatcher puts the issue back on `imp:ready` once (`retry-feedback` event) and the second attempt's brief gets a "Previous attempt failed" block with that output, framed as data, fenced, redacted and capped. Scope, trailer, size and "did nothing" failures are not retried. The per-issue attempt cap (2) and the daily cap still bound it. Kill switch: `IMPS_RETRY_FEEDBACK=0`.

## Repeat-failure guard (opt-in)

An advisory, per-run guard can nudge the worker when the same coarse tool error repeats. It is **off by default**.

- **Enable:** set `IMPS_REPEAT_FAILURE_GUARD=1` in the environment (not in `defaults.mjs`, not in `config.json`).
- **Launch mode when enabled:** the initial prompt is sent as a JSONL user message over stdin with `--input-format stream-json`; the default argv-prompt / stdin-ignored launch is unchanged when off.
- **What it tracks:** only the explicit allowlist of coarse `errorKind` values: `edit-miss`, `edit-unread`, `bad-tool-call`, `missing-path`, `command-failed`, `timeout`. `denied`, `other`, and any unknown strings are ignored.
- **Threshold:** on the **third** occurrence of the same kind in this run, a single advisory user message is injected containing only the normalized kind (e.g. `Repeated edit-miss: stop repeating the same failed operation, inspect current state, and change approach.`). No raw error text, tool arguments, file paths, prompt fragments, or secrets are ever included.
- **Bounds:** each counter saturates at 5; at most `allowlist.length` signatures are tracked; at most one nudge per kind per run. State is local to the `runClaude` invocation — no ledger, no file, no cross-run persistence.
- **Fail-open:** if the stdin write errors or backpressures, the guard disables itself for the rest of the run and the worker continues unchanged. The child process is never killed, the handler never throws, and no tool allowances, budgets, turn caps, gate, review, or merge behavior is altered.
- **Advisory only:** the guard cannot terminate a run, authorize a tool, widen scope, alter the diff/test gate, or influence PR/review/merge decisions.
- **Gate v2** (`guards/gate-v2.mjs`): after the base gate, every imp diff is also checked for deleting more than 40% of a touched file (outside a `move: true` brief), edits to size baselines or allowlists, `package.json` or lockfile edits `allow:` does not name, a new CHANGELOG where the repo had none, and a new module named like an existing one in another directory. Each touched `.js/.mjs/.cjs` module is imported in Docker (`node:22`, or `IMPS_SMOKE_IMAGE`); a syntax error, a missing relative import or a missing export fails the gate, a missing npm package or a runtime error does not. A brief with `fullTest: <command>` (different from `test:`) also runs the repo's whole suite. A failure is a `guard: ...` reason on the run row, so `failurePoint` reports phase `guard` and felguard classifies it `guard` (re-brief). Kill switches: `IMPS_GATE_V2=0`, `IMPS_GATE_SMOKE=0`.
- **Move briefs:** `move: true` in a brief's front matter lets an imp split a file by moving code verbatim. Lines deleted from one file and added unchanged in another (`moved-lines.mjs`; trimmed, 8 characters or more, not in test files) count against `maxMovedLines` (default 800) instead of `maxLines`. Everything else, including any edit to a moved line, still counts against `maxLines`.
- **Size ratchet:** source files (tests, docs, data and vendored code are exempt) have a soft ceiling, `size-ratchet.mjs`. The gate fails an imp PR that pushes a file past 800 lines, or grows a file already over 800 by more than 20 lines, with `split first: <file> …`. The run record gets phase `size`, and felguard classes it `too-big` naming the file, so the split ladder targets that file. Tuning: `IMPS_SIZE_THRESHOLD`, `IMPS_SIZE_GROWTH`. Kill switch: `IMPS_SIZE_RATCHET=0`. In CI, `size-guard.test.mjs` (part of `node --test imps/*.test.mjs`) checks every tracked kit source file against `imps/size-baseline.json`. A baselined file may only shrink: lower its number when you split it. For another repo, add a `.size-baseline.json` and a CI step `node <kit>/imps/size-ratchet.mjs . .size-baseline.json`. A ready-to-apply snippet for a workflow (the box token can't edit workflows):
  ```yaml
  - name: Size guard (no source file past 800 lines unless baselined; baselined files may only shrink)
    run: |
      git clone --depth 1 https://github.com/nitsuah/.github /tmp/kit
      node /tmp/kit/imps/size-ratchet.mjs . .size-baseline.json
  ```
- **Failing output:** `runtest`, the gate's stored output and the CI logs in a fix round show the failing tests first, then the end of the output (`failure-excerpt.mjs`). A passing `runtest` prints 15 lines and tells the imp to finish. Why: in ats-fill#336 the last 60 lines held only passing tests, and the imp ran them 41 times.
- **Fix rounds that run out of turns:** the runner commits the in-scope changes and the gate decides. A pass is pushed with the unanswered review threads left open; a failure is rolled back as before (`fix-salvage.mjs`). A round that an unapproved model worked on is never kept this way. Why: 47 of 100 rounds since Nov 25 hit the turn cap with nothing committed, some with every test passing. Kill switch: `IMPS_FIX_SALVAGE=0`.
- **Copied, not moved:** after the tests pass, `runtest` and the gate fail when a new code file mostly repeats lines still present in another file from `allow:` (`moved-check.mjs`). Why: ats-fill#334 and #336 copied code they were asked to move, and #336 passed the gate. Kill switch: `IMPS_MOVED_CHECK=0`. A fix round that claims a fix but commits nothing leaves the item open.
- **Review length:** bugbot and the imp reviewer get 16,000 output tokens, thinking included, then one retry with 32,000 and less thinking (`review-attempts.mjs`). Why: the old first limit of 6,000 cut off long reviews, and 11 heads in the week to Dec 2 never got a verdict.
- **Whole-file rewrites:** a hook on the worker's `Write` tool refuses to replace a tracked file of 200 lines or more when over 10% of its code (and more than 10 lines) would be in neither the new version nor another file the imp changed (`write-guard.mjs`). Refactors go through: moved, reformatted or reordered code isn't lost. The refusal shows some of the lines that would go and points to `Edit`. Why: on .github#560 an imp rewrote `dispatch.mjs` from memory and dropped 413 lines of code. Kill switch: `IMPS_WRITE_GUARD=0`.
- **Needless rewrites:** after a `Write` over an existing file, a hook tells the imp when it changed nothing, or changed under a quarter of a file of 60 lines or more, and points to `Edit` (`rewrite-note.mjs`). It never refuses. Why: in 90 runs (2026-12-26 → 12-27) 60 of 193 rewrites changed nothing, and rewriting took about a quarter of the model time of runs that mostly ended at the 15-minute limit. Kill switch: `IMPS_REWRITE_NOTE=0`.
- **Broken code after an edit:** a hook after the worker's `Edit` and `Write` parses the changed file and tells the imp at once when it has a syntax error (`syntax-guard.mjs`: .js/.mjs/.cjs, .json, .py) a relative import that names a missing file or export, or a call in an ES module of a name it never imports or declares (`import-check.mjs`). It never runs the code, says nothing about a problem the file already had at HEAD, and stays silent when unsure. Why: at least 12 of the 27 runs that ended red on 2026-12-26 had broken syntax or a bad import, and learned it only from a slow test run. Kill switch: `IMPS_SYNTAX_GUARD=0`.
- **Failed edits:** when an `Edit` fails because `old_string` is not in the file, matches more than once, or equals `new_string`, the run's proxy (`think-cap.mjs`) adds the file's current lines to the error the model reads (`edit-help.mjs`). For a wrong `old_string` (missing, or equal to `new_string`) the failed call and its result are replaced in the model's history by that note, so there is no call to copy; only for files in the worktree; the ledger still counts the failure, and `metrics.thinkCap.editHelp` counts how often it helped. Why: 391 edits failed this way in 64 runs (2026-12-24 → 12-27), and 139 times the next move was another failed edit. A hook cannot do this: Claude Code runs none when `Edit` rejects its own input. Kill switch: `IMPS_EDIT_HELP=0`.
- **Line endings:** every git the kit starts, and the imp's own, uses `core.autocrlf=input` (`git-lf.mjs`), so a worktree on Windows has the files CI has. Why: ats-fill's source-comparing tests fail on untouched main with CRLF files, so no fix round on ats-fill#334 could pass. Kill switch: `IMPS_GIT_LF=0`.
- **Long prompts:** a prompt over 16,000 characters goes to `claude -p` through stdin, because Windows refuses a command line over 32,767 characters and the run ended as `spawn-failed`.
- **Search limits:** the dispatcher spaces its `gh search` calls 2 s apart. If GitHub answers with its secondary rate limit, it waits 60 s and repeats the search, at most twice. The closed-issue label cleanup runs at most hourly (`~/.imps/label-cleanup-at`). Why: on Dec 2 the burst of about 20 searches per tick was blocked, and the error crashed every tick before it picked work. Kill switch for the pacing and retries: `IMPS_SEARCH_PACE=0`.
- **Model swaps:** a run keeps going when the router swaps between models whose families are all in `expectedModelFamilies`, before or after edits, and the gate judges the result. A swap to a model outside the list after edits still stops the run, unless the router is flapping. Why: on Dec 2, 42 of the 45 runs started between 08:00 and 11:59Z were stopped by a model swap, mostly between two approved Nemotron models. Kill switch: `IMPS_SWITCH_TOLERATE=0`.
- **Scope map:** every imp prompt gets a "Files in scope" section, built from the worktree in `scope-map.mjs`. Each `allow:` entry is listed with its line count and an outline of symbols with line numbers. Symbols the brief names are starred, missing files are flagged, directories list their files, and nothing outside the worktree is mapped. The section also tells the imp it has no GitHub or web access. Why: the real explore loops on Dec 1-2 read 2,600-line files from the top or guessed paths (16 missing-path errors). Kill switch: `IMPS_SCOPE_MAP=0`.
- **Readiness hold (GitHub reads):** `briefProblem` rejects a brief that sends the imp to read issues, PRs, comments or imp-run records, for example "the sample issues' gate reasons" or "Read the newest `<!-- imp-run -->` record on each". The imp has no GitHub or web access, so the evidence has to be in the brief. The felguard and RSI brief writers now inline it: felguard's latest triage reason for each sample, and the ledger's gate-reason counts. This matched 20 of 517 past briefs, all of them true positives. Kill switch: `IMPS_BRIEF_GHREAD=0`.
- **Progress nudges (same opt-in):** `progressNudge` sends at most one **edit** nudge, when half the no-edit budget (default turn 10 of 20) has passed with no Edit/Write, and at most one **budget** reminder at 75% of `maxTurns`. Each names the turns left and says to make the brief's change, run the runtest command and commit. They never contain paths, inputs or output. Why: passing runs edit by turn 4 (p50) and 9 (p90), while 41% of failed runs (2026-11-17 → 12-01) never edited and were stopped at turn 21. Remaining-turn reminders improve solve rate in [More with Less (2025)](https://arxiv.org/pdf/2510.16786). Kill switch: `IMPS_PROGRESS_NUDGE=0`.
- **runtest memo:** when no file has changed since the last runtest call, runtest returns that call's result straight away with a note to edit first. "No file changed" means the same HEAD, tracked diff, untracked file contents and brief commands. Infra exits (124-127, 130, 137, 143, 217) are never replayed. A result is stored only if the test left the tree unchanged, and the memo lives in the worktree's git dir. Replays are counted as `testRepeats` in the imp-run record. Why: on Dec 1-2, failed runs called runtest 74 times, 21 of them in runs that never edited a file. Kill switch: `IMPS_RUNTEST_MEMO=0`.


## Merge attribution and owner review

Every agent-initiated squash merge must include a commit-body trailer identifying the actor:
- Imp automation: `Merged-by-agent: imp-<machine>` (use the machine recorded for the run; never invent an identity).
- Interactive agents: `Merged-by-agent: <ChatGPT|Claude|Grok>`.

Preserve the original squash commit list and every distinct `Co-Authored-By:` trailer when supplying a custom merge body. Do not replace existing attribution with the agent trailer alone.

Sensitive changes require explicit owner approval before merge: `.github/workflows/**`, `**/auth/**`, `**/security/**`, `SECURITY.md`, lockfiles, or PRs labeled `security`/`auth`. The owner approval marker is `owner-approved`. CI green is not a substitute for owner approval on these paths.

## Failure point on failed runs

Every failure comment (gate fail, retry-with-feedback, free no-op retry) ends with a **Failure point** line and one machine-readable `<!-- imp-run {...} -->` record (`failurePointBlock` in `diagnostics.mjs`). The phase is one of `router` (model switch or `<synthetic>`), `explore` (no Edit/Write before the run stopped), `commit` (edited, never committed), `test`, `lint`, `scope` or `unknown`. The record holds counts and tool names only: turns, first-edit turn, tool counts, error kinds, the last six tool names, runtest calls, diff lines and files, test/lint exits and minutes. Never tool inputs, paths or command output. Before this, a failed run's comment said only "N turns, M tool errors", so failed runs could not be compared with passing ones from GitHub.

**npm ENOTEMPTY (exit 217).** npm exits 217 when another npm is rewriting the shared `imp-nm-<repo>` node_modules volume. Before each test/lint step, the gate (up to 5 min) and `runtest.mjs` (up to 90 s) wait until no running container mounts that volume (`waitForFreeVolumes`; `IMPS_VOLUME_WAIT=0` turns it off). This covers a container left running after a timed-out runtest call, and a second imp in the same repo. If npm still exits 217, they wait 45 s and run the step once more, and the diagnostic summary names the exit instead of "unavailable". Kill switch: `IMPS_ENOTEMPTY_RETRY=0`; wait: `IMPS_ENOTEMPTY_WAIT_MS` (gate only).

## Priority

1. **Score:** `wsjf.mjs` ranks `imp:ready` issues by `(repo tier value + work urgency) / job size`, deterministically from `repo-tiers.json`, labels and title. No model call.
2. **Tier value:** Tier 0 = 3, Tier 1 = 5, Tier 2 = 3, Tier 3 = 1; a repo not listed is in `defaultTier` (2).
3. **Urgency:** security, vulnerability or broken prod deploy 8; bug (`fix`, `bug`) or red `main` CI 5; feature (`feat`) or blocking fix 3; refactor, test gap, docs, chore or default 1. The highest match wins.
4. **Size:** 1 for small (`size:s`, or at most 150 lines), 2 when unknown, 5 for an epic, split parent or 400+ lines.
5. **Order:** repos with a human PR open or a recent commit still wait; inside each group the higher score goes first, then `bot:review`, bugs, oldest. `groom-det.mjs` promotes in the same order.
6. **Dispatch cap:** while a Tier 1-2 product repo has work ready, a `budget` repo (`nitsuah/.github`) holds at most `max(minSlots, floor(share * max))` imp PRs in flight, counting open ones. Urgency-8 work is never capped.
7. **Kill switch:** `IMPS_WSJF=0` restores the old order and no cap.

## Feeder

`feed.mjs` files narrow issues with ready briefs when the queue runs low. The model picks the work and drafts it; code decides everything else. A draft that fails a check is dropped with its reason in `~/.imps/feed.jsonl`. It is never filed as a held draft.

0. **Paused by default** (`DEFAULTS.feedPaused`): `feed.mjs` prints one line and exits 0, and `feed-trigger.mjs` does not start it. Resume: `IMPS_FEED_PAUSED=0`, `"feedPaused": false` in `~/.imps/config.json`, or `--force`. Tier throttle: Tier 1-2 only, Tier 3 only when those filed nothing, never Tier 0 (`feed-tiers.mjs`, `repo-tiers.json`).

1. **When:** the main dispatch cycle starts it (`feed-trigger.mjs`), at most once every `feedEveryMinutes` (60), and only if fewer than `feedBelow` issues an imp could run are ready (excluded repos do not count), the daily cap is not used up, the router circuit is closed, and, once the last hour has at least 4 runs, under half of them hit infra failures (fewer runs are too few to judge). Feeding a failing router burns issues. It plans several repos at once (`feedLanes` in `capacity.mjs`: 1 to 6 by free memory, or `feedLanes` in `config.json`) and skips a repo that already has `feedReadyPerRepo` (2) `imp:ready` issues.
2. **Source 1, TASKS.md:** an unchecked item that does not need the owner, a screen, a deploy or research, and has no security term. The edit is FIND/REPLACE blocks in 1 or 2 existing source files. Each FIND must match its file exactly once, and the edit stays within 60 lines.
3. **Source 2, slices of big work:** an open issue labelled `imp:split`, filed by the owner, comes before everything else. felguard adds that label when retries and a sharper brief did not land an issue, and anyone may add it by hand. A TASKS.md item the picker finds too big is sliced the same way. The slicer is told which folders hold tests and source files. Before the slice is checked, a READ path that is not there is dropped, and so is a test or new file listed twice. The model plans only the next slice: an edit to 1 or 2 files, or one new module of at most 120 lines, with a test. The next slice is planned when that one merges, from the code as it then is. It stops after 8 slices, or when a slice fails. A refused slice plan is retried the next pass with the reasons it was refused, up to 3 times; then the issue loses `imp:split`, gets `felguard:needs-austin` and a comment with the three reasons. Notes the owner wrote on the issue go into the slice prompt and win over its text. A tastemaker plan is refused when a step names no file, a folder that is not there or a file imps may not touch: the plan would wait at that step for good. The tastemaker retries a refused spec the same way, and tries up to 3 repos a pass. A finished `imp:split` issue gets a comment and loses the label; closing it is the owner's call. Felguard also files one (with `taste`) when it rescopes a stuck issue. Its other decisions are labelled `felguard:decided` (with `parked` for a parked one); the owner vetoes by reopening, removing either label or commenting `veto` (`imps/README.md`, Felguard).
4. **Source 3, untested modules:** a module of 20 to 250 lines that no test file is named after and that runs without a browser. Test only: the brief allows one new test file and nothing else.
5. **Commands** are copied from a brief that merged in the same repo, with only the file names changed. The model never writes a command.
6. **Never touched:** CI, dependency, lock and dot files.
7. **Tests:** 2 to 8 named cases with exact results.
   - **Shape repairs** (`feed-repair.mjs`), made before the checks and only where one reading is possible: a new file written after a closed, empty FIND/REPLACE block; `<<<<<<< REPLACE` used as the middle line; `SEARCH` for `FIND`; the prompt's `===` heading copied into a `FILE:` line; a missing end line before the next block or `TESTS:`; a missing `FILE:` line when the FIND is in exactly one picked file, once; a title scope that is a path or has spaces, or a subject over 90 characters; a FIND that differs from exactly one place in the file only by one common indent (the edit is re-indented to it). A relative import an edit adds must lead to a file in the repo (or the one it creates).
8. **Planner:** picks, slices, edits and the second review come from a read-only `claude -p` run through 9router (`planner.mjs`), in a throwaway checkout of the newest default branch. It may read and search, not change or run anything. When it gives no usable answer, one plain 9router call answers instead. Test-only briefs always use the plain call. The plain call waits at least 7 minutes (9router takes about 6 to leave a dead upstream), asks again after a timeout or chat error, and, after two answers that reasoned to the limit with no text, once with reasoning off. An `error` line carries `call`: prompt size, limit, effort, time, served model. `feed.jsonl` and `feed.json` say who planned each issue (`runner`, `chat` or both). Kill switch: `"feedRunner": false` in `config.json`, or `IMPS_FEED_RUNNER=0`.
9. **Review:** the brief must pass `promotionVerdict` with the owner's keyword exemption off, then a second model call that has to answer `VERDICT: ok`.
10. **Feedback:** a repo stops being fed for 3 days when 2 of its last 3 fed issues failed. The skip line names them, when the pause lifts and what would lift it sooner.
12. **File-split epics** (`feed-epic.mjs`): after the `imp:split` issues, an owner's `imp:epic` issue titled `refactor: split files over …` gets one child at a time: for the first P1/P2 code file in its index still over 800 lines, the planner names top-level declarations (at most 400 lines) to move verbatim into one new module beside it. Code checks every name is declared there, the new path sits beside the file with the same extension, and the test fits the recipe. The brief is a `move: true` brief (the gate counts the move against `maxMovedLines`): move, re-export, change no logic. There is no drafter or critic for it. A refused plan is retried like a slice.
11. **Tastemaker** (`tastemaker.mjs`, opt-in `"tastemaker": true`): when a pass finds nothing in a repo, the planner makes the product or design call for one waiting TASKS.md item: a concrete decision, in and out of scope, 3 to 6 acceptance lines and 2 to 8 ordered slices. Code refuses a hedge, and anything about money, hosting, deploys, accounts, secrets, legal terms or personal data; a second call reviews it. It is filed as an `imp:split` + `taste` issue, and its slices may make the visual changes it states. One per pass, `tasteDailyCap` (3) a day. The owner vetoes after: edit the decision, add `taste:veto`, or close it.

Kill switch: `"feed": false`, or remove the key. `IMPS_FEED=0` stops only the dispatcher's trigger.
