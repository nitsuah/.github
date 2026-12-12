#!/usr/bin/env bash
# Bootstrap or repair a detached imps-runner checkout (Unix). Idempotent.
# Ensures IMPS_CODE/.github exists for kit self-work. Label-watch cron is ON
# by default (kill with SKIP_LABEL_WATCH=1 or IMPS_LABEL_WATCH=0).
# Windows Task Scheduler users should prefer setup.ps1.
#
#   ./imps/setup.sh
#   IMPS_RUNNER=~/tools/imps-runner ./imps/setup.sh
#   SKIP_LABEL_WATCH=1 ./imps/setup.sh
set -euo pipefail

RUNNER="${IMPS_RUNNER:-${XDG_DATA_HOME:-$HOME/.local/share}/imps-runner}"
IMPS_HOME_DIR="${IMPS_HOME:-$HOME/.imps}"
CODE="${IMPS_CODE:-$HOME/code}"
KIT_REPO="${IMPS_KIT_REPO:-nitsuah/.github}"
KIT_FOLDER=".github"
CODE_KIT="$CODE/$KIT_FOLDER"
BRANCH="${IMPS_KIT_BRANCH:-main}"
SKIP_CRON="${SKIP_CRON:-0}"
VAULT_PROMPT="${IMPS_VAULT_PROMPT:-}"

WANT_LABEL_WATCH=1
if [[ "${SKIP_LABEL_WATCH:-0}" == "1" ]]; then WANT_LABEL_WATCH=0; fi
if [[ "${IMPS_LABEL_WATCH:-}" == "0" || "${IMPS_LABEL_WATCH:-}" == "false" ]]; then WANT_LABEL_WATCH=0; fi

ok() { printf '  ok  %s\n' "$*"; }
bad() { printf '  !!  %s\n' "$*"; FAILED=1; }
hint() { printf '      %s\n' "$*"; }
FAILED=0

echo "imps setup"
echo "  runner : $RUNNER"
echo "  state  : $IMPS_HOME_DIR"
echo "  code   : $CODE"
echo "  kit    : $KIT_REPO@$BRANCH  (self-work clone → $CODE_KIT)"
if [[ "$WANT_LABEL_WATCH" -eq 1 ]]; then echo "  label  : watch every 5 min (default)"; else echo "  label  : hourly only"; fi

echo
echo "prerequisites:"
command -v node >/dev/null && ok "node $(node -v)" || { bad "node missing"; hint "Install Node 20+"; }
command -v git >/dev/null && ok "$(git --version)" || { bad "git missing"; }
if command -v gh >/dev/null; then
  if gh auth status >/dev/null 2>&1; then ok "gh authenticated"; else bad "gh not authenticated"; hint "gh auth login"; fi
else
  bad "gh missing"
fi
if command -v docker >/dev/null; then
  if docker info >/dev/null 2>&1; then ok "docker reachable"; else bad "docker not running"; fi
else
  bad "docker missing"
fi

# 9router: user env vars (NINEROUTER_URL/KEY, ANTHROPIC_BASE_URL) first, ~/.claude/settings.json env as fallback.
# Resolution lives in lib.mjs (resolveRouter) so it matches the runner. The key is never printed.
# The kit's imps/ directory (this script lives in imps/install/), where lib.mjs is.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROUTER=$(node --input-type=module -e "const { pathToFileURL } = await import('node:url'); const { resolveRouter, describeRouter } = await import(pathToFileURL(process.argv[1]).href); const r = resolveRouter(); console.log(r.baseUrl); console.log(describeRouter(r)); console.log(r.keyFrom);" "$SCRIPT_DIR/lib.mjs" 2>/dev/null) || ROUTER=""
if [[ -z "$ROUTER" ]]; then
  bad "could not resolve 9router config (node failed to load $SCRIPT_DIR/lib.mjs)"
  hint "Check node is installed and the kit checkout is intact, then re-run."
