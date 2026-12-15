---
name: gcp-repo-lessons
description: Repo-specific traps and rules for gcp repository
metadata:
  type: project
---

- **Uncommitted work lost** — 2 runs, no commits. Rule 5: RUNTEST → `git add` → `git commit` with three `-m` flags.
- **Tests fail at gate** — 2 runs. Rule 4/10: run RUNTEST first, read full output.
- **Lint blocks gate** — 1 run. Rule 4/10: RUNTEST includes lint; fix all errors.
- **Edits outside allow** — touched unlisted files (e.g., `tests/test_pr59_review_fixes.py`). Rule 1/7: edit only allowed files.
- **Turn cap / slow start** — 3 runs hit cap or 20+ calls before first edit. Open target file first, edit in first few turns.
- **Command denials / path errors** — 68 denied, 3 missing-path. One command per Bash; tests via RUNTEST only; repo-relative paths; `Glob` before `Read`.
