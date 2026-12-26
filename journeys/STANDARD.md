# Journeys: the low-inference "AI user" loop

Think of an OSRS essence-mining bot: deterministic, repeatable, near-zero cost. The bot that "uses the product every night" is a **plain Playwright script on a cron**. AI is involved at exactly two points:

1. **Writing a journey, once per feature.** An agent turns a confirmed happy path from FEATURES.md into `tests/journeys/*.spec.js`.
2. **Fixing a failure, once per bug.** A routine picks up a `bot:journey` issue and opens a fix PR.

Everything in between is code and GitHub Actions, with zero tokens: the nightly run, visual diffs, issue filing, dedup, fix verification, BUGS.md, and metrics.

```
FEATURES.md ──(AI, once per feature)──► tests/journeys/*.spec.js   step() = test.step + visual baseline
                                              │
GH Actions cron (nightly, Docker, 0 tokens) ──┘ .github/workflows/journeys.yml → this repo's reusable workflow
                                              │ fail
                                              ▼
reporter.mjs (no AI): fingerprint = repo + journey + step + error class
   → create / update / reopen a `bot:journey` issue (screenshots pinned on bot/journeys)
   → green N nights in a row → auto-close     → BUGS.md + metrics/<month>.jsonl on bot/journeys
                                              │
fix routines take `bot:journey` issues ─► fix PR ─► the next nights verify it (no AI)
                                              │
monthly RSI: metrics.mjs (no AI) → one short AI pass reads the table → RSI log
```

Files in this folder:

| File | What it is |
|---|---|
| `reporter.mjs` | Playwright JSON report → issues, BUGS.md, metrics. No deps, Node 18+. |
| `metrics.mjs` | Monthly table: flaky rate, reopen rate, time-to-fix, coverage. No deps. |
| `lockstep.mjs` | Fails the run when `image` and the locked `@playwright/test` version differ. |
| `attachments.mjs` | Which report attachments the report job may publish. The report is untrusted input. |
| `lib.mjs` / `lib.test.mjs` | Pure logic (fingerprints, plan, BUGS.md). `node --test journeys/*.test.mjs` |
| `templates/journey.js` | The `step()` helper each repo vendors into `tests/journeys/journey.js`. |
| `templates/journeys.yml` | Caller workflow for a repo. |
| `templates/playwright.journeys.config.js` | Journeys config that extends a repo's Playwright config. |
| `../.github/workflows/journeys.yml` | The reusable workflow: a read-only job runs the journeys in Docker; a second job files issues. |
| `../.github/workflows/journeys-snapshots.yml`, `snapshot-patch.mjs` | Reusable workflow that refreshes baselines and opens a draft PR. |

Pilot: **nitsuah/fire** (`tests/journeys/`, `.github/workflows/journeys.yml`). Copy from there when a template isn't enough.

## The docs a repo already has, and what each one does here

| Doc | Role in the loop |
|---|---|
| `docs/FEATURES.md` (or root) | Source of happy paths. A journey exists for a user-visible feature, not for every bullet. |
| `promo/spots.json` | **Feature ids.** Journeys tag `@feature:<id>` using spots.json ids, so coverage comes free and `/promo`'s `"visual": "none"` culling also defines what needs a journey. No second ledger. |
| `docs/TASKS.md` / `ROADMAP.md` | Rollout and follow-ups. A fix PR that closes a TASKS item still closes it in the same PR (see the global CLAUDE.md). |
| `docs/CHANGELOG.md` | The PR that adds journeys, and each fix PR, get an entry as usual. |
| `BUGS.md` | **Generated. Never hand-written.** Lives on the `bot/journeys` branch, rebuilt every night from open `bot:journey` + `bot:review` issues, grouped by `area:` label. Link to it from the docs nav: `https://github.com/<owner>/<repo>/blob/bot/journeys/BUGS.md`. |
| `README.md` | One line under Testing: what the nightly journeys are and where BUGS.md lives. |