else
  BASE=$(sed -n 1p <<<"$ROUTER"); NOTE=$(sed -n 2p <<<"$ROUTER"); KEYFROM=$(sed -n 3p <<<"$ROUTER")
  CODE_HTTP=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/models" 2>/dev/null || echo 000)
  if [[ "$CODE_HTTP" =~ ^[0-9]+$ ]] && (( CODE_HTTP >= 100 && CODE_HTTP < 500 )); then ok "9router at $BASE ($NOTE)"
  else bad "9router not reachable at $BASE ($NOTE)"; hint "Start 9router, then re-run."; fi
  if [[ "$KEYFROM" == "none" ]]; then
    bad "no 9router key found"
    hint "export NINEROUTER_KEY in ~/.profile (imps/README.md 'Configure 9router'), or set it in ~/.claude/settings.json env."
  fi
fi
if [[ "$FAILED" -ne 0 ]]; then
  echo "Fix the items above, then re-run. Nothing was written."
  exit 1
fi

mkdir -p "$IMPS_HOME_DIR"/{runs,briefs,logs}
CONFIG="$IMPS_HOME_DIR/config.json"
# Honor persisted labelWatch:false unless this run explicitly overrides it.
EXPLICIT_LABEL=0
[[ "${SKIP_LABEL_WATCH:-0}" == "1" || -n "${IMPS_LABEL_WATCH:-}" ]] && EXPLICIT_LABEL=1
if [[ -f "$CONFIG" && "$EXPLICIT_LABEL" -eq 0 ]]; then
  if node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(c.labelWatch===false?0:1)' "$CONFIG" 2>/dev/null; then
    WANT_LABEL_WATCH=0
  fi
fi
LABEL_JSON=true
[[ "$WANT_LABEL_WATCH" -eq 1 ]] || LABEL_JSON=false
if [[ ! -f "$CONFIG" ]]; then
  if [[ -n "$VAULT_PROMPT" ]]; then
    cat >"$CONFIG" <<EOF
{
  "rsi": true,
  "rsiDailyIssueCap": 3,
  "autoMergeTrust": 3,
  "labelWatch": $LABEL_JSON,
  "runnerPath": "$RUNNER",
  "codePath": "$CODE",
  "kitCodePath": "$CODE_KIT",
  "vaultPrompt": "$VAULT_PROMPT"
}
EOF
  else
    cat >"$CONFIG" <<EOF
{
  "rsi": true,
  "rsiDailyIssueCap": 3,
  "autoMergeTrust": 3,
  "labelWatch": $LABEL_JSON,
  "runnerPath": "$RUNNER",
  "codePath": "$CODE",
  "kitCodePath": "$CODE_KIT"
}
EOF
  fi
  ok "wrote $CONFIG"
else
  ok "kept existing $CONFIG"
fi

