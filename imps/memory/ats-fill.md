---
name: ats-fill-lessons
description: Repo-specific traps and rules for ats-fill imps
metadata:
type: project
---

- **Edits left uncommitted** (×3): imps modify files but never `git add` + `git commit`. Rule: always run RUNTEST, then `git add` and commit with the required three‑message trailer before finishing.
- **Tests never run** (×3): imps edit without invoking the RUNTEST command from the gate limits. Rule: execute `node C:/Users/ajhar/AppData/Local/imps-runner/imps/runtest.mjs` and read its output to the end before committing.
- **Turn cap / 20 calls without edit** (×1): imps spend too many steps analyzing without writing. Rule: open the file named in “The fix” first and make the edit within the first few turns.
- **File‑path errors** (×1): using Windows back‑slashes or wrong worktree paths makes `git ls-files` fail. Rule: use repo‑relative forward‑slash paths (e.g., `imps/memory/ats-fill.md`) in all Bash commands.
- **Outside‑scope edits** (×1): touching files not listed in `allow:` triggers “outside scope” failures. Rule: restrict changes to files under `imps/memory/ats-fill.md` only.
