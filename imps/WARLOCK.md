# The warlock, the imp-runner, and the imps

> Contract for how many of each thing runs on a machine. Checked by
> [`warlock.mjs`](./warlock.mjs): `node imps/warlock.mjs`.
> Sibling contracts: [`STANDARD.md`](./STANDARD.md) (one run), [`README.md`](./README.md) (install).

**One warlock per machine. Many imps per machine. Many machines.**

`warlock.mjs` also checks the swarm files under `~/.imps` (lock, `LEAD.md`, `QUEUE.md`, ledger) and the vuln worker files (`runs/queue.json`, `runs/hints.json`). A machine that runs neither passes.

That is the whole rule. Everything below is what it means in practice and
what breaks when it is violated.

## The three words

| Word | What it is | How many | Lives where |
| --- | --- | --- | --- |
| **warlock** | the single `dispatch.mjs` cycle on a machine. No LLM of its own — it reads the GitHub queue, runs fix-sweeps, picks work, and spawns imps. | **exactly 1 per machine** | one Scheduled Task (`imps-dispatch`) → `~/.imps/hourly.cmd` → `<kit>/imps/dispatch.mjs` |
| **imp-runner** | the kit checkout the warlock executes. A detached clone pinned to `origin/main`, reset before every run. Holds no state of its own. | 1 per machine (shared by every imp) | the path in `~/.imps/kit-path.txt` / `$env:IMPS_KIT_PATH` (default `%LOCALAPPDATA%\imps-runner`) |
| **imp** | a headless `claude -p` worker through 9router. Takes one brief → one worktree → one small PR. Can't push; the runner pushes. | **many, unbounded by design** — capped by `--concurrency`, `--per-repo`, `--wip`, `--daily-cap` | disposable worktrees under `~/code/<repo>-<run-id>`; nothing survives the run |

The warlock is a lock-holder, not a worker. It never edits a repo. If you find
yourself wanting "another warlock" for throughput, raise `--concurrency`
(imps) instead — that is the knob that scales.

## Why exactly one warlock

The warlock's job is to be the only thing deciding *what runs next*. Two of
them on one machine see the same GitHub labels and pick the same issues, which
means two imps cut worktrees for the same brief and race on the same
`imp-nm-<repo>` node_modules volume. The symptom is not a clean error: it is
`npm ci` corruption and gate failures that look like bad briefs.

Two protections exist, and a second warlock must get past both:

1. `dispatch.lock` — written on entry, removed on exit, and a cycle **skips
   entirely** if the lock is under 3 hours old. This stops overlap, not
   duplication: two warlocks started 4 hours apart both run.
2. One Scheduled Task per machine. `setup.ps1` registers `imps-dispatch`;
   registering a second under a different name is the mistake to avoid.

So "one warlock" is a *configuration invariant*, not something the code can
enforce for you. That is why `warlock.mjs` checks it.

## Why the imp-runner must be a git checkout

The runner is reset to `origin/main` before each run, which only works if it
is a clone. A directory that merely *contains* `imps/dispatch.mjs` — a hand
copy, an old extract, a stub — passes an "is the file there" check and then
never improves. `setup.ps1` refuses to install over one
(`"exists and is not a git checkout"`), and `hourly.cmd` on a stale copy will
either run old code forever or exit early with a message nobody reads.

This actually happened on this machine on 2026-10-26: `~/code/imps-runner`
held a 78-byte `dispatch.mjs` stub with no `.git`, so `hourly.cmd` logged
`IMP dispatch stub executed` on schedule while the real cycles came from
hand-run `/imp`. Every check in `warlock.mjs` exists because something in this
section went wrong in the wild.

## Many machines

Machines are independent. Each has its own warlock, its own runner, its own
`~/.imps` state. They are coordinated **only through GitHub**:

- **The queue is the lock.** `imp:ready` → `imp:working` is a label flip the
  warlock does before spawning. A warlock on another machine sees the label
  and does not pick it. This is coarse (there is a window between reading the
  search results and the flip) and that is accepted: a duplicate imp produces
  a duplicate PR, which a human closes, not a corrupted repo.