mkdir -p "$(dirname "$RUNNER")"
if [[ -d "$RUNNER/.git" ]]; then
  # Tracked changes only — `reset --hard` cannot lose an untracked file (#59).
  # Before reset, migrate tracked model_quota.json to IMPS_HOME if present.
  if git -C "$RUNNER" ls-files --error-unmatch imps/model_quota.json >/dev/null 2>&1; then
    if [[ -n "$(git -C "$RUNNER" status --porcelain imps/model_quota.json)" ]]; then
      mkdir -p "$IMPS_HOME_DIR"
      if [[ ! -e "$IMPS_HOME_DIR/model_quota.json" ]]; then
        cp "$RUNNER/imps/model_quota.json" "$IMPS_HOME_DIR/model_quota.json"
      fi
      git -C "$RUNNER" checkout -- imps/model_quota.json
      ok "migrated tracked model_quota.json to $IMPS_HOME_DIR/model_quota.json"
    fi
  fi
  if [[ -n "$(git -C "$RUNNER" status --porcelain --untracked-files=no)" ]]; then
    bad "$RUNNER has local changes; refusing to reset. Use a dedicated runner path."
    exit 1
  fi
  # Protect untracked files that would be overwritten by the target commit (#59, #64).
  # Check if any untracked files exist in the target commit and fail if they would be lost.
  # Use NUL-delimited paths so spaces/newlines in filenames don't break the loop.
  git -C "$RUNNER" fetch -q origin "$BRANCH"
  OVERWRITTEN=""
  mapfile -t -d '' UNTRACKED < <(git -C "$RUNNER" ls-files -z --others --exclude-standard)
  for f in "${UNTRACKED[@]}"; do
    if git -C "$RUNNER" cat-file -t "origin/$BRANCH:$f" >/dev/null 2>&1; then
      OVERWRITTEN="${OVERWRITTEN}${OVERWRITTEN:+ }$f"
    fi
  done
  if [[ -n "$OVERWRITTEN" ]]; then
    bad "untracked files would be overwritten by reset: $OVERWRITTEN"
    exit 1
  fi
  git -C "$RUNNER" checkout -q "$BRANCH"
  git -C "$RUNNER" reset -q --hard "origin/$BRANCH"
  ok "reset $RUNNER to origin/$BRANCH"
else
  if [[ -e "$RUNNER" ]] && [[ -n "$(ls -A "$RUNNER" 2>/dev/null || true)" ]]; then
    bad "$RUNNER exists and is not a git checkout"
    exit 1
  fi
  git clone -q --branch "$BRANCH" "https://github.com/${KIT_REPO}.git" "$RUNNER"
  ok "cloned $KIT_REPO → $RUNNER"
fi

[[ -f "$RUNNER/imps/dispatch.mjs" ]] || { bad "missing imps/dispatch.mjs"; exit 1; }
# Existence is not enough: a stub satisfied the check above and no-op'd forever (#62).
node "$RUNNER/imps/preflight.mjs" || { bad "$RUNNER does not look like a usable imps kit"; hint "Move it aside and re-run with a fresh runner path."; exit 1; }
printf '%s\n' "$RUNNER" >"$IMPS_HOME_DIR/kit-path.txt"
ok "kit pointer → $IMPS_HOME_DIR/kit-path.txt"

# CODE/.github — first-class clone for kit self-work (separate worktrees; never the runner).
mkdir -p "$CODE"
RUNNER_REAL=$(cd "$RUNNER" && pwd -P)
# Prospective or existing path: reject equality / containment under the runner before clone.
if [[ -e "$CODE_KIT" ]]; then
  CODE_KIT_REAL=$(cd "$CODE_KIT" && pwd -P)
else
  CODE_KIT_REAL="$(cd "$CODE" && pwd -P)/$KIT_FOLDER"
