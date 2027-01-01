# Imps

Headless Claude workers (via [9router](https://github.com/nitsuah)) that turn **one GitHub issue into one small PR**. The contract is [`STANDARD.md`](./STANDARD.md). Defaults live in one place: [`defaults.mjs`](./defaults.mjs).

Sibling system: [`../journeys/`](../journeys/) — nightly Playwright tests that file `bot:journey` / `bot:review` issues with **no AI at night**. Imps fix the small diagnosed ones; green journey nights confirm the fix.

**One warlock per machine, many imps per machine, many machines.** The warlock is the single `dispatch.mjs` cycle; the imp-runner is the kit it executes; imps are the workers. Read [`WARLOCK.md`](./WARLOCK.md) before installing on a second machine, and run `node imps/warlock.mjs` when the queue looks stuck.

## Fresh machine (Windows — first class)

```powershell
# From any clone of nitsuah/.github (or after cloning it once):
gh repo clone nitsuah/.github $env:TEMP\github-kit
pwsh -File $env:TEMP\github-kit\imps\setup.ps1
```

That:

1. Checks node, git, `gh auth`, Docker, and 9router reachability (prints fixes if anything is missing).
2. Installs a **detached** kit at `%LOCALAPPDATA%\imps-runner` (override with `-RunnerPath` or `$env:IMPS_RUNNER`).
3. Clones `nitsuah/.github` into `%USERPROFILE%\code\.github` (`IMPS_CODE`) for **kit self-work** — imps never edit the runner checkout.
4. Keeps durable state in `%USERPROFILE%\.imps` (ledger, locks, logs, config) — **never** wiped by update/re-run.
5. Writes `hourly.cmd` + `label-watch.cmd` and registers `imps-dispatch` (hourly :07, plus 2 min after logon) and `imps-label-watch` (every 5 min).

Kill switches: `-SkipLabelWatch` / `IMPS_LABEL_WATCH=0` / config `"labelWatch": false`. `-SkipTask` installs the kit only.
The **groomer** is opt-in: setup registers `imps-groom` only with `-WithGroomer`. It drafts briefs every 3 hours and promotes only the ones that pass its safety checks (see [Groomer (opt-in)](#groomer-opt-in)).

```powershell
pwsh -File $env:LOCALAPPDATA\imps-runner\imps\doctor.ps1   # health check (incl. topology)
pwsh -File $env:LOCALAPPDATA\imps-runner\imps\update.ps1    # pull latest kit into the runner
pwsh -File $env:LOCALAPPDATA\imps-runner\imps\uninstall.ps1 # remove tasks; keeps state
```

## Add a machine (Windows)

Add as many as you like, in any order; none is special and none has to be told about the others. Two kinds:

- **Full** (`-Main`): its own 9router, every loop. Full machines elect one at a time to file, review and merge ([Several full machines](#several-full-machines)). Use this for a desktop that stays on.
- **Worker** (`-RouterUrl`): only runs imps, through a full machine's 9router, and stops when that machine is off.

On the new PC, in the PowerShell it came with (not as Administrator), for a full machine:

```powershell
irm https://raw.githubusercontent.com/nitsuah/.github/main/imps/bootstrap.ps1 -OutFile $HOME\imps-bootstrap.ps1
powershell -ExecutionPolicy Bypass -File $HOME\imps-bootstrap.ps1 -Main
```

It makes 9router's `.env` with random secrets (`code\9router\.env`; its `INITIAL_PASSWORD` is the first sign-in password). In that 9router you then need a model combo named `MAX` and an API key: import the database exported from another full machine, or add your providers and make both. After an import, connect each provider that uses a browser sign-in again on this machine: two machines refreshing one login can sign each other out. Providers with an API key need nothing. A 9router that already runs on this PC is used as it is. Otherwise 9router runs as a pinned release that only this PC can reach (`code\9router\docker-compose.override.yml`). To let workers use it, delete the `ports` line there and run `docker compose up -d`. To take a newer release, change the pins in `install/router-here.ps1`, delete that file and run `-Main` again. For a worker:

```powershell
irm https://raw.githubusercontent.com/nitsuah/.github/main/imps/bootstrap.ps1 -OutFile $HOME\imps-bootstrap.ps1
powershell -ExecutionPolicy Bypass -File $HOME\imps-bootstrap.ps1 -RouterUrl http://<control PC name>:20128
```

[`bootstrap.ps1`](./bootstrap.ps1) installs WSL 2, Git, GitHub CLI, PowerShell 7, Node, Docker Desktop and Claude Code and signs `gh` in. It stops when something needs you (BIOS virtualization, a restart, the Docker terms) and says what: do that and run the second line again, until it says **joined**. Then restart once, sign in and prove it end to end: `pwsh -File $env:LOCALAPPDATA\imps-runner\imps\doctor.ps1 -Live` (a scheduled task sees the router and tools, a container runs, the model replies, the heartbeat issue is written). Scheduled tasks run only while you are signed in. If the name does not resolve from the new PC, use the control PC's IP address.

**On its own model, without the control PC's 9router:** run motor-pool's `scripts/model-node.ps1` on the new PC, then add `-LocalModel` in place of `-RouterUrl`. When the kit has `model-trial.mjs`, join runs it on that model; one that does not pass for code leaves the PC with `"roles": []`, and it lends the model for reviews instead (`model-node.ps1 -RouterIp <control PC>`).

### Bring a full machine's history to a new PC

On the old one, when no imp is running: `pwsh -File $env:LOCALAPPDATA\imps-runner\imps\install\handoff.ps1` packs history, settings and task definitions into `~/imps-handoff` (no secrets). In its 9router dashboard, export the database. Take that folder, the export and `code\9router\.env` across yourself, then on the new PC:

```powershell
powershell -ExecutionPolicy Bypass -File $HOME\imps-bootstrap.ps1 -Main -From <folder>\imps-handoff
```

`-Main` starts 9router there, copies the state in with the new paths and runs every loop. It stops and says what to do when the imported database or the key is missing: do that and run it again. The old PC may keep running. To retire it, run `uninstall.ps1` there and label its heartbeat issue `imps:retired`.

`join.ps1` checks the hardware, machine name and router, asks once for the 9router key (hidden), writes a worker-only `config.json` (`"roles": ["dispatch"]`), gives Docker 60% of the memory, clones the repos and runs `setup.ps1`. It keeps any file that already exists. Lanes size themselves to the machine (`capacity.mjs`: one per 3 GB of memory and 2 threads, 2 to 14, fewer when memory is short); `concurrency` in `config.json` overrides that. Turn off sleep on it (a claim that stops beating for 90 minutes is released). Leave with `uninstall.ps1`.

A worker with only a local model (no 9router, so no `MAX`) names it in `~/.imps/config.json`, with `NINEROUTER_URL` and `NINEROUTER_KEY` set to its endpoint and token:

```
{ "model": "qwen3-coder:30b", "modelContext": 65536 }
```

- `model` (`IMPS_MODEL` wins) replaces `MAX` in every request: health probes, imps, fix rounds, reviews, briefs and the CLI's background model names. No pinned router ids are asked for.
- `modelContext` is the model's context window in tokens. It goes to the CLI as `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (default 120,000; `IMPS_CLI_CONTEXT_TOKENS` wins).
- Such a machine refuses `security-program` work, which stays on `MAX` machines.

## Stop the fleet

| To | Run (in `$env:LOCALAPPDATA\imps-runner`; `~/.local/share/imps-runner` on Linux) |
| --- | --- |
| stop every machine | `node imps/fleet-stop.mjs on "reason"`, or open an issue titled `imps fleet stop` in `nitsuah/.github` (works from a phone) |
| resume every machine | `node imps/fleet-stop.mjs off`, or close that issue |
| check | `node imps/fleet-stop.mjs status` (exit 0 running, 3 stopped) |
| stop or resume this machine only, no GitHub needed | `node imps/fleet-stop.mjs local on` / `local off` |

Only an issue opened by `nitsuah` (or a login in `config.json` `stopAuthors`) counts, and every kit machine's `gh` is signed in as the owner. One machine: `node imps/fleet-stop.mjs on --machine NAME` (and `off --machine NAME`), from any machine, or open an issue titled `imps stop: NAME` with the name its heartbeat issue shows; close it to resume. A stopped leader hands the lead over.

Each cycle checks it first and each claim checks it again; a stopped machine claims, files, reviews and merges nothing, and one that cannot read GitHub counts as stopped. An imp already running finishes and may open its PR. The wrappers still update the runner, so a fix reaches a stopped machine. A machine has this once its runner has updated to a kit that contains it.

## Fresh machine (macOS / Linux)

```bash
gh repo clone nitsuah/.github /tmp/github-kit
bash /tmp/github-kit/imps/setup.sh
```

Same four steps, same layout (`~/.local/share/imps-runner`, `~/.imps` state). Scheduling is a crontab when `crontab` exists (`7 * * * *` plus `@reboot sleep 120`), and a **systemd user timer** (`imps-hourly.timer` at :07 and 2 min after boot, `imps-label-watch.timer` every 5 min) otherwise — run `loginctl enable-linger "$USER"` so the timers survive logout. If neither exists, setup says so instead of half-succeeding.

## Configure 9router (new machine)

Keep the router URL and key in **OS user-level environment variables**, not in `~/.claude/settings.json`. The router-specific names win, and the generic `ANTHROPIC_*` names in the ambient environment are distrusted (a desktop session often has `ANTHROPIC_BASE_URL=https://api.anthropic.com`). Exact order, first hit wins:

- **URL:** env `NINEROUTER_URL` (`/v1` added if missing) → `settings.json` `env.ANTHROPIC_BASE_URL` → `settings.json` `env.NINEROUTER_URL` (`/v1` added) → env `ANTHROPIC_BASE_URL` (only if its host is not `anthropic.com`) → `http://localhost:20128/v1`.
- **Key:** env `NINEROUTER_KEY` → `settings.json` `env.NINEROUTER_KEY` → `settings.json` `env.ANTHROPIC_API_KEY` → env `ANTHROPIC_API_KEY` (only when the URL itself came from env `ANTHROPIC_BASE_URL`).
- **Guard:** a URL on `anthropic.com` is never used and no key is sent to it; the kit falls back to the default URL with no key, so the probe fails loudly.

Existing machines that only have `settings.json` keep working, and `settings.json` may be missing or have no `env` block. Only the resolved URL and key reach an imp's environment (nothing else from your session). `doctor.ps1`, `setup.*` and `warlock.mjs` say where each came from and never print the key; `doctor.ps1` also tells you when a key is saved at User scope but not set in the current session.

Windows (PowerShell; the prompt keeps the key out of history and the console):

```powershell
[Environment]::SetEnvironmentVariable('NINEROUTER_URL', 'http://localhost:20128/v1', 'User')
$k = Read-Host 'NINEROUTER_KEY' -AsSecureString
$plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($k))
[Environment]::SetEnvironmentVariable('NINEROUTER_KEY', $plain, 'User'); Remove-Variable plain, k
```

Task Scheduler tasks only see new user variables after you **sign out and back in** (or reboot); open a new terminal for interactive shells. Then run `doctor.ps1`.

macOS / Linux: `export NINEROUTER_KEY=...` (and optionally `NINEROUTER_URL`) in `~/.profile` (login shells; cron does not read it, so prefix the crontab line or use `environment.d`), or for systemd user timers put `NINEROUTER_KEY=...` in `~/.config/environment.d/imps.conf` and re-login. Keep that file `chmod 600`. `setup.sh` reports where it found the URL and key.

### Served-model identity guard

The router answers with the model that actually served a request. Set the family you expect (`~/.imps/config.json` `"expectedModelFamilies": ["nemotron"]`, or `IMPS_EXPECT_MODEL_FAMILY=nemotron`) and `imp.mjs run` makes one minimal probe (`max_tokens: 1`) before it reserves quota or creates a worktree. The served id is read from the response body `model` field, else an `x-served-model` / `x-model` header (both accepted until the real 9router field is confirmed with one local `curl`). If the served model is a different family (for example `glm-4.7-flash` for a Nemotron expectation) the run stops with `served model mismatch`, and dispatch puts the issue back on `imp:ready` without consuming an attempt. A router that is unreachable or returns no model id is reported, not treated as a mismatch. With no expectation configured nothing is probed. Logic and fixtures: `served-model.mjs` / `served-model.test.mjs`.

With expected families set, a run no longer asks the router for a combo such as `MAX` (a combo can fall through to a free auto-router that serves anything). It asks for the first concrete id in `pinnedModels` (`defaults.mjs`, or `~/.imps/config.json` `"pinnedModels"`) whose family is expected, and Claude Code's background model names are pinned to the same id. A model with three straight failed gates in 6 hours is benched in favour of the last known good one. `"pinModels": false` goes back to the combo, and `"fallbackModels"` (for example `["nvd"]`) lists combos or ids probed after it, in order, when the combo is down or exhausted; the first that serves an expected family runs (`comboCandidates`). A failed run with more than 10 tool errors is retried once, in the same claim, on another pinned model that has passed a gate; with none, there is no retry. Logic: `model-pin.mjs`.

## What lives where

| Path | What | Reset by updates? |
| --- | --- | --- |
| runner checkout (`imps-runner`) | the kit — code only | **yes**, `reset --hard origin/main` every cycle |
| `IMPS_CODE` clone (`~/code/.github`) | base for kit self-work worktrees | no (fetched only) |
| `~/.imps` (`IMPS_HOME`) | ledger, logs, locks, `config.json`, `model_quota.json` | **never** — machine state |

Quota is machine state on purpose: the runner is reset every cycle, so a counter there could neither survive a cycle nor stop the fleet. It refills on a rolling window (`quotaPerWindow` / `quotaWindowMs`).

**Deploying several machines:** the wrappers pull `origin/main` themselves, so a merged kit change reaches every machine on its next cycle. A failed reset aborts non-zero, and `imps/preflight.mjs` runs first, so a stub or truncated checkout fails loudly instead of no-op'ing. The two things auto-update does *not* cover — the generated `hourly.*` wrapper (re-run setup when `warlock.mjs` says it is stale) and `~/.imps` state — are both checked by `warlock.mjs`. Turn on `"heartbeat": true` in `config.json` (or `IMPS_HEARTBEAT=1`) and each machine updates one issue, `imps heartbeat: <machine>`, so "alive and current" is one `gh issue list`.

## How it runs (event-driven design)

```
hourly (:07) + label-watch (*/5) ──► dispatch.lock? ──► 9router MAX probe
                                         │ no                │ down → skip
                                         ▼                   ▼
                                    fix-sweep open `imp` PRs (≤2 rounds → imp:needs-human)
                                         │
                                    pick imp:ready issues (quiet repos, bot:review first)
                                         │  caps: max / per-repo / wip / daily-cap / cooldown
                                         ▼
                                    imp.mjs run → gate → pr → review
                                         │
                                    earned trust + every check green? → squash merge
                                         else leave open
                                         │
                                    demonguard (lingering imp PRs) → bugbot (early backup when
                                    CodeRabbit stalls: inline threads + `bugbot` status; can
                                    APPROVE and dismiss a stale CodeRabbit block, never a fresh one)
```

| Signal | Behaviour |
| --- | --- |
| Lock file `~/.imps/dispatch.lock` | Skip if held by a live pid; a dead pid, a pre-boot lock, or &lt; 3h age is cleared and the cycle runs |
| Sweep tick (`~/.imps/dispatch-sweep.lock`) | A tick that finds the main cycle busy (and no overflow to start) runs only the PR sweeps: release stranded claims, a fix-round check on each open imp PR that changed since the last look (or every 15 min, since red CI does not bump `updatedAt`; state in `sweep-seen.json`), then bugbot. It never picks or runs an imp and never waits out a router outage. The main cycle takes the same lock around its own fix sweep and bugbot, so the two never run at once. Kill switch `IMPS_SWEEP_TICK=0` / config `"sweepTick": false` |
| Salvage | A run whose final gate fails only on `tests exit N` / `lint exit N`, with committed in-scope work, is pushed as a **draft** PR labelled `imp:salvage` (issue → `imp:pr`) instead of being thrown away. The fix sweep feeds it the gate output, and the first round that passes the gate marks it ready for review. Bugbot and demonguard leave drafts alone, and demonguard hands a draft older than a day to a human. Kill switch `IMPS_SALVAGE=0` / config `"salvage": false` |
| 9router probe | Wait up to 10 min with backoff before giving up a cycle (boot, provider blip). The probe (`circuit.mjs routerHealth`) logs a reason (`timeout`, `refused`, `rate-limited`, `upstream-503`, `auth`, `no-key`) and 9router's `GET /api/health`, and runs again before each launch (`router-unhealthy` stops the cycle's remaining launches; `IMPS_PREDISPATCH_PROBE=0` skips it) |
| Circuit breaker | 3 consecutive router stalls on this machine (`infra` = router-stall / silent-timeout / transport / api-error) → pick nothing for 15 → 30 → 60 min (`~/.imps/circuit.json`, `circuit-open`/`circuit-close` events). Sweeps and heartbeat still run. Kill switch `IMPS_CIRCUIT=0` |
| Requeue pacing | router-switch parks are released at most `IMPS_REQUEUE_CAP` (default 2) per cycle, and none while the circuit is open |
| WIP / daily caps | Stop when the review pile or 24h run budget is full |
| Repo cooldown | 24h pause after two straight gate failures |
| Issue attempt cap | 2 failed/killed runs on one issue (since its latest brief) → `imp:needs-human` and one comment; a new brief comment resets it |
| One PR per issue | closed issue, open/merged `imp/<n>-*` PR, or a merged PR that closes it → skip; open duplicates of a merged fix are closed by the sweep |
| No-edit fail-fast | `noEditTurns` (default 12, `config.json` / `IMPS_NO_EDIT_TURNS`) tool calls with no edit → run ends `no-edit-timeout` |
| Router-stall watchdog | no assistant event within `IMPS_FIRST_REPLY_SEC` (default 600) or no model event for `IMPS_IDLE_SEC` (default 480) → run ends `router-stall`; `0` disables. The CLI's stderr tail (redacted, 2 KB) and `firstReplyMs`/`secPerTurn` go in the ledger and the `imp-run` record |
| Outcome alarm | the heartbeat issue shows runs tried / produced / infra over `IMPS_OUTCOME_HOURS` (default 6), the last success and the circuit. ≥2 runs tried and 0 produced → one `<!-- imps-heartbeat:stalled -->` mention + `imps:stalled` label; one recovery note clears it. Kill switch `IMPS_OUTCOME_ALERT=0` |
| `no-brief` | an `imp:ready` issue with no brief gets one explanatory comment (not repeated) |
| Label watch (default on) | Extra 5‑min tick for new `imp:ready`; lock still prevents overlap |

Defaults (from `defaults.mjs`): per-repo **6**, concurrency **4** (floats to what the machine carries, `capacity.mjs`), wip **12**, daily **60**, maxLines fallback **180**, auto-merge trust **3** clean merges.

## Ledger outcomes

`runs.jsonl` rows get `outcome` filled as PR state is observed: `open` → `merged` | `abandoned` (closed unmerged) | `closed-duplicate` (closed by the sweep). Each cycle reconciles up to 40 rows still `open`. Older rows may say `closed`. Rows also carry `authorModel` (first served model), and the PR body has an `Authored by model` line.

## Splitting files verbatim

`node imps/split-move.mjs <file> <start-end>[,..] <newfile> [--dry-run]` moves line ranges unchanged into a new module and wires it: the new file exports the moved declarations, the original imports what it still uses and re-exports what was public (ESM and TS; TS imports have no extension). It fails if a moved line differs from the original (whitespace-insensitive, apart from an added `export `) or if an `export { x }` has no binding. Move briefs (`move: true`) tell the runner to use it instead of retyping.

## Keep-both merges for CHANGELOG and TASKS

`imps/keepboth.mjs` is a git merge driver for `CHANGELOG.md`, `docs/CHANGELOG.md` and `TASKS.md`: sibling PRs that each add an entry merge to the union (ours first, then theirs, exact duplicates dropped, nothing deleted), and every other file still conflicts normally. It is switched on per command, never in repo config and never by editing the repo's `.gitattributes`: `node imps/keepboth.mjs args` prints the three `git -c` flags (driver, name, and `core.attributesFile` pointing at `imps/keepboth.gitattributes`). Worktree commands use `git $(node imps/keepboth.mjs args | tr '\n' ' ') merge origin/main`.

## Prove green before merge

Unit tests green is not safe to merge: workflows that run only on the merge to main, or behind a path filter, never ran on the PR. `node imps/prove-green.mjs <owner/repo> <pr> [--wait]` finds the active workflows that would run on a push to main but have no run on the PR head, dispatches them on the PR branch (`workflow_dispatch`; only side-effect-free workflows are dispatched: one that uses a secret other than `GITHUB_TOKEN`, asks for write permission, uses `environment:`, has a publish or push step, or is named like a deploy, pages, publish, release or sync workflow is reported `unprovable` and left for a human), and reports pass, fail, pending or blocked; a repeat call reads the same run, so it is idempotent. A main-only workflow with no `workflow_dispatch` is reported as blocked; `node imps/prove-green.mjs add-trigger <workflow.yml>` adds the trigger. Worked example, vhs #329/#330: the unit tests were green, but "Visual docs" (push to main only) and "Fill Review UI" (path-filtered) would have failed and both PRs were reverted. merge-sweep runs it before every merge and skips the PR until it passes; a failed lookup never blocks. Off switch: `IMPS_PROVE_GREEN=0`.

## Swarm ledger from GitHub state

`node imps/swarm-ledger.mjs <owner/repo> --since <iso> [--lead sonnet] [--notes "..."] [--write]` builds the swarm ledger line instead of freehand: swarm/* and imp/* PRs opened, merged and closed unmerged since the start, reverts (title starts with Revert), whether main's checks were red after each merge, runner passes, failures and relaunches from `~/.imps/pmo/swarm/<repo>-<id>*.log` (a log ends `exit=<code>`), and `lead_direct` (PRs with no runner log). Fields match lead.sh (`date, repo, lead, items, merged, runner_pass, runner_fail, runner_relaunch, lead_direct, blocked, notes`) plus `opened, closed_unmerged, reverts, main_red_after`. Without `--write` it only prints; with it, it appends to `~/.imps/swarm/ledger.jsonl`. The lead supplies `--notes` only.

## Repo leases (swarm and imps share repos)
`node imps/lease.mjs acquire <owner/repo> --holder swarm --ttl 6h` takes a lease: one open issue labelled `imps:lease` (title `imps lease`) in that repo, with `holder`, `machine`, `acquiredAt` and `expiresAt` in its front matter. `renew` pushes the expiry out, `release` closes the issue, `list` shows every lease. Acquire exits 0 when taken, 1 when another holder has an unexpired lease, 2 on an error; an expired lease is taken over and a comment says so. While a lease is unexpired, dispatch (picks and PR sweeps), felguard, both groomers and the splitter skip that repo, the same way they skip `excludeRepos` (which stays as the local override); bugbot still reviews the repo's PRs but never pushes autofixes to, acks or merges a `swarm/*` branch. One search per owner per cycle; a failed lookup logs and treats nothing as leased. Kill switch: `IMPS_LEASES=0` or config `"leases": false`.

## Several full machines
Any number of machines can have every role. All of them run imps; one at a time, the leader, also files, grooms, reviews, merges and starts swarms. `leader.mjs` elects it through one open issue in the kit repo (label `imps:leader`), at the start of every dispatcher tick:

- The leader renews its lead while it runs. If it is off, asleep or cut from GitHub, the lead expires within an hour and the next full machine to tick takes it. The old leader stands by when it returns. A leader whose 9router stays down for 10 minutes hands over too. It stops acting as leader 3 minutes before its lead runs out, so two never lead at once.
- Nothing needs setting: a machine with no `roles` can lead, a worker (`"roles": ["dispatch"]`) never does. Give each full machine its own 9router (`join.ps1 -Main`) and no machine depends on another.
- `node imps/leader.mjs status` names the leader; `release` makes this machine stand by for an hour. Each heartbeat issue says `leads the fleet`.
- Kill switch: `IMPS_LEADER=0` or `"leader": false` turns the election off on that machine, which then always has all its configured roles. Do that on one machine only.

Each machine's run history stays on it, so a new leader starts its daily jobs (RSI, the feeder's cap) afresh.

## Machine roles and the single merger
Two dispatchers may pick the same issue. Each posts its claim, waits 4 seconds and reads back: the oldest open claim keeps it, the other deletes its comment and moves on (`claim-race.mjs`, event `claim-lost`).

`roles` in `~/.imps/config.json` (or `IMPS_ROLES=dispatch,merge`) lists the loops a machine runs; the default is all of them, so a machine with no `roles` behaves as before. A loop whose role is off exits at once and prints one `role-off` line. Roles: `dispatch` (the dispatcher), `warlocks` (felguard, both groomers, the splitter, the feeder, RSI, the lockfile lane and guard-pin PRs), `bugbot` (review and sweep), `merge`, `swarm` (`swarm.mjs`) and `vuln` (reserved for the vuln pipeline; nothing here checks it yet). Suggested layout: a control-plane machine runs `dispatch`, `warlocks`, `bugbot` and `merge`; a swarm machine runs `swarm` only (its leads take repo leases, see above); a vuln machine runs `vuln` only.

Every merge in the kit (bugbot unjam, an imp's own auto-merge, the PMO merge pass, demonguard) goes through `mergePr()` in `merge.mjs`, which needs the `merge` role. On any other machine the PR is only labelled `imps:merge-ready` and the loop logs it as deferred; the machine with the `merge` role merges it.

`merge-sweep.mjs` is the deterministic merge train: hourly (started detached by the dispatcher's label-cleanup stamp, merge role only) it walks every non-archived, unleased repo in tier order and merges each open non-draft PR whose checks are all green, that is mergeable, and that has no unresolved non-bot review thread. It merges one PR per repo per run, asks `@coderabbitai approve` once for a stale CodeRabbit block whose threads are all resolved (25 per repo per hour), hands a PR whose only red check is the risk guard to `risk-ack.mjs` (acknowledge or `needs-human`; `IMPS_RISK_ACK=0` turns it off; preview one with `node imps/risk-ack.mjs <owner/repo> <pr> --dry-run`), and leaves `swarm/*` branches pushed in the last 2 hours to their lead. Never `--admin` or `--auto`. Preview with `node imps/merge-sweep.mjs --dry-run`; log at `~/.imps/merge-sweep.jsonl`; `IMPS_MERGE_SWEEP=0` turns it off. No kit merge path merges a PR labelled `security-review`; remove the label to release it. It also holds a PR that carries `needs-human`, `imp:needs-human` or `imp:failed`, and one whose newest imp review says "Changes needed" until something answers it: a later commit (not a merge of the base), a fix-round reply to a review finding, or an owner comment starting `<!-- imp-decision -->`.

## Auto-merge safety

After review **approve**, the runner waits until **every** check returned by `gh pr checks` is finished and green for two consecutive polls, re-checks once more, then **squash-merges immediately**. It does **not** use `gh pr merge --auto` (that only waits for *required* checks — the stash#305 failure mode).

Per-repo **earned trust**: `max(local ledger clean merges, GitHub-seeded history)`. The seed counts past merged `imp` PRs whose checks were all green and that were not later reverted. Seed query errors **fail closed** (no auto-merge). Threshold: `DEFAULTS.autoMergeTrust`. Kill: `IMPS_AUTO_MERGE=0`.

### What needs attention

`node imps/agenda.mjs` prints, in one call, every red default branch, held issue and open PR with its reason and next command, and only what changed since the last call (`--all` for everything). `node imps/nudges.mjs` counts the maintenance work sessions still do by hand, from local Claude Code transcripts; it stores category names and daily counts only (`~/.imps/nudges.json`). RSI files the ones that stay above 60 calls a week, once a month each. Kill switch: `IMPS_NUDGES=0`.

### Stale holds and stranded issues

`unstick.mjs` runs just before each merge sweep, with no model. It removes a `needs-human` that bugbot's hand-back added once bugbot's own gate passes on the head (a label added by a person or the risk check stays), and it puts an issue whose imp PR was closed unmerged back to `imp:ready` (`imp:needs-human` after 2). One PR now: `node imps/unstick.mjs --pr owner/repo#n [--dry-run]`. Log: `~/.imps/unstick.jsonl`. Kill switch: `IMPS_UNSTICK=0`.

### Land one PR now

`node imps/land.mjs owner/repo#n` walks one PR to its merge: it releases a stale hold, gets a bugbot verdict when the risk class needs one, asks CodeRabbit to lift a stale block, has the risk check judge a red guard, waits for checks, and merges through the merge sweep's own rules. It stops with one line saying what is missing (exit 2) instead of guessing. When only review coverage is missing and you have read the diff, `--decision "what you checked"` records that on the PR and continues; it never overrides a red check, an open thread, a conflict, a person's change request or a hold. `--dry-run` shows the next step.

## Kit self-work loop

Each run should make the next one better. When RSI (or a human brief) targets the kit (`repo: .github`):

1. Work happens in a **separate git worktree** under `IMPS_CODE/.github-…`, never in the detached `imps-runner` checkout and never in the main `IMPS_CODE/.github` working tree.
2. The PR goes through the same gate, review, earned-trust, and auto-merge rules as any product repo.
3. After merge, `update.ps1` / the hourly wrapper resets the **runner** to `origin/main` so the next unattended cycle runs the improved kit.

## Self-improvement (RSI)

```powershell
node imps/rsi.mjs --dry-run
# enable on the hourly tick:
#   node imps/dispatch.mjs --rsi
#   or IMPS_RSI=1
```

`rsi.mjs` turns recurring gate failures, fix-loop `needs-human` spikes, and open `bot:journey` / `bot:review` issues into capped `imp:ready` issues with briefs (including kit briefs against `.github`). Kill switch: `IMPS_RSI=0` or `~/.imps/config.json` → `"rsi": false`. Still inside the normal gate / path deny / caps. Each run also checks whether earlier fixes worked (`rsi/effect.mjs`): a gate failure that is still common 3 days and 40 runs after its issue closed is filed again as `imp:needs-brief` with the before and after rates, at most 3 times. Close an issue as "not planned" to stop that. Results: `~/.imps/rsi-effect.json`.

## Priority: repo tiers and WSJF

The queue is ranked, not flat. `imps/repo-tiers.json` puts each repo in a tier (0 force multipliers = 3, 1 daily drivers and flagship = 5, 2 active tools = 3, 3 research and niche = 1; an unlisted repo is Tier 2, `defaultTier`). `wsjf.mjs` scores each ready issue `(tier value + urgency) / size` with no model calls: urgency is 8 for security, vulnerability or a broken prod deploy, 5 for a bug or red `main`, 3 for a feature or blocker, 1 for anything else (refactor, test gap, docs, chore); size is 1 for a small brief (`size:s`, <= 150 lines), 2 when unknown, 5 for an epic, split or 400+ lines. `pickIssues` runs the highest score first inside the usual rule that repos a human is working in wait, and the groomer promotes in the same order. Dispatch cap: while Tier 1-2 work is ready, `nitsuah/.github` keeps at most `max(minSlots, floor(share * --max))` imp PRs in flight (1 at the defaults: share 0.2, minSlots 1; `budget` in `repo-tiers.json`), except urgency-8 work. Kill switch: `IMPS_WSJF=0`.

## Feeder (opt-in, paused by default)

**Paused until the issue backlog is cleaned** (`feedPaused: true` in `defaults.mjs`): `feed.mjs` prints `feed: paused (...)` and exits 0, and the dispatcher does not start it. Resume with `IMPS_FEED_PAUSED=0`, `"feedPaused": false` in `~/.imps/config.json`, or `node imps/feed.mjs --force` for one run (`--dry-run` always works). Once resumed it files only into Tier 1-2 repos, and into Tier 3 only when a pass filed nothing there; Tier 0 is never fed (`feed` in `repo-tiers.json`; an explicit `--repo` is honoured).

`feed.mjs` refills a low queue: first from each repo's TASKS.md, then with test-only briefs for small modules no test covers. Turn it on with `"feed": true` in `~/.imps/config.json`; the dispatcher then starts it, at most once an hour, when fewer than `feedBelow` issues are ready (`IMPS_FEED=0` stops that). Try it first with `node imps/feed.mjs --dry-run [--repo name]`, which files nothing and prints the brief it would file. The rules are in [STANDARD.md](./STANDARD.md) under Feeder.

- Config: `feedBelow` (6: feed only when fewer issues are `imp:ready`), `feedPerRun` (4), `feedDailyCap` (16), `feedEveryMinutes` (60), `feedLanes` (repos planned at once: 1 to 6 by free memory), `feedReadyPerRepo` (2), `feedRepos` (default: every public repo with a merged imp brief it can copy commands from).
- Tastemaker (`"tastemaker": true`): when nothing in a repo is imp-sized, it decides one waiting product or design item and files it to be sliced, labelled `taste`; veto with `taste:veto`. Rules: STANDARD.md, Feeder 11.
- `~/.imps/feed.jsonl` has one line per filed issue and per skip, with the reason. `~/.imps/feed.json` remembers what was filed or refused (a refused task or module is tried again after 7 days).

## Groomer (opt-in)

`groom.mjs` drafts briefs every 3 hours, up to `groomDailyIssueCap` (25) a day, for open issues with no `imp:*` label that a trusted author filed (the owner, plus `groomTrustedAuthors`); no `bug`/`enhancement` label is needed. It skips untrusted, security/audit/design and epic or multi-phase issues before drafting, so they cannot use up the cap (`groom/groom-select.mjs`). The drafting prompt gets the repo file list (one `git/trees` call, images and build output dropped, capped at 400 paths), the files the issue names (up to 4, from the default branch) and the brief checklist, and it copies the test command and style of the repo's newest trusted brief. Each draft then goes through `groom/groom-promote.mjs`, which is fail-closed:

- **Promoted** (posted as a real `<!-- imp-brief -->` with `imp:ready`, so the next dispatch cycle runs it) only when all of these hold: the issue author is the owner or in `groomTrustedAuthors`; no security label; no security term (auth, token, secret, webhook, payment, crypto, session, permission, injection and similar) in the issue or the brief, unless the owner wrote the issue (filing it without a `security` label is the owner's call); brieflint finds no problem; `repo:`/`issue:` match; `maxLines` is within the cap; no `depends:`; the brief names its target file without hedging (no "(or similar …)" / "(or wherever …)"), at least one allow: path outside package.json/CHANGELOG/README/TASKS/ROADMAP and `docs/`/`tests/` is on the default branch, and every `npm` step in the test command runs where there is a package.json. The steps are walked in order, following `cd` (scoped to `( … )` subshells, with `.`/`..` resolved). A subdirectory goes in as `cd <dir> &&` inside `sh -c`, because `-w` must be `/app` for the sandbox shape. Those two existence checks only run when the repo tree is fetched in full; if the `git/trees` call fails or GitHub truncates the tree, only the hedge check runs, so they are a guard, not a guarantee; and every `test:`/`lint:`/`format:` is the sandboxed Docker shape (worktree at `/app`, the repo's own `imp-nm-<repo>` volume, an allowlisted `node`/`python`/`golang`/`rust` image, no other flags or mounts, no `$`, backticks, `%`, `!` or backslashes).
- **Held** otherwise: posted as an `imp-brief-draft` comment listing every failed check, with `imp:needs-brief`. Copy it as an `<!-- imp-brief -->` and add `imp:ready` to run it.

Because it writes to GitHub, the task is **off by default**:

```powershell
pwsh -File imps/setup.ps1 -WithGroomer   # registers imps-groom (every 3 h from 06:07)
$env:IMPS_GROOM = '1'; node imps/groom.mjs --dry-run   # one-off manual run: prints what it would promote or hold
```

- `groomEnabled()` is true only when `IMPS_GROOM=1`. The scheduled `groom.cmd` sets it itself, so the task is the opt-in.
- Without `-WithGroomer`, `setup.ps1` does not register the task (and removes a previously registered one).
- Config (`~/.imps/config.json`): `"groomAutoPromote": false` holds every draft; `"groomTrustedAuthors": [...]` adds issue authors; `"groomRequireQuiet": true` grooms only repos with no open PRs and no commits for `quietHours`; `"groomDailyIssueCap"` overrides the cap. `"groomOwnerKeywordHold": true` holds the owner's issues for security terms too.
- Kill switches: `IMPS_GROOM=0` / `false` (checked first in the wrapper), `-SkipGroomer` (deprecated; off is the default), or `~/.imps/config.json` `"groom": false`, which wins even when `IMPS_GROOM=1`.
- `warlock.mjs` reports the task as informational and does not fail when it is absent.

## Reviews and briefs on your own GPU

A spare GPU machine can serve a model for the imps (motor-pool `scripts/model-node.ps1`). Add it to 9router as an OpenAI-compatible provider, then name it in `~/.imps/config.json` as 9router lists it:

```
{ "reviewModel": "desktop/flint", "briefModel": "desktop/flint" }
```

- `reviewModel`: reading a PR's diff, for imp reviews and bugbot. Bugbot's short calls, `risk-ack` and private repos (`security-program`) stay on `MAX` (a machine with its own `model` setting refuses them). `briefModel`: the feeder and the groomer. Remove the key to go back to `MAX`.
- Imps, fix rounds and bugbot's auto-fix write code and always ask for `MAX` (`job-model.mjs`).
- A desktop that is off, slow or gives no answer is asked once, then `MAX` answers.

## What may this machine's model do?

A new desktop brings whatever free model it has. `node imps/model-trial.mjs [--model <id>] [--json] [--write]` asks it to do five small fixed tasks the way an imp would (same preamble, tools, guards and test command) and two reviews, graded by code alone. It needs Docker and about 15 minutes at most.

- `code` (exit 0): 4 of the 5 coding tasks passed. The machine may run imps.
- `review` (exit 3): only both review tasks passed. Use it for reviews and briefs.
- `none` (exit 4): neither. Exit 1 means no verdict: the endpoint, a rate limit or Docker failed.
- `--write` saves the result to `~/.imps/model-trial.json` (`IMPS_HOME`); `--keep` leaves the fixture repos and transcripts for reading.

## Felguard (resolve stuck work)

Each main cycle, after bugbot, `felguard.mjs` scans open `imp:failed` / `imp:needs-human` issues and PRs across the queue owners, classifies the blocker from the evidence (the `imp-run` record, kit marks, labels, checks) and applies the next rung of that class's remedy ladder (`felguard-lib.mjs`): requeue (router stalls, green-but-dirty gates), a sharper brief (`focusBrief`, brieflint-checked; a new brief resets the attempt count), rerun failed CI, update a conflicted branch, hand a PR back to the fix sweep, route visual/verification work to an agent lane, link kit work, or queue a lockfile bump. **A human is the last resort**: only a credential or dashboard login, a paid/billing or destructive account action, outreach in Austin's name, or hands on YOKAI/GHASTLY. Those go to one issue, **Felguard: needs Austin**, rebuilt each cycle with the exact ask. Trackers and checklists (title starting "Owner checklist", "Tracker" or "Epic", `epic`/`tracking` labels, the epic mark) are never listed.

- **Decides before it asks** (`felguard-act.mjs`): a machine step whose env var or `config.json` key is already set here is closed with that evidence (never a step naming the other desktop). An outreach match or a used-up ladder gets one 9router judge call: it stays with you, or is rescoped (narrower `imp:split` + `taste` child, parent closed), parked (`parked`) or closed. Credential, billing, destructive and unverified machine items always reach you. Each decision posts a record with its undo, adds `felguard:decided` and shows under "Decided for you (veto within 7 days)". Veto by reopening, removing `felguard:decided` or `parked`, or commenting `veto`; 2 vetoes of one kind in 14 days pause that kind, and the digest says so. Off: `"felguardDecide": false` or `IMPS_FELGUARD_DECIDE=0`.

- Bounded: `IMPS_FELGUARD_MAX` (default 6) items per cycle, at most 3 requeues, none while the circuit breaker is open.
- **Agent re-brief** (`rebrief.mjs`): when the sharper brief did not land it, one 9router call rewrites the brief from the gate failures and reviews since the last brief, the allowed files, the salvaged draft diff and `imps/memory/<repo>.md`. Code keeps the repo, issue and commands (only test file names may change) and runs brieflint before it posts. Up to 3 per issue, one per cycle; then the split, then the owner's digest. Off: `"felguardRebrief": false` or `IMPS_FELGUARD_REBRIEF=0`.
- **Dead imp PRs** (`felguard-dead-pr.mjs`): an open PR labelled `imp` that is `imp:failed`, or `imp:needs-human` with 2 fix rounds recorded, with no human comment or commit for 2 h (never on a leased repo or a `swarm/*` branch) is closed with an `<!-- imp-triage -->` note. Its findings (latest review blockers and majors, open threads, gate-fail reasons, last 3 human comments) are appended to the issue's latest brief as `### Known pitfalls (from PR #N)` in a new brief comment, `maxLines` is raised 25% when a gate said `diff N lines > M`, and `imp:pr` swaps for `imp:ready`. After 2 re-briefs of one issue it gets `imp:needs-human` instead. Logged as `dead-imp-rebrief`; `--dry-run` reports only. Off switch: `IMPS_DEAD_PR_REBRIEF=0`.
- Idempotent: an item whose state hasn't changed (signature ignores felguard's own labels/comments) is skipped.
- Learns: every triage, remedy and outcome (win / loss / stale) goes to `~/.imps/felguard.jsonl`; a remedy with ≥5 outcomes and <20% wins is skipped for that class, and a rung already tried on an item isn't repeated.
- Labels: `felguard:triaged`, `felguard:requeued`, `felguard:needs-austin`, `felguard:lane-visual`, `felguard:lane-verify`, `felguard:lockfile`, `felguard:decided`.
- Self-improves (RSI): a class that hits ≥3 items in 3 days, or whose ladder is exhausted on an item, becomes one `imps felguard: recurring "<class>" failures` issue in the kit repo with an `imp:ready` brief aimed at where that class is fixed (scaffolding, gate, brieflint, PREAMBLE prompt, fix sweep, lockfile lane). The imps open the PR through the normal gate, bugbot and CodeRabbit. `IMPS_FELGUARD_PROPOSALS` per day (default 1, `0` off). The `split` rung hands an item back to the groomer by clearing its `imp:*` labels.
- Lockfile lane (`lockfile-lane.mjs`, runs after felguard): for repos with a `felguard:lockfile` issue, and once a day for every other repo with npm alerts that no Dependabot PR handles (at most 2 repos a cycle), clones, tries `npm update <pkg> --package-lock-only`, then a scoped `overrides` entry (`"pkg@<vulnerable range>": "<patched>"`), re-reads the lockfile to verify, and opens one `felguard/lockfile-*` PR per repo. No model. Never crosses a major version unless `IMPS_LOCKFILE_ALLOW_MAJOR=1`. Kill switch `IMPS_LOCKFILE_LANE=0`.
- Kill switch: `IMPS_FELGUARD=0` or `"felguard": false` in `config.json`. Try it with `node imps/felguard.mjs --dry-run`.

## Recover a broken runner

```powershell
pwsh -File <any-checkout>\imps\setup.ps1   # repair/update in place
# or
pwsh -File <any-checkout>\imps\uninstall.ps1 -RemoveRunner
pwsh -File <any-checkout>\imps\setup.ps1
```

State in `~/.imps` survives. Only the detached kit checkout is reset to `origin/main`.

## Stash wrappers

Repos that call the kit through thin wrappers (`scripts/imp-run.ps1`, `.github/imps-config.yml`, `.github/imps-path.txt`) should point at the runner:

1. `$env:IMPS_KIT_PATH` = runner path, **or**
2. `<repo>/.imps/kit-path.txt` (gitignored) containing the absolute runner path, **or**
3. `kit_path` in `.github/imps-config.yml` (leave empty in git; set locally only).

**Vault playbook.** Stash sets `IMPS_VAULT_PROMPT` from `vault_prompt:` (e.g. `agent/prompts/IMPS.md`). The kit resolves it via `resolveVaultPrompt()` (env → `~/.imps/config.json` `vaultPrompt`) and surfaces it in `imp.mjs report`, `rsi.mjs` issue footers, and `doctor.ps1`. It is **not** injected into worker prompts (token cost). Setup accepts `-VaultPrompt` / `IMPS_VAULT_PROMPT` to persist the path in config for the hourly task.

**Obsidian repo memory.** Repo-local `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md` and contribution docs are the worker's first-line knowledge source. Stash/Obsidian MCP is an optional per-machine capability for agents that have the tools configured; it is not a runtime dependency. Use it for bounded semantic lookups (architecture decisions, cross-repo lessons, relevant prior incidents), then verify any actionable claim against the checked-out repo or GitHub. The Stash wrapper may also expose a vault path for local integrations. Never assume a remote worker can reach another machine's loopback MCP server.

No change to wrapper *CLI* contract is required if they already resolve `IMPS_KIT_PATH` → `imps/imp.mjs`. See STANDARD.md § Stash.

## Watching a run

Live view of the imps without a second window. `watch.mjs` is read-only (no writes, no network, no spawns) and reads only the tail of `~/.imps/dispatch.jsonl`, `runs.jsonl` and the running imps' transcripts, so it costs the same after a year of history.

**In a Claude Code session (status line).** Add to `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"$(tr -d '\\r\\n' < \"${IMPS_HOME:-$HOME/.imps}/kit-path.txt\")/imps/statusline.mjs\"",
    "refreshInterval": 5
  }
}
```

`statusline.mjs` prints at most three concise rows ([`statusline-pipe.mjs`](./statusline-pipe.mjs)): the **pipeline** (`queue → build n/cap → gate → review → ci → merge ▸ 24h ✓ ✗`; green flowing, dim empty, the stage whose oldest item is over its limit amber, then red at twice the limit, tagged `[bottleneck: ci 41m]`), the **agents** (`●` working, `○` idle, `✖` error or stale: warlock cycle older than 2 h, bugbot erroring, vuln train stopped; swarm shows `leads·runners`), and **attention**, only when something needs action (`N need you: ref ref +M · N to fix · K stale CI · N bugbot err/h`). Gate, review, ci and merge counts come from `~/.imps/statusline-prs.json` and show `–` while it is missing; when it is older than 120 s the render starts [`statusline-prs.mjs`](./statusline-prs.mjs) detached (lock file, `IMPS_STATUSLINE_REFRESH=0` turns it off) and never waits for it; swarm state comes from `~/.imps/swarm` and `~/.imps/pmo/swarm`. Everything is local files, no network. `--verbose` prints the older per-agent rows (warlock, bugbot, vuln, you, slow from [`bottleneck.mjs`](./bottleneck.mjs); see WARLOCK.md "Reading the status line"). `watch.mjs --statusline` still prints the older imps-only rows. Claude Code runs this under Git Bash on Windows, so `%VAR%` does not expand; the command resolves the kit from `kit-path.txt` (setup writes it with CRLF, hence the `tr`). Anything read from files is sanitized and truncated.

What the numbers count:

- `24h ✓`: PRs merged in the last 24 h, by `mergedAt` in `runs.jsonl` (so a merge recorded long after its run still counts), plus swarm ledger merges other than `imp/*`.
- `24h ✗`: issues with a run in the window that truly failed: its gate or script failed and the dispatcher charges it to the issue (not infra, not a run superseded by its retry, not a free stall), or its PR was closed unmerged. Each issue counts once; runs without a verdict (broken brief, spawn, commit recovery) are skips; an issue where that run or a later one has an open or merged PR is not counted. Swarm adds non-imp PRs closed unmerged. Swarm ledger rows are dated by day, so that part of both counts is coarse.
- `need you`: only what the owner alone can do: `imp:needs-human` or `felguard:needs-austin` on a PR, a needs-human park with no fix pushed since, a vuln `needs-human` item, and felguard's digest items (`~/.imps/felguard-owner.json`).
- `to fix`: PRs agents and sweeps handle: red checks, requested changes, blocking bot threads, other vuln attention items.
- `stale CI`: PRs whose checks have been pending for over an hour (red checks are under `to fix`).
- `bugbot err/h`: PRs whose review errored in the last hour with no review since. A reply without its `json` block is already retried once within the review (`review-attempts.mjs`), and the next sweep tries the head again.

**In a spare pane (full screen).** `node imps/watch.mjs` redraws at 1 Hz; `q` quits. Flags for both modes: `--once` (one frame, no TTY), `--home <dir>` (default `IMPS_HOME` or `~/.imps`), `--no-color`.

## Measuring a machine

`node imps/measure.mjs [--since 7d|2026-12-24] [--json]` prints the tables of [the fleet evaluation](./docs/FLEET-EVAL-2026-12-27.md) from this machine's `runs.jsonl` and transcripts: pass rate, time limit, think cap, failed Edits, unchanged test re-runs, refusals, gate failures and tokens (when the router reports them). Transcripts are per machine, so run it on each one.

## AQE and shared evidence

The AQE scaffold defines an independent evidence contract for acceptance criteria, focused tests, CI artifacts, reviewer independence and risk acknowledgement. It is advisory until calibrated; it has no merge authority. See [AQE.md](./docs/AQE.md) and run `node --test imps/aqe-lib.test.mjs`.

MCP-FS is deferred: Stash already provides Obsidian, Smart Connections and Nexus for local knowledge. GitHub remains the distributed queue/source of truth and IMPS_HOME remains machine-local. See [MCP-FS.md](./docs/MCP-FS.md) for the decision and revisit criteria.

## Docs layout

Files the code reads at runtime stay at the top of `imps/`: `STANDARD.md`, `PREAMBLE.md`, `FIX.md`, `REVIEW.md`, `BUGBOT.md`, `BUGBOT-FIX.md`, `BUGBOT-FIX-DIFF.md` and this README. `WARLOCK.md` and `RISK-GUARD.md` also stay for now (open briefs name them in `allow:`). Reference notes live in [`docs/`](./docs/) (`AQE.md`, `MCP-FS.md`, `NO-CI-VALIDATION.md`, `TOKEN-ECONOMIZER.md`) and dated reports and the friction log in [`docs/archive/`](./docs/archive/). The plan for the rest of the folder is [`docs/LAYOUT.md`](./docs/LAYOUT.md).

## Tests

```bash
node --test imps/*.test.mjs
node imps/check-defaults.mjs   # STANDARD.md/README.md vs defaults.mjs
node imps/warlock.mjs          # this machine's topology (WARLOCK.md)
```
