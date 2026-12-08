---
name: gcp-repo-lessons
description: Repo-specific traps and rules for gcp repository
metadata:
  type: project
---

- **Uncommitted work lost** — 2 runs ended without commits. Rule 5: run RUNTEST, then `git add <files>` and `git commit` with three plain `-m` flags immediately after tests pass.
- **Tests not run / tests fail at gate** — 2 runs failed tests at gate. Rule 4/10: always run the RUNTEST command before committing; read its output to the end.
- **Lint failures block gate** — 1 run failed lint. Rule 4/10: RUNTEST runs lint too; fix every lint error before committing.
- **Edits outside allowed scope** — earlier runs touched files not in `allow:` (e.g., `tests/test_pr59_review_fixes.py`). Rule 1/7: change only files listed under "Gate limits for this run".
- **Turn cap / slow start** — 3 runs hit turn cap or 20+ calls before first edit. Open the target file first and make the edit within your first few turns.
- **Command denials / path errors** — 68 denied commands, 3 missing-path errors. One allowed command per Bash call; tests only via RUNTEST; use repo-relative forward-slash paths and `Glob` before `Read`.