fi
case "$CODE_KIT_REAL" in
  "$RUNNER_REAL"|"$RUNNER_REAL"/*)
    bad "$CODE_KIT equals or sits under the runner checkout ($RUNNER); pick a different IMPS_CODE"
    exit 1
    ;;
esac
if [[ -d "$CODE_KIT/.git" ]]; then
  ORIGIN_URL=$(git -C "$CODE_KIT" remote get-url origin 2>/dev/null || true)
  ORIGIN_NORM=$(printf '%s' "$ORIGIN_URL" | sed -E 's#\.git$##; s#^.*github\.com[:/]##' | tr '[:upper:]' '[:lower:]')
  KIT_NORM=$(printf '%s' "$KIT_REPO" | tr '[:upper:]' '[:lower:]')
  if [[ "$ORIGIN_NORM" != "$KIT_NORM" ]]; then
    bad "$CODE_KIT origin is not $KIT_REPO (got ${ORIGIN_URL:-none}); refusing to rewrite it"
    exit 1
  fi
  git -C "$CODE_KIT" remote set-url origin "https://github.com/${KIT_REPO}.git"
  git -C "$CODE_KIT" fetch -q origin "$BRANCH"
  ok "fetched $CODE_KIT (no reset; imps use worktrees off this clone)"
elif [[ -e "$CODE_KIT" ]]; then
  bad "$CODE_KIT exists and is not a git checkout"
  exit 1
else
  git clone -q --branch "$BRANCH" "https://github.com/${KIT_REPO}.git" "$CODE_KIT"
  ok "cloned $KIT_REPO → $CODE_KIT (imps open PRs from worktrees here)"
fi

HOURLY="$IMPS_HOME_DIR/hourly.sh"
WRAPPED_FROM="$(git -C "$RUNNER" rev-parse --short HEAD 2>/dev/null || echo unknown)"
cat >"$HOURLY" <<EOF
#!/usr/bin/env bash
# Generated by imps/setup.sh from $WRAPPED_FROM — re-run setup.sh after a kit
# change to this file; warlock.mjs warns on drift.
set -euo pipefail
export PATH="$PATH"
export IMPS_HOME="$IMPS_HOME_DIR"
export IMPS_CODE="$CODE"
export IMPS_KIT_PATH="$RUNNER"
$(if [[ "${IMPS_REPEAT_FAILURE_GUARD:-}" == "1" ]]; then printf '%s' 'export IMPS_REPEAT_FAILURE_GUARD=1'; fi)
cd "$RUNNER"
# set -e covers these, but only merged kit code may run unattended, and only if
# the reset actually worked — a failed reset used to run stale code silently (#62).
git fetch -q origin $BRANCH || { echo "git fetch failed"; exit 1; }
git reset -q --hard origin/$BRANCH || { echo "git reset failed"; exit 1; }
node imps/preflight.mjs >>"\$IMPS_HOME/hourly.log" 2>&1
node imps/dispatch.mjs \${IMPS_DRY_RUN:+--dry-run} >>"\$IMPS_HOME/hourly.log" 2>&1
EOF
chmod +x "$HOURLY"
ok "wrote $HOURLY"

WATCH="$IMPS_HOME_DIR/label-watch.sh"
if [[ "$WANT_LABEL_WATCH" -eq 1 ]]; then
  cat >"$WATCH" <<EOF
#!/usr/bin/env bash
# Generated by imps/setup.sh from $WRAPPED_FROM — re-run setup.sh after a kit
# change to this file; warlock.mjs warns on drift.
set -euo pipefail
# Kill switches: IMPS_LABEL_WATCH=0/false, or config.json "labelWatch": false.
case "\${IMPS_LABEL_WATCH:-}" in 0|false) exit 0 ;; esac
export PATH="\$PATH"
export IMPS_HOME="$IMPS_HOME_DIR"
if [[ -f "\$IMPS_HOME/config.json" ]] && node -e '
  const fs = require("fs");
  const config = JSON.parse(fs.readFileSync(process.env.IMPS_HOME + "/config.json", "utf8"));
  process.exit(config.labelWatch === false ? 0 : 1);
'; then
  exit 0
fi
export IMPS_CODE="$CODE"
export IMPS_KIT_PATH="$RUNNER"
export IMPS_KIT_BRANCH="$BRANCH"
cd "$RUNNER"
# set -e covers these, but only merged kit code may run unattended, and only if
# the reset actually worked — a failed reset used to run stale code silently (#62).
git fetch -q origin \$IMPS_KIT_BRANCH || { echo "git fetch failed"; exit 1; }
git reset -q --hard origin/\$IMPS_KIT_BRANCH || { echo "git reset failed"; exit 1; }
node imps/preflight.mjs >>"\$IMPS_HOME/label-watch.log" 2>&1
node imps/dispatch.mjs \${IMPS_DRY_RUN:+--dry-run} >>"\$IMPS_HOME/label-watch.log" 2>&1
EOF
  chmod +x "$WATCH"
  ok "wrote $WATCH (5-min label watch; lock prevents overlap)"
fi

if [[ "$SKIP_CRON" != "1" ]]; then
  if command -v crontab >/dev/null; then
    EXISTING=$(crontab -l 2>/dev/null | grep -vF "$HOURLY" | grep -vF "$WATCH" || true)
    {
      echo "$EXISTING"
      echo "7 * * * * $HOURLY"
      # Dispatch at boot instead of waiting for :07 (#66). Logon cron on most
      # distros is @reboot; $HOURLY is in the line so the dedupe above strips it.
      echo "@reboot sleep 120 && $HOURLY"
      if [[ "$WANT_LABEL_WATCH" -eq 1 ]]; then
        echo "*/5 * * * * $WATCH"
      fi
    } | grep -v '^$' | crontab -
    ok "installed crontab: hourly + @reboot + $([[ "$WANT_LABEL_WATCH" -eq 1 ]] && echo '5-min label-watch' || echo 'no label-watch')"
  elif command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
    # Headless boxes frequently have no crontab at all. Without this the install
    # half-succeeded and nothing ever ran (#63).
    UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    mkdir -p "$UNIT_DIR"
    cat >"$UNIT_DIR/imps-hourly.service" <<EOF