## Labels

| Label | Set by | Meaning |
|---|---|---|
| `bot:journey` | reporter.mjs | Nightly failure. Carries `<!-- journey-fp -->` and `<!-- journey-meta -->` markers. Don't edit those. |
| `bot:review` | the one-time AI review pass | Distinct finding from an agent using the product, site or promo. Title `[area/path] …`. |
| `area:<app\|site\|promo\|docs\|mcp\|api>` | both | Grouping in BUGS.md. Journeys default to `area:app`; tag `@area:site` to override. |
| `bug` | both | Standard. |

## Issue lifecycle (all no-AI)

- **Fingerprint** = sha1(`repo | spec file | journey title path | failing step path | error class`), 12 hex chars.
  - The *step* is the deepest `test.step` with an error, so name steps for what the user does.
  - The *error class* is deliberately coarse: `expect:toHaveText`, `timeout:locator.click`, `visual-diff`, `missing-baseline`, `TypeError`, `test-timeout`. Numbers, quotes, paths and selectors are stripped, so the same bug on a different night lands on the same issue.
- **New fingerprint** → open an issue (at most `max-new-issues` per run, 5 by default; the rest follow on later nights). The issue carries the error, up to three screenshots (actual/diff/expected) pinned to a commit on `bot/journeys`, the repro command, and a link to the trace artifact.
- **Same fingerprint, issue open** → update the body: last seen, occurrences. No comment, so no noise.
- **Same fingerprint, issue closed** → reopen with a comment, and count `reopens`.
- **Journey passes and its issue is open** → `greens += 1`. At `green-runs` (3 by default) → close as completed, with a comment linking the run. **This is the fix verification.**
- **Journey didn't run** (deleted, renamed, skipped) → issue untouched. Close it by hand if the journey is gone.
- **Flaky** (failed, then passed on the CI retry) → no issue, counted in metrics. A flaky rate above ~5% is an RSI finding.
- **Harness failure** (no report, webServer didn't start, config error) → one `(harness)` issue, which closes after N runs that produce journeys again. If the report upload does not succeed, the run fails and nothing is filed or closed. A second suite in the same repo (a live crawl) passes `suite:` (`suite: live-crawl`), so each suite opens and closes only its own harness issue.
- **Infra failure** (the first error line is `browserType.launch…:`, e.g. missing browser binary or system deps) → one `(harness): infra` issue for the whole run, not one per journey. The usual cause is a Dependabot bump of `@playwright/test` without the caller's `image`; vigil got five identical issues (#300–#304) from 1.63 → 1.64. The test job checks this before running: it compares `image` with `@playwright/test` in the `package-lock.json` or `pnpm-lock.yaml` where the install runs (`cd dir` / `--prefix dir` in `setup` or `command`, else the root), fails with the version to bump to, and warns when it cannot read one.
- Issues are filed only on `schedule` / `workflow_dispatch` runs of the default branch. PR runs write the step summary only.

## Adopting it in a repo

1. Prereqs: Playwright already in devDependencies, a fictional demo seed (promo's, if the repo has one), and `promo/spots.json` (run `/promo audit` / vigil `showcase apply` if it's missing).
2. Copy `templates/journey.js` → `tests/journeys/journey.js`. Add a small repo fixture (`tests/journeys/<repo>.js`) that:
   - seeds the **fictional** demo data before each journey (never the user's real data),
   - mocks every third-party call the UI makes (prices, OAuth status, AI APIs),
   - pins the clock (`page.clock.setFixedTime`) to the seed's "today",
   - turns off canvas/JS animation libraries (fire: an init script that sets `Chart.defaults.animation = false`; `animations: 'disabled'` only stops CSS),
   - waits for the network to go quiet and `document.fonts.ready` after load and after each tab switch, then redraws canvas charts (text drawn before web fonts load keeps the fallback font), and lets debounced saves land in teardown before the next journey reseeds. `waitForLoadState('networkidle')` only works once: after the first idle it resolves at once, so fetches the app starts later (prefetch timers, polling) slip past it. When the page fetches after load, count in-flight `/api/` requests in the fixture instead (vigil's `e2e/journeys/vigil.ts` `settle()`) and wait for the data to be visible (vigil waits for every row's docs icon),
   - masks regions the server stamps with the real date,
   - **hides** full-viewport animated canvases and hero videos with an init script (`canvas{visibility:hidden}`, abort the `.mp4`) rather than masking them: a mask paints over the DOM text on top of the canvas, so the baseline stops seeing what you assert (motor-pool's first baselines were all mask colour),
   - sets `html { scroll-behavior: auto !important }` and scrolls with `scrollIntoView({ behavior: 'instant' })`: smooth scroll in flight gave ats-fill a 44,604 px flake.
   - blocks external webfont hosts (`page.route` abort on `fonts.googleapis.com` and `fonts.gstatic.com`) so every run renders the installed fallback. `document.fonts.ready` resolves before a third-party stylesheet has even arrived, so on a slow CI network skyview's headline wrapped to five lines instead of three (83k px) while the author's fast machine always passed.
   - **API-only repo** (an MCP server, a CLI daemon; bb-mcp#153): drive the real server with Playwright's `request` fixture, started by `webServer` (`npm run build && node dist/index.js`) with dummy credentials and a test API key on loopback. Assert exact bodies (status, tool counts, the RBAC refusal text) and make each rejection's cause unique (`ferpa_authorized: true` so only the role gate can refuse). No screenshot baselines for these; add one browser journey for the Pages site.
   - **No backend you can seed** (the server needs a live LLM or tmux, like motor-pool): serve only the built bundle and mock `/api` plus the WebSocket (`page.routeWebSocket`, silent) in the browser.
   - **Chrome extension** (ats-fill): reuse the e2e suite's extension launcher (headed Chromium with `--load-extension`, polling for the service worker) under `xvfb-run`. `test:journeys` is `npm run build && xvfb-run -a playwright test -c <config>`.
3. Copy `templates/playwright.journeys.config.js` → `config/` (or the repo root) and point it at the repo's base config. Its `maxDiffPixels` starts at 0: set it from this app's measured noise during the soak (step 5; see the tolerance rule below), never by copying another repo's number. Add `"test:journeys"` to package.json, and `journeys-report/` and `test-results/` to `.gitignore` and the eslint ignores.
   - Add `**/journeys/**` to the **base** config's `testIgnore`, or the PR e2e run picks up the journey specs and fails on missing baselines.
   - Set the viewport inside `projects[].use`, not top-level `use`: a project's `devices['Desktop Chrome']` silently overrides it with 1280×720.
   - `"type": "module"` repos (skyview): the templates are CommonJS; port them to `journey.ts` / `playwright.journeys.config.ts`.
   - No Playwright yet (motor-pool): add `@playwright/test` pinned to the journeys image's version, and keep any other e2e Docker image on the same version (ats-fill had 1.62.1 vs 1.64.0).
4. Copy `templates/journeys.yml` → `.github/workflows/journeys.yml`. Set `image` to the Playwright version in package.json **and the same OS flavour as the image that drew the baselines** (a repo whose `Dockerfile.test` is `-noble` needs a `-noble` caller, or baselines drift). Add the app's source paths (`src/**`, `public/**`) to the PR trigger so UI changes run the journeys, and replace `KIT_SHA` with the current `nitsuah/.github` main commit (the workflow ref and `kit-ref` stay equal; without `kit-ref` the reporter comes from the workflow's own commit). Never call it `@main`. Pull requests get a read-only job and only nightly or manual runs get write permissions: a PR run needs nothing more (skyview#191 review). Inside the shared workflow, repo code (`npm ci`, the journeys) runs only in a `contents: read` job. The write-capable job runs just the kit's reporter and treats the test job's artifact as untrusted. A report forged by that code can still open or close `bot:journey` issues, so those issues are not a security signal. Copy `templates/dependabot/dependabot.yml` into `.github/dependabot.yml` (merge its `updates:`) so `@playwright/test` bumps arrive as one PR, which the lockstep check then fails until `image` matches.
   - If the repo already has a `playwright-nightly.yml` (ats-fill, nitsuah-io), **replace it** with the caller rather than running both.
5. Write the journeys (see below), generate baselines in Docker, and soak them: `CI=true … --retries 0 --repeat-each 3`, three times, 0 failures. Don't merge a journey that fails the soak.
6. In the same PR: README Testing line, CHANGELOG, TASKS/ROADMAP rollout item, FEATURES.md Testing bullet. Then trigger the workflow once by hand (`gh workflow run journeys.yml`) and check the summary.

## Writing a journey (the AI-once part)

- **One journey = one thing a user wants done**, named in their words: `reseller prices an eBay sale and logs it`. 2–4 `step()`s, each a visible action plus an assertion on the result. Each step gets a viewport baseline automatically.
- **Do the action the title names, then assert its result.** A journey titled "posts a job" that stops at the filled form passes when posting is broken. Mock the write, submit, assert what the user sees next *and* the request body (`budget_cents: 40000`). A rejection journey must make the named cause the only possible one: skyview's expired-code journey first used a fake signature, so signature checks alone would have passed it; it now signs a real, expired token with the repo's own helper. Likewise a "saves" step asserts the save reached the API, not just that the spinner went away.
- Tag every journey `@feature:<spots.json id>` for each feature it exercises. The reporter warns about unknown tags.
- Assert outcomes users care about: totals, rows appearing, panels opening. Don't assert implementation details.
- Use real numbers from the demo seed (`$45.50`, not `/\$\d/`). They catch calculation regressions the screenshot might not.
- Phone layouts get their own journey with `test.use({ viewport: { width: 390, height: 844 }, isMobile: true })`.
- Prefer ids and roles over CSS paths. A `has:` locator is evaluated *inside* the outer element, so use `hasText` when you mean "the card containing this text".
- **Responsive duplicate DOM:** when desktop/mobile variants render the same card with shared selectors, use a visible locator (`:visible`) or scope to the active container. An unfiltered locator can match hidden duplicates and trigger strict-mode failures; avoid arbitrary `nth()` unless DOM order is the contract.
- Baselines are **Linux, Docker only.** Generate them with the Playwright image, never on Windows/macOS.
- **Tolerance: an absolute `maxDiffPixels` set from measured noise, never a ratio.** `maxDiffPixelRatio: 0.01` allows ~13k px at 1440×900, so fire's renamed demo wallet (6,029 px) passed unnoticed. Measure before choosing: soak at `maxDiffPixels: 0` (`--repeat-each 3`) and look at the largest diff.
  - **Canvas apps** (fire: Chart.js, emoji drawn on canvas): ~650 px of rendering noise, so **1000**.
  - **DOM-only apps** (vigil): 0 px of noise across 18 runs, so **20**. One changed letter in dim gray text is only 66 px at the default per-pixel `threshold` (0.2), and it passed at 100 and at 1000.
  - **Small text needs less:** the pixel count of one changed letter scales with font size. In ats-fill's small mono text one letter was 12 px, so 20 would miss it; it uses **5**. Pick a tolerance below your smallest proven one-letter diff (skyview 31 px → 20, motor-pool 405 px → 20).
  - Prove sensitivity: change one visible, unasserted string and confirm the step fails. Let `toHaveText` pin exact text and numbers.
- **Journeys double as the visual-docs screenshots.** Add `{ docs: '<spots.json feature id>' }` to a step, and with `DOCS_SCREENSHOTS=docs/screenshots` set the step also saves `docs/screenshots/<id>.png` (unmasked), which vigil's `showcase apply` links by id. A `capture:screenshots` npm script (`--ignore-snapshots`) plus a `visual-docs.yml` that opens a PR on `bot/visual-docs` (fire's is the reference) replaces a separate screenshot suite.

### Baselines and fix PRs

A fix that changes the UI fails its own journey's visual step. That's intended: the PR must regenerate the affected baselines in Docker (`--update-snapshots`, with `tests/journeys` mounted) and commit them, so the reviewer sees the before/after PNG diff in the PR. Known bugs are visible in baselines until fixed (fire: the clipped allocation legend, #167).

### Refreshing baselines from the Actions tab

Add this as `.github/workflows/journeys-snapshots.yml` in the repo and run it from the Actions tab. It opens a draft PR with the changed PNGs into `ref`; with no changes it opens none. It uses the repo's own `GITHUB_TOKEN` (`contents` and `pull-requests` write in the PR job only) and needs no secret, but the repo must allow Actions to create pull requests (Settings → Actions → General).

```yaml
name: Journeys snapshots
on:
  workflow_dispatch:
    inputs:
      ref: { description: Branch to refresh, default: main }
jobs:
  snapshots:
    permissions: { contents: write, pull-requests: write }
    uses: nitsuah/.github/.github/workflows/journeys-snapshots.yml@KIT_SHA
    with:
      ref: ${{ inputs.ref }}
      image: mcr.microsoft.com/playwright:v1.63.0-jammy # the same image as journeys.yml
```

Pilot: **nitsuah/fire** (fire#905), 2026-12-26. With nothing changed ([run](https://github.com/nitsuah/fire/actions/runs/51925064204)): 7 journeys passed, no artifact, the PR job was skipped. With one baseline altered on a throwaway branch ([run](https://github.com/nitsuah/fire/actions/runs/51925611110)): the patch passed from job to job and validation, and draft fire#907 (closed unmerged) targeted that branch with only that PNG, redrawn from the app. The PR's checks did not start by themselves: its `pull_request` runs waited for approval (`action_required`) and no `pull_request_target` run appeared. Closing and reopening the PR, as its description says, has not been tried.

## The fix loop (AI-once part 2)

Fix routines (stash `agent/prompts/MINI.md`, `ENG.md`) take open `bot:journey` issues before other backlog. Each issue is self-contained: journey, step, error, screenshots, repro command. The routine:

1. Reproduces with the issue's repro command (Docker).
2. Fixes it, updates baselines if the UI changed, and opens a PR that says `Refs #N`.
3. **Doesn't close the issue on merge.** Use `Refs #N`, not `Fixes`, for `bot:journey` issues, so the nightly closes it after N green runs. Otherwise a fix that doesn't hold gets marked done by a human. (`bot:review` issues close normally with `Fixes #N`.)

## Metrics (monthly RSI)

`node journeys/metrics.mjs --repos nitsuah/fire,… --month YYYY-MM` prints one table:

| Metric | Definition |
|---|---|
| runs (green) | nightly runs in the month (runs with 0 failures) |
| flaky rate | flaky test executions ÷ all test executions |
| issues opened / closed / open | `bot:journey` issues created / closed in the month / open now |
| reopen rate | issues ever reopened ÷ issues ever closed (all-time) |
| median time-to-fix | issue created → auto-closed, in days. Includes the N-green verification window. |
| feature coverage | user-visible spots.json features with ≥1 journey (last run) |
| tokens | from USAGE.md. The loop itself spends none. |

The RSI routine (stash `agent/prompts/RSI.md`) runs it, appends the table to `stash/agent/prompts/JOURNEYS.md` § Metrics log, and turns outliers into rules or tasks: flaky above 5%, reopens above 20%, coverage flat for two months.