- **A claim has a lease.** A label has no owner, so the warlock also writes a
  `<!-- imp-claim -->` comment naming the machine. A machine that dies mid-run
  would otherwise strand the issue on `imp:working` for the whole fleet — and
  no other machine could release it, because the ledger is local. Each cycle
  therefore reclaims claims older than **90 min** from another machine with no run
  here, putting the issue back on `imp:ready`.
- **The ledger is per-machine.** `~/.imps/runs.jsonl` is local. A warlock
  cannot fix-sweep a PR opened from another machine's ledger — it logs the PR
  as unknown and skips. Fix rounds therefore happen on the machine that
  opened the PR.
- **A claim beats.** While an imp runs, the warlock edits its own claim comment every 10 min with a fresh `heartbeatAt` and the PR URL once one opens, so a live run and a dead one look different from the issue alone. A claim with no heartbeat for 90 min is released to `imp:ready` by any machine — a long but live run is never stolen, because it is still beating.
- **Claim times follow GitHub's clock.** A machine more than 2 min off corrects for it from the API's `Date:` header. A run whose beats all failed for a whole 90 min lease gives up if it cannot read the claim back, instead of publishing.
- **The heartbeat is the one shared thing.** With `heartbeat: true` in
  `config.json` (or `IMPS_HEARTBEAT=1`), a cycle updates one issue titled
  `imps heartbeat: <machine>` with its kit sha, last cycle, and runs today. A
  row that has stopped moving is a machine that is not running. It is opt-in
  and never fatal.
- **The account and router are shared, so limits are.** A GitHub rate limit is never read as "not found": the pass that hits it changes nothing, the machine keeps a jittered backoff (`~/.imps/gh-backoff.json`), and a cycle does not start while the core or GraphQL budget is nearly spent. A provider 429 or quota refusal puts the issue back on `imp:ready` without an attempt. Cycle starts, router backoffs and search retries are jittered. WIP counts every machine's `imp:working` issues; the daily cap adds what other machines' heartbeats report, so it is per machine with heartbeats off. Both are checked before claiming, so machines picking in the same minute can overshoot by one cycle's picks. Kill switches: `IMPS_GH_BACKOFF=0`, `IMPS_START_JITTER=0`, `IMPS_FLEET_CAPS=0`.
- **Nothing else is shared.** No shared lock, no shared volume, no leader
  election. Adding either is a design change, not a config change.

Practical consequence: to make a second machine useful, give it the kit
(`setup.ps1` / `setup.sh`) and let it see the same `imp:ready` labels. Do not
point two machines at one `IMPS_HOME`.

### Updating a machine

Machines keep themselves current: the generated `hourly.*` / `label-watch.*`
wrappers run `git fetch` + `git reset --hard origin/main` before `dispatch.mjs`,
so a merged kit change reaches every machine on its next cycle with no
intervention. A failed reset now aborts the cycle non-zero instead of running
whatever was on disk, and `imps/preflight.mjs` runs first so a stub or truncated
checkout fails loudly instead of no-op'ing forever.

Two things the automatic pull does **not** cover, both visible in
`warlock.mjs`:

1. **The wrappers themselves.** `hourly.cmd` is generated by `setup.ps1` and
   stamped with the setup sha. If the template changes upstream, an old wrapper
   keeps running old logic — the check says so, and re-running setup fixes it.
2. **`IMPS_HOME` state** (`config.json`, quota, ledger). Never reset, on
   purpose: it is this machine's, and a reset would erase its history.

## What `warlock.mjs` checks

Run it after any setup change or when the queue looks stuck. It reads only
local state and prints one line per check:

| Check | Fails when |
| --- | --- |
| runner is a git checkout | the runner path has no `.git` |
| runner tracks origin/main | tracked files are modified, or the checkout is detached elsewhere / behind |
| hourly.cmd points at the runner | `hourly.cmd` runs a different path than `kit-path.txt` |
| hourly.cmd is current | the wrapper has no `Generated by imps/setup` stamp, or the setup scripts that write it changed since that sha |
| exactly one dispatch task | zero, or more than one, task whose action runs a dispatcher |
| groomer task (opt-in) | never fails; reports whether the opt-in `imps-groom` task (`setup.ps1 -WithGroomer`) is registered |
| lock not stale | `dispatch.lock` names a dead pid, predates the last boot, or is older than 3 h (a cycle died and never unlocked) |
| local stop | never fails; says whether this machine is stopped (`~/.imps/STOP` or `IMPS_STOP`, README "Stop the fleet") |
| 9router reachable | the `MAX` probe fails (the warlock skips every cycle) |
| ledger is readable | `~/.imps/runs.jsonl` is missing or has unparseable lines |
| imp runs healthy (24h) | one failure signature (run-signature.mjs) hit 3+ runs in 24 h; the detail names the fix |
| no crash leftovers in imps home | a `<file>.<pid>.tmp` older than an hour sits in `~/.imps` (likely a writer killed between write and rename; check no imps process is running before deleting). It also fails when `~/.imps` can't be read, and counts an entry it can't stat as old |

Exit code is `0` when every check passes, `1` otherwise, so it can gate a
script. `doctor.ps1` runs it. It never mutates anything — the fix for every
failure is a sentence in the output.

## Reading the status line

`statusline.mjs` names one agent per row (warlock, bugbot, vuln), then **you**
(what waits on the owner) and **slow** (where the pipeline is losing time).
`slow` is [`bottleneck.mjs`](./bottleneck.mjs): fixed thresholds over the last
6 hours of `dispatch.jsonl` and `runs.jsonl`, no model calls. It shows the worst
stage and names one more if there is one.

| Stage | Fires when (last 6 h) | Next move |
| --- | --- | --- |
| `supply` | at least 4 cycles and 80% or more had an empty queue | brief `imp:needs-brief` / `imp:failed` issues |
| `router` | at least 4 attempts and 30% or more were `infra-fail` | check 9router and the provider; `floatConcurrency` already sheds burst lanes |
| `router` (down) | 2+ cycles skipped with "9router not up" | check `docker info`, restart Docker Desktop, `docker compose up -d` for 9router |
| `model` | at least 4 checked runs and 25% or more switched served model mid-run (or got `<synthetic>`) | treat the switch as infra and retry |
| `imp` | at least 4 gated runs and 60% or more failed the gate | tighten briefs (exact file, function, test) when the top reason is `no commits` / `tests not run` |
| `exhaust` | at least 4 finished runs and 40% or more ended killed-timeout / killed-max-turns / no-edit-timeout | the top signature's fix from run-signature.mjs |
| `review` | bugbot 3+ errors in the last hour, or blocking 3+ open PRs | read `bugbot.jsonl` errors / answer the threads |
| `human` | 2+ imp PRs or vuln items need the owner | review needs-human and risk:high PRs |
| `vuln` | vuln items open and the train idle over 2 h | run `vuln/train.mjs` |

The thresholds come from the all-time ledger (2026-10-22 to 2026-11-29): runs
served entirely by the paid nemotron-ultra route produced a PR 53% of the time,
the `:free` route 19%, and runs that switched model part-way 0 to 13%. Days
where infra failures passed 30% of attempts (2026-11-28) produced almost no
PRs. Change a threshold here and in `bottleneck.mjs` together.

## The menagerie: roles, buffs and metrics

Each role is tuned and measured on its own, so quality comes from the scaffolding and doesn't depend on which model runs it.
A "buff" is a change that turns a model judgment into deterministic code, tightens a contract, or adds a self-check. Each buff ships with a kill switch and a metric.
The improvement loop works on one role per iteration, in rotation, and logs every change in `loop-log` with before and after numbers.