[Unit]
Description=imps dispatcher (one warlock cycle — see WARLOCK.md)

[Service]
Type=oneshot
ExecStart="\"${HOURLY}\""
EOF
    cat >"$UNIT_DIR/imps-hourly.timer" <<EOF
[Unit]
Description=imps dispatcher, hourly

[Timer]
OnCalendar=*-*-* *:07:00
# Also fire once 2 min after boot so a reboot dispatches without waiting for :07 (#66).
OnBootSec=2min
Persistent=true

[Install]
WantedBy=timers.target
EOF
    systemctl --user daemon-reload
    if ! systemctl --user enable --now imps-hourly.timer >/dev/null 2>&1; then
      bad "failed to enable imps-hourly.timer"
      exit 1
    fi
    ok "installed systemd user timer: imps-hourly.timer (hourly at :07 + 2 min after boot)"
    if [[ "$WANT_LABEL_WATCH" -eq 1 ]]; then
      cat >"$UNIT_DIR/imps-label-watch.service" <<EOF
[Unit]
Description=imps label watch

[Service]
Type=oneshot
ExecStart="\"${WATCH}\""
EOF
      cat >"$UNIT_DIR/imps-label-watch.timer" <<EOF
[Unit]
Description=imps label watch, every 5 minutes

[Timer]
OnCalendar=*:0/5
Persistent=false

[Install]
WantedBy=timers.target
EOF
      systemctl --user daemon-reload
      if ! systemctl --user enable --now imps-label-watch.timer >/dev/null 2>&1; then
        bad "failed to enable imps-label-watch.timer"
        exit 1
      fi
      ok "installed systemd user timer: imps-label-watch.timer (every 5 min)"
    fi
    # Check lingering for both timer configurations, not just label-watch
    if ! loginctl show-user "$(id -un)" 2>/dev/null | grep -q 'Linger=yes'; then
      bad "systemd user timers need lingering; run 'loginctl enable-linger $(id -un)' and re-run setup"
      exit 1
    fi
  else
    hint "no crontab and no systemd --user; run $HOURLY from your own scheduler"
  fi
fi

echo
echo "done."
echo "  Dry-run:  IMPS_HOME=$IMPS_HOME_DIR node $RUNNER/imps/dispatch.mjs --dry-run"
echo "  Update:   $RUNNER/imps/update.sh"
echo "  RSI kill: set \"rsi\": false in $CONFIG (or IMPS_RSI=0)"
echo "  Label kill: set \"labelWatch\": false in $CONFIG (or IMPS_LABEL_WATCH=0)"
echo "  Kit self-work: repo: .github → worktrees under $CODE_KIT"