| Role | Code | Job | Model judgment it still needs | Stage metric (source) |
| --- | --- | --- | --- | --- |
| **warlock** | `dispatch.mjs`, `groom-det.mjs` | Groom, pick, pace and spawn. Has no LLM of its own. | None. Grooming is deterministic (#518). | Share of open issues with an `imp:*` label. Median and p90 time from ready to claim (heartbeat). |
| **imps** | `imp.mjs`, `runner.mjs` | One brief becomes one worktree and one small PR. | Code edits within the brief's `allow:` scope. | PR rate per claim. Failure class per run (`imp-run`). Number of green runs thrown away. |
| **felguard** | `felguard*.mjs` | Resolves failed or needs-human items by default. Proposes RSI. | Picking a remedy, which is mostly ladders now. | Items resolved without Austin. Repeat failures on the same rung. |
| **bugbot** | `bugbot*.mjs`, `standoff-lib.mjs` | Backup reviewer when CodeRabbit stalls, auto-fixer and standoff settler. | Findings and the fix text. Edit blocks are applied in code (#526). | `bugbot-autofix` vs `-failed` by `format`. Stale or no-op reviews. Standoff dismissals. |

### Proposed rename: bugbot becomes the **Observer**

The Observer is the warlock's floating eye demon. It watches and judges but doesn't act, which matches a reviewer.
It's a better fit than the Eye of Kilrogg, which is a scout, and that suits grooming better.
This doc PR is only the proposal. Until Austin agrees, the code, events (`bugbot-*`), labels and the `bugbot` status context keep their names.
A rename later would need to be a single PR that keeps reading the old event names.

### Proposed new role: the **Voidwalker** (reviewer-responder)

The measured gap is the fix loop. 46% of imp PRs need more commits after review, and those take a median of 71 minutes to merge, versus 9.5 minutes for the rest (pipeline study, Dec 1).
Today the warlock's fix-sweep, the Imps' fix runs and bugbot's auto-fix each cover part of that job, and nothing owns it end to end. The Voidwalker is the tank: it takes the review hits and answers each one.

- **Inputs:** an open PR whose checks have run, its unresolved review threads (CodeRabbit, bugbot, human), and failing check logs.
- **Job:**
  - Sort each thread as fix, already-fixed, platform-limit or scope, or nit. The sorting reuses `standoff-lib` classes.
  - Hand fixes to one bounded fix run, as edit blocks within the PR's own files.
  - Reply to and resolve already-fixed threads.
  - Turn scope threads into follow-up issues for grooming.
  - Re-request review once per head.
- **Outputs:** at most one fix commit per head, thread replies, follow-up issues, and a `voidwalker-*` event for each thread with its class and outcome.
- **Not its job:** merging (warlock and bugbot rules), dismissing reviews (standoff lane) and widening scope.
- **Metrics:**
  - Time from first review comment to all threads resolved.
  - Fix commits per PR.
  - Share of threads closed without a human.
  - Share of fix commits that CodeRabbit or bugbot reject again.
- **Kill switch:** `IMPS_VOIDWALKER=0`.

A verifier or eval role (scoring each stage against fixtures before a kit change merges) is the next candidate.
It is kept as a per-stage fixture directory owned by each role, not a separate daemon, until a stage needs one.


### AQE — independent quality evidence

AQE is the independent verifier/eval role, scaffolded in aqe-lib.mjs and specified in [AQE.md](./docs/AQE.md). It maps each brief acceptance criterion to inspectable test/CI evidence, checks reviewer independence and risk acknowledgement, and records blockers. It starts advisory; it cannot approve reviews, override Risk Guard, or merge. Its first metric is evidence precision against human review outcomes, not PR volume.

### Obsidian MCP — optional agent capability

Each agent may use the Obsidian MCP tools configured on its own machine/runtime for semantic lookup of cross-repo architecture, decisions and historical incidents. Repo-local docs remain the first source for implementation details; verify MCP-derived claims against the checked-out repo/GitHub. MCP availability is capability-detected and failure is a no-op. No agent may depend on another machine's loopback MCP endpoint. See [MCP-FS.md](./docs/MCP-FS.md). A separate MCP-FS server remains deferred until there is a demonstrated gap.

## Changing this contract

`WARLOCK.md` is prose; `warlock.mjs` is the thing that fails. If you add a
check, add its row above in the same PR. `README.md` links here from the
"Fresh machine" section so a new machine learns the rule before it runs two
warlocks.
